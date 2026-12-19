'use strict';
const path = require('path');
const store = require('./store');
const { WidgetRuntime } = require('./runtime');
const cfg = store.load();
const rt = new WidgetRuntime({ widgetDir: path.join(__dirname, '..', 'widgets') });
for (const w of rt.list()) {
  if (!(cfg.sources || []).some(s => s.widgetId === w.id)) {
    cfg.sources.push({ file: w.file.split('/').pop(), widgetId: w.id, title: w.title, version: w.version, enabled: true });
  }
  for (const m of w.modules || []) {
    if (m.type) continue;
    const key = w.id + '/' + m.id;
    if (!(cfg.libraries || []).some(l => l.key === key)) {
      cfg.libraries.push({ key, widgetId: w.id, moduleId: m.id, name: `${w.title} · ${m.title}`, collection: 'movies', enabled: true, params: {}, order: cfg.libraries.length });
    }
  }
}
if (!(cfg.users || []).length) store.addUser('admin', 'admin');
store.save();
console.log(JSON.stringify({ panelPassword: cfg.panelPassword, sources: cfg.sources, libraries: cfg.libraries, users: cfg.users.map(u=>u.username) }, null, 2));
