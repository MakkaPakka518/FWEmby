'use strict';
const path = require('path');
const store = require('./store');
const { WidgetRuntime } = require('./runtime');
const cfg = store.load();
const group = (cfg.groups || []).find((g) => (g.slug || '') === '') || (cfg.groups || [])[0];
const rt = new WidgetRuntime({ widgetDir: path.join(__dirname, '..', 'widgets') });
if (group) {
  for (const w of rt.list()) {
    if (!(group.sources || []).some((s) => s.widgetId === w.id)) {
      group.sources.push({ file: w.file.split('/').pop(), widgetId: w.id, title: w.title, version: w.version, enabled: true, group: group.slug || '' });
    }
    for (const m of w.modules || []) {
      if (m.type) continue;
      const key = w.id + '/' + m.id;
      if (!(group.libraries || []).some((l) => l.key === key)) {
        group.libraries.push({ key, widgetId: w.id, moduleId: m.id, group: group.slug || '', name: `${w.title} · ${m.title}`, collection: 'movies', enabled: true, params: {}, order: group.libraries.length });
      }
    }
  }
  if (!(group.users || []).length) store.addUser('admin', 'admin', group);
}
store.save();
console.log(JSON.stringify({ panelPassword: cfg.panelPassword, groups: (cfg.groups || []).map((g) => ({ slug: g.slug || '', sources: g.sources, libraries: g.libraries, users: (g.users || []).map((u) => u.username) })) }, null, 2));
