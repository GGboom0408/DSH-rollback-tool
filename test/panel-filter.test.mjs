/**
 * Slot contract for this bundle's browser half.
 *
 * Three things are worth pinning, because all three are invisible until a user
 * opens the wrong page:
 *   1. the detail-page section paints on this bundle's own page and nowhere else;
 *   2. the settings section and its rail glyph carry the SAME id (the only link
 *      between `settings.section` and `settings.section.icon`);
 *   3. the sidebar's two seats exist only while the switch is on, and taking them
 *      down drops the selection before the body it points at disappears.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

const SELF = 'dsh-rollback-tool';
let checks = 0;
const ok = (fn, message) => { fn(); checks += 1; void message; };

/**
 * The stub's createElement keeps a component reference as `type` instead of
 * calling it, so a node that wraps the glyph has to be expanded before its
 * attributes can be read.
 */
function paint(node, depth = 0) {
  if (depth > 8 || !node || typeof node !== 'object') return node;
  if (typeof node.type !== 'function') return node;
  return paint(node.type(node.props), depth + 1);
}

/**
 * Run the browser bundle headlessly and return what it registered.
 *
 * `prefs` seeds the Host answer that `call('status')` resolves to, so a test can
 * boot the module as if the user had already flipped the switch.
 */
function boot({ prefs = { sidebar: false }, statusFails = false } = {}) {
  let factory;
  const window = { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } } };
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (f) => f,
  };
  const require = (id) => {
    if (id === 'react') return reactStub;
    throw new Error(`unexpected require: ${id}`);
  };
  new Function('window', source)(window);
  const mod = factory(require);

  const registrations = [];
  const selectionLog = [];
  const fetchCalls = [];
  const effectCleanups = [];

  const ctx = {
    effect: (fn) => {
      const r = fn();
      const cleanup = () => { if (typeof r === 'function') r(); };
      effectCleanups.push(cleanup);
      return cleanup;
    },
    locale: { register: () => {}, bind: () => (k) => k },
    slots: {
      inject: (_name, fn) => fn(),
      register: (spec, renderer) => {
        const entry = { spec, renderer, off: false };
        registrations.push(entry);
        return () => { entry.off = true; };
      },
    },
    get: (name) => {
      if (name !== 'layout') return undefined;
      return {
        panelInfo: { getSnapshot: () => ({ activePanelId: selectionLog.at(-1) ?? null }) },
        selectPanel: (id) => { selectionLog.push(id); },
      };
    },
  };

  globalThis.fetch = async (url) => {
    fetchCalls.push(url);
    if (statusFails) throw new Error('host unreachable');
    return { ok: true, json: async () => ({ prefs, install: { valid: true }, snapshots: [] }) };
  };

  mod.apply(ctx);

  const live = (slotName, field, value) =>
    registrations.filter((r) => !r.off && r.spec?.name === slotName && r.spec?.[field] === value);

  const find = (slotName, field, value) => {
    for (let i = registrations.length - 1; i >= 0; i -= 1) {
      const r = registrations[i];
      if (r.off || r.spec?.name !== slotName) continue;
      if (field !== undefined && r.spec?.[field] !== value) continue;
      return r;
    }
    return undefined;
  };

  return {
    registrations,
    selectionLog,
    fetchCalls,
    effectCleanups,
    find,
    live,
    /** Let the module's queued `status` promise settle. */
    async settle() {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

/* ----------------------------------------------- 1. detail-page filtering -- */

{
  const b = boot();
  const section = b.find('plugins.detail.section');
  ok(() => assert.ok(section, 'registers a plugins.detail.section'), 'section');
  const render = section.renderer;

  // Its own page — both subject shapes DSH can mount a detail page with.
  ok(() => assert.notEqual(render({ subject: { kind: 'bundle', pkg: { name: SELF } } }), null), 'own bundle page');
  ok(() => assert.notEqual(render({ subject: { kind: 'row', pkg: { name: SELF }, row: { rowId: SELF } } }), null), 'own row page');

  // Someone else's page.
  ok(() => assert.equal(render({ subject: { kind: 'bundle', pkg: { name: 'dsh-ops' } } }), null), 'other bundle page');
  ok(() => assert.equal(render({ subject: { kind: 'row', pkg: { name: 'dshmarket' }, row: { rowId: 'x' } } }), null), 'other row page');

  // Unreadable subjects must not fall through to a render.
  for (const props of [
    undefined,
    {},
    { subject: undefined },
    { subject: { kind: 'bundle' } },
    { subject: { kind: 'bundle', pkg: {} } },
    { subject: { kind: 'item', pkg: { name: SELF } } },
  ]) {
    ok(() => assert.equal(render(props), null, `unreadable: ${JSON.stringify(props)}`), 'unreadable');
  }
}

/* ------------------------------------------- 2. settings section + glyph -- */

{
  const b = boot();
  const section = b.find('settings.section');
  const icon = b.find('settings.section.icon');
  ok(() => assert.ok(section, 'registers a settings.section'), 'settings section');
  ok(() => assert.ok(icon, 'registers a settings.section.icon'), 'settings icon');

  // The shell pairs them by id; a mismatch silently drops the glyph.
  ok(() => assert.equal(section.spec.id, SELF), 'section id is the bundle name');
  ok(() => assert.equal(icon.spec.id, section.spec.id), 'icon shares the section id');
  ok(() => assert.ok(Number.isInteger(section.spec.order)), 'section declares an order');
  ok(() => assert.equal(section.spec.order, icon.spec.order), 'icon sits at the section order');

  // An inline SVG, not a host import: a client bundle cannot reach into the host.
  const glyph = paint(icon.renderer({ size: 20 }));
  ok(() => assert.equal(glyph.type, 'svg'), 'rail glyph is inline svg');
  ok(() => assert.equal(glyph.props.width, 20), 'glyph honours the size it is given');
  ok(() => assert.equal(glyph.props.viewBox, '0 0 16 16'), 'glyph draws on a 16-unit grid');
}

/* ---------------------------------------------- 3. sidebar switch gating -- */

{
  // Default: off. The seats must not exist until the user says so.
  const off = boot({ prefs: { sidebar: false } });
  await off.settle();
  ok(() => assert.equal(off.live('sidebar.panellist', 'id', SELF).length, 0), 'row absent while off');
  ok(() => assert.equal(off.live('main', 'key', SELF).length, 0), 'body absent while off');

  // Turning it on registers exactly one row and one body, keyed alike.
  const on = boot({ prefs: { sidebar: true } });
  await on.settle();
  const rows = on.live('sidebar.panellist', 'id', SELF);
  const bodies = on.live('main', 'key', SELF);
  ok(() => assert.equal(rows.length, 1), 'row appears when on');
  ok(() => assert.equal(bodies.length, 1), 'body appears when on');
  ok(() => assert.equal(rows[0].spec.id, bodies[0].spec.key), 'row id and body key address each other');
  ok(() => assert.ok(Number.isInteger(rows[0].spec.order)), 'rail row declares an order');
  ok(() => assert.deepEqual(on.selectionLog, []), 'nothing selected just by turning on');

  // The row renders the glyph from the owner props it is handed.
  const glyph = paint(rows[0].renderer({ size: 18, active: true }));
  ok(() => assert.equal(glyph.type, 'svg'), 'rail row renders the glyph');
  ok(() => assert.equal(glyph.props.width, 18), 'rail row follows the owner size');
}

/* -------------------------------------- 4. taking the seats down is safe -- */

{
  const b = boot({ prefs: { sidebar: true } });
  await b.settle();
  ok(() => assert.equal(b.live('main', 'key', SELF).length, 1), 'body is up before teardown');

  // Every call the module makes stays on this plugin's own route.
  ok(() => assert.ok(b.fetchCalls.length >= 1), 'the module asked the Host for status');
  ok(() => assert.ok(b.fetchCalls.every((u) => u.startsWith('/plugins/dsh-rollback-tool/api'))), 'all calls stay on this plugin route');

  // Unloading the plugin runs every effect cleaner. The sidebar seats are the
  // ones held open by a gate, so they are the ones that must come down: a gate
  // whose `retire()` forgets to dispose leaves a rail row pointing at a module
  // that no longer exists.
  for (const cleanup of b.effectCleanups) cleanup();
  ok(() => assert.equal(b.live('main', 'key', SELF).length, 0), 'body is gone after teardown');
  ok(() => assert.equal(b.live('sidebar.panellist', 'id', SELF).length, 0), 'row is gone after teardown');
  // The static registrations belong to the shell's own lifecycle, not the gate.
  ok(() => assert.equal(b.live('settings.section', 'id', SELF).length, 1), 'settings section is untouched');
}

/* -------------------------------------- 5. an unreachable Host is quiet -- */

{
  const b = boot({ statusFails: true });
  await b.settle();
  // The host may be unreachable while the shell still mounts; the default is off.
  ok(() => assert.equal(b.live('sidebar.panellist', 'id', SELF).length, 0), 'failed status leaves the row off');
  ok(() => assert.equal(b.live('main', 'key', SELF).length, 0), 'failed status leaves the body off');
}

console.log(`panel-filter: ${checks} checks PASS`);
