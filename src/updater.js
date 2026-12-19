'use strict';
// FWEmby 在线更新：检查 main 最新提交 + 启动独立 helper 完成替换/重启/回滚
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = process.env.FWEMBY_UPDATE_REPO || 'MakkaPakka518/FWEmby';
const BRANCH = process.env.FWEMBY_UPDATE_BRANCH || 'main';
const RAW = 'https://raw.githubusercontent.com';
const CODELOAD = 'https://codeload.github.com';
const STATE_FILE = 'update-state.json';

function statePath(dataDir) { return path.join(dataDir, STATE_FILE); }

function readState(dataDir) {
  try { return JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8')) || {}; }
  catch { return {}; }
}

function writeState(dataDir, state) {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = path.join(dataDir, `.us-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, statePath(dataDir));
}

function currentVersion(baseDir) {
  try { return fs.readFileSync(path.join(baseDir || path.join(__dirname, '..'), 'VERSION'), 'utf8').trim(); }
  catch { return ''; }
}

function compareVersions(a, b) {
  const p = (v) => String(v || '').trim().replace(/^v/i, '').split(/[^0-9]+/).map((x) => Number(x) || 0);
  const x = p(a); const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
  }
  return 0;
}

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

async function resolveCommit() {
  // GitHub smart HTTP 的 pkt-line 里是 `<40位sha> refs/heads/<branch>\0<caps>`，
  // 不能按固定偏移从分支名后截取（旧实现会截到 caps 文字，导致 raw URL 404）。
  try {
    const res = await fetch(`https://github.com/${REPO}.git/info/refs?service=git-upload-pack`, {
      headers: { 'user-agent': 'fwemby-updater' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`读取分支失败 HTTP ${res.status}`);
    const text = Buffer.from(await res.arrayBuffer()).toString('latin1');
    const re = new RegExp('([0-9a-f]{40}) refs/heads/' + escapeRegExp(BRANCH) + '(?=\\0|\\n|$)');
    const m = re.exec(text);
    if (m) return m[1];
    throw new Error('找不到分支 ' + BRANCH);
  } catch (e) {
    // 兜底：GitHub API 查询分支 head（仍失败时向上抛错）
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(BRANCH)}`, {
      headers: { 'user-agent': 'fwemby-updater', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`${e.message}；API 兜底失败 HTTP ${res.status}`);
    const j = await res.json();
    const sha = j && (j.sha || (Array.isArray(j) && j[0] && j[0].sha));
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('解析分支 commit 失败');
    return sha;
  }
}

async function fetchText(url, timeout = 20000) {
  const res = await fetch(url, { headers: { 'user-agent': 'fwemby-updater' }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.replace(/^https?:\/\/[^/]+/, '')}`);
  return res.text();
}

function publicSnapshot(dataDir, version) {
  const st = readState(dataDir);
  const running = st.status === 'running' || st.status === 'pending';
  return {
    current: version,
    remote: st.remoteVersion || '',
    commit: st.commit || '',
    hasUpdate: !!st.remoteVersion && compareVersions(st.remoteVersion, version) > 0,
    running,
    status: st.status || 'idle',
    phase: st.phase || '',
    percent: st.percent || 0,
    message: st.message || '',
    log: Array.isArray(st.log) ? st.log.slice(-40) : [],
    startedAt: st.startedAt || 0,
    finishedAt: st.finishedAt || 0,
    resultVersion: st.resultVersion || '',
    changelog: st.changelog || '',
  };
}

async function checkForUpdate({ dataDir, currentVersion: ver }) {
  const st = readState(dataDir);
  const commit = await resolveCommit();
  const remoteVersion = (await fetchText(`${RAW}/${REPO}/${commit}/VERSION`)).trim();
  let changelog = '';
  try { changelog = await fetchText(`${RAW}/${REPO}/${commit}/CHANGELOG.md`); } catch {}
  const next = {
    ...st,
    commit,
    remoteVersion,
    changelog: changelog.slice(0, 20000),
    checkedAt: Date.now(),
  };
  // 上一次更新已完成/失败时，重新检查成功后清掉旧状态，避免面板继续显示旧失败框
  if (['failed', 'success', 'done'].includes(st.status)) {
    Object.assign(next, { status: 'idle', phase: '', percent: 0, message: '', log: [], startedAt: 0, finishedAt: 0, rolledBack: false });
  }
  writeState(dataDir, next);
  return publicSnapshot(dataDir, ver);
}

function startUpdate({ dataDir, currentVersion: ver, port, installDir }) {
  const st = readState(dataDir);
  if (st.status === 'running') throw new Error('已有更新在进行中');
  if (!st.commit || !st.remoteVersion) throw new Error('请先「检查更新」');
  if (compareVersions(st.remoteVersion, ver) <= 0) throw new Error(`已是最新版本 ${ver}`);

  const txdir = path.join(dataDir, 'update-tx');
  fs.rmSync(txdir, { recursive: true, force: true });
  fs.mkdirSync(txdir, { recursive: true });
  fs.writeFileSync(path.join(txdir, 'run.json'), JSON.stringify({
    repo: REPO, commit: st.commit, targetVersion: st.remoteVersion,
    dataDir, installDir: installDir || path.join(__dirname, '..'), port: port || 6789,
    currentVersion: ver,
  }, null, 2));

  const next = {
    ...st, status: 'running', phase: '准备', percent: 1,
    message: '启动更新助手…', startedAt: Date.now(), finishedAt: 0,
    resultVersion: '', log: [],
  };
  writeState(dataDir, next);

  const helper = path.join(__dirname, 'update-helper.js');
  const child = spawn(process.execPath, [helper, txdir], {
    detached: true, stdio: 'ignore', cwd: path.join(__dirname, '..'),
    env: { ...process.env },
  });
  child.unref();
  return { started: true, txdir };
}

function onServerReady({ dataDir, currentVersion: ver }) {
  const st = readState(dataDir);
  if (!st.status) return;
  if (st.status === 'running' && !st.finishedAt) {
    // helper 还在跑，不动
    return;
  }
  if (st.status === 'success' && st.resultVersion && compareVersions(ver, st.resultVersion) >= 0) {
    writeState(dataDir, { ...st, status: 'done', message: `已更新到 ${st.resultVersion}` });
  }
}

module.exports = { currentVersion, compareVersions, publicSnapshot, checkForUpdate, startUpdate, onServerReady, readState, writeState };