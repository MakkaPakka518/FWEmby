'use strict';
// 独立更新助手：下载 -> 校验 -> 备份 -> 替换 -> 重启 -> 健康检查 -> 失败回滚
// 由 updater.startUpdate 以 detached 方式启动；本进程不依赖 web 进程存活。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const txdir = process.argv[2];
if (!txdir) { console.error('缺少 txdir'); process.exit(1); }
const run = JSON.parse(fs.readFileSync(path.join(txdir, 'run.json'), 'utf8'));
const { repo, commit, targetVersion, dataDir, installDir, port, currentVersion } = run;
const STATE = path.join(dataDir, 'update-state.json');
const BACKUP_KEEP = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

let state = {};
function load() { try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { state = {}; } }
function flush() {
  state.log = (state.log || []).slice(-80);
  try {
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, STATE);
  } catch {}
}
function step(phase, percent, message) {
  state.phase = phase; state.percent = percent; state.message = message;
  state.log = state.log || [];
  state.log.push(`${stamp()}  ${message}`);
  flush();
  console.log(`[update] ${phase} ${percent}% ${message}`);
}
function done(ok, message, extra = {}) {
  Object.assign(state, extra, {
    status: ok ? 'success' : 'failed',
    percent: ok ? 100 : state.percent,
    message, finishedAt: Date.now(),
  });
  state.log = state.log || [];
  state.log.push(`${stamp()}  ${message}`);
  flush();
  console.log(`[update] ${message}`);
}

// ---------- 极简 tar.gz 解包（无外部依赖） ----------
function extractTgz(file, dest) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  let off = 0;
  let count = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) { off += 512; continue; }
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const full = prefix ? prefix + '/' + name : name;
    off += 512;
    if (type === '0' || type === '\0' || type === '') {
      if (full && !full.endsWith('/')) {
        const target = path.join(dest, full);
        if (!path.resolve(target).startsWith(path.resolve(dest))) throw new Error('非法路径 ' + full);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, tar.subarray(off, off + size));
        count++;
      }
    } else if (type === '5') {
      fs.mkdirSync(path.join(dest, full), { recursive: true });
    }
    off += Math.ceil(size / 512) * 512;
  }
  return count;
}

function readVersion(dir) {
  try { return fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim(); } catch { return ''; }
}

function copyTree(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'data') continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isFile()) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
  }
}
// 就地替换目录内容（保留顶层目录本身），避免安装目录归属 root 时无法 rmdir/rename 顶层目录
function copyDirInPlace(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(dst, { withFileTypes: true })) {
    fs.rmSync(path.join(dst, e.name), { recursive: true, force: true });
  }
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isFile()) { fs.copyFileSync(s, d); }
  }
}

const REPLACE_FILES = ['package.json', 'VERSION', 'CHANGELOG.md', 'README.md', 'install.sh', 'Dockerfile', 'docker-compose.yml', 'docker-entrypoint.sh'];
const REPLACE_DIRS = ['src', 'lib', 'test'];

function backupCurrent() {
  const dir = path.join(dataDir, 'update-backups', `${currentVersion}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const d of REPLACE_DIRS) if (fs.existsSync(path.join(installDir, d))) copyTree(path.join(installDir, d), path.join(dir, d));
  for (const f of REPLACE_FILES) {
    const src = path.join(installDir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, f));
  }
  // 只保留最近 N 份
  const root = path.join(dataDir, 'update-backups');
  const all = fs.readdirSync(root).sort();
  while (all.length > BACKUP_KEEP) {
    const old = all.shift();
    fs.rmSync(path.join(root, old), { recursive: true, force: true });
  }
  return dir;
}

function restore(dir) {
  for (const d of REPLACE_DIRS) {
    const src = path.join(dir, d);
    if (fs.existsSync(src)) copyDirInPlace(src, path.join(installDir, d));
  }
  for (const f of REPLACE_FILES) {
    const src = path.join(dir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(installDir, f));
  }
}

function applyNew(srcDir) {
  for (const d of REPLACE_DIRS) {
    const s = path.join(srcDir, d);
    if (fs.existsSync(s)) copyDirInPlace(s, path.join(installDir, d));
  }
  for (const f of REPLACE_FILES) {
    const s = path.join(srcDir, f);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(installDir, f));
  }
}

// ---------- 重启 ----------
let oldPid = 0;
function serverPid() {
  try { return Number(fs.readFileSync(path.join(dataDir, 'server.pid'), 'utf8').trim()) || 0; } catch { return 0; }
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function hasSystemdUnit() {
  if (!fs.existsSync('/run/systemd/system')) return false;
  const r = spawnSync('systemctl', ['is-active', 'fwemby'], { encoding: 'utf8' });
  return (r.stdout || '').trim() === 'active' || (r.status === 0);
}

function inDocker() { return fs.existsSync('/.dockerenv'); }

function isServerPid(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('server.js'); } catch { return false; }
}

async function findServerPid() {
  const own = serverPid();
  if (own && alive(own) && own !== process.pid && isServerPid(own)) return own;
  const needle = path.join(installDir, 'src/server.js');
  try {
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      let cmd = '';
      try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
      if (cmd.includes(needle) || (cmd.includes('src/server.js') && cmd.includes(installDir))) return Number(pid);
    }
  } catch {}
  return 0;
}

async function restart() {
  // systemd 托管时不要直接 `systemctl restart`（服务以普通用户运行，没权限），
  // 只给主进程发 SIGTERM，由 unit 的 Restart=always 自动拉起；KillMode=process 会保留本助手进程。
  if (hasSystemdUnit()) {
    const pid = await findServerPid();
    step('重启', 72, pid ? `通知 systemd 重启服务 (pid ${pid})` : '通知 systemd 重启服务');
    if (pid && alive(pid) && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      for (let i = 0; i < 60 && alive(pid); i++) await sleep(250);
      if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} await sleep(400); }
      return;
    }
    // 找不到主进程时退回 systemctl（若权限允许），再不行手动拉起
    const r = spawnSync('systemctl', ['restart', 'fwemby'], { stdio: 'ignore' });
    if (r.status === 0) return;
  }
  const oldPid = await findServerPid();
  if (oldPid && alive(oldPid) && oldPid !== process.pid) {
    step('重启', 70, `停止旧进程 ${oldPid}`);
    try { process.kill(oldPid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 40 && alive(oldPid); i++) await sleep(250);
    if (alive(oldPid)) { try { process.kill(oldPid, 'SIGKILL'); } catch {} await sleep(500); }
  }
  step('重启', 74, `启动新进程 (port ${port})`);
  const out = fs.openSync(path.join(dataDir, 'fwemby.log'), 'a');
  const child = spawn(process.execPath, [path.join(installDir, 'src/server.js'), '--port', String(port)], {
    cwd: installDir, detached: true, stdio: ['ignore', out, out],
    env: { ...process.env, FWEMBY_DATA: dataDir },
  });
  child.unref();
  try { fs.writeFileSync(path.join(dataDir, 'server.pid'), String(child.pid)); } catch {}
  return child.pid;
}

async function healthy(expected, seconds = 90) {
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/System/Info/Public`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        const j = await r.json();
        if (String(j.FWEmbyVersion || '') === String(expected)) return true;
      }
    } catch {}
    await sleep(1200);
  }
  return false;
}

(async () => {
  load();
  Object.assign(state, {
    status: 'running', commit, remoteVersion: targetVersion, currentVersion,
    startedAt: Date.now(), finishedAt: 0, percent: 2, phase: '准备', message: '开始更新', log: state.log || [],
  });
  flush();

  let backupDir = '';
  try {
    step('下载', 8, `下载 ${repo}@${commit.slice(0, 8)}`);
    const res = await fetch(`https://codeload.github.com/${repo}/tar.gz/${commit}`, {
      headers: { 'user-agent': 'fwemby-updater' }, signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 40 * 1024 * 1024) throw new Error('更新包过大');
    const tgz = path.join(txdir, 'src.tar.gz');
    fs.writeFileSync(tgz, buf);

    step('解包', 22, `解包 ${(buf.length / 1024).toFixed(0)} KB`);
    const xdir = path.join(txdir, 'x');
    fs.rmSync(xdir, { recursive: true, force: true });
    fs.mkdirSync(xdir, { recursive: true });
    extractTgz(tgz, xdir);
    const top = fs.readdirSync(xdir).map((n) => path.join(xdir, n)).find((d) => fs.statSync(d).isDirectory());
    if (!top) throw new Error('更新包结构异常');
    const gotVersion = readVersion(top);
    if (!gotVersion) throw new Error('更新包缺少 VERSION');
    if (gotVersion !== String(targetVersion)) throw new Error(`版本不一致：期望 ${targetVersion}，包内 ${gotVersion}`);
    if (!fs.existsSync(path.join(top, 'src', 'server.js'))) throw new Error('更新包缺少 src/server.js');

    step('备份', 36, '备份当前版本');
    backupDir = backupCurrent();
    state.backup = backupDir; flush();

    step('替换', 55, '写入新版本文件');
    applyNew(top);
    step('校验版本', 62, '版本文件已更新为 ' + gotVersion);

    if (inDocker()) step('提示', 64, '检测到 Docker：更新写入容器可写层，重建容器会回到镜像版本');
    await restart();

    step('健康检查', 80, `等待 ${port} 端口响应 v${gotVersion}`);
    if (await healthy(gotVersion)) {
      state.resultVersion = gotVersion;
      done(true, `已更新到 ${gotVersion}`, { resultVersion: gotVersion });
      try { fs.rmSync(txdir, { recursive: true, force: true }); } catch {}
      return;
    }
    throw new Error('新版本健康检查失败');
  } catch (e) {
    step('回滚', 90, `失败：${e.message}`);
    try {
      if (backupDir) restore(backupDir);
      await restart();
      if (await healthy(currentVersion, 40)) {
        done(false, `更新失败已回滚：${e.message}`, { rolledBack: true, resultVersion: currentVersion });
        return;
      }
    } catch (e2) {
      console.error('rollback error', e2.message);
    }
    done(false, `更新失败：${e.message}（回滚未确认，请手动检查）`, { rolledBack: false });
  }
})();