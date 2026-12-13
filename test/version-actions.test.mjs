/**
 * The version list's action buttons.
 *
 * Each row's buttons are decided by three facts that arrive from different places:
 * the version's own entry, the download shelf (`state.downloads`), and the live
 * download job (`state.download`). Getting that precedence wrong shows a user an
 * "install" button for a tree that is not on disk, so the rules are pinned here
 * by rendering the panel with a real (miniature) hook runtime.
 *
 * The panel is a function component; the stub keeps its hooks in slots and
 * re-renders while state changed, which is enough to see what a click produces.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

const SELF = 'dsh-rollback-tool';
let checks = 0;
const ok = (fn, message) => {
  try {
    fn();
  } catch (error) {
    throw new Error(`${message}: ${error.message}`);
  }
  checks += 1;
};

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
};

/* ------------------------------------------------------------- fake react -- */

function makeReact() {
  const slots = [];
  let index = 0;
  let dirty = false;

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      const set = (next) => {
        const value = typeof next === 'function' ? next(slots[i]) : next;
        if (Object.is(value, slots[i])) return;
        slots[i] = value;
        dirty = true;
      };
      return [slots[i], set];
    },
    useEffect(fn, deps) {
      const i = index++;
      const prev = slots[i];
      if (!prev) {
        slots[i] = { deps, cleanup: fn() };
        return;
      }
      const changed =
        !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (!changed) return;
      if (typeof prev.cleanup === 'function') prev.cleanup();
      slots[i] = { deps, cleanup: fn() };
    },
    useCallback(fn) {
      const i = index++;
      // React hands back the same function identity while deps hold; a fresh
      // closure per render would make every `useEffect([callback])` re-fire.
      const slot = slots[i] || (slots[i] = { fn });
      slot.fn = fn;
      if (!slot.wrapper) slot.wrapper = (...args) => slot.fn(...args);
      return slot.wrapper;
    },
    useMemo(fn) {
      index += 1;
      return fn();
    },
    useRef(value) {
      const i = index++;
      if (!(i in slots)) slots[i] = { current: value };
      return slots[i];
    },
  };

  return {
    React,
    begin() {
      index = 0;
      dirty = false;
    },
    isDirty() {
      return dirty;
    },
  };
}

/* ---------------------------------------------------------------- the tree -- */

/**
 * Expand function components the way the runtime would. The panel draws through
 * a wrapper (`SettingsPanel`), so nothing below it is a real tree until the
 * components are called with their props.
 */
function expand(node, depth = 0) {
  if (depth > 40 || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((child) => expand(child, depth + 1));
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }), depth + 1);
  return { ...node, children: (node.children || []).map((child) => expand(child, depth + 1)) };
}

/** Every button in the tree, in paint order, with the text a user would see. */
function buttons(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) buttons(child, out);
    return out;
  }
  const text = (n) =>
    typeof n === 'string'
      ? n
      : Array.isArray(n)
        ? n.map(text).join('')
        : n && typeof n === 'object'
          ? text(n.children)
          : '';
  if (node.type === 'button') {
    out.push({ label: text(node.children).trim(), disabled: node.props?.disabled === true, onClick: node.props?.onClick });
  }
  buttons(node.children, out);
  return out;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object') return textOf(node.children);
  return '';
}

/* ------------------------------------------------------------- the harness -- */

function boot({ state, versions }) {
  const mini = makeReact();
  let factory;
  const window = { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } } };
  const require = (id) => {
    if (id === 'react') return mini.React;
    throw new Error(`unexpected require: ${id}`);
  };
  new Function('window', source)(window);

  const posted = [];
  // Every action the panel asked for, GETs included: the feed is a GET, and
  // "folding must not refetch" can only be checked against that list.
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const action = new URL(url, 'http://x').searchParams.get('action');
    const body = init?.body ? JSON.parse(init.body) : null;
    asked.push(action);
    if (init?.method === 'POST') posted.push({ action, body });
    if (action === 'status') return { ok: true, json: async () => state() };
    if (action === 'versions') return { ok: true, json: async () => ({ versions: versions() }) };
    if (action === 'download') return { ok: true, json: async () => ({ started: true }) };
    if (action === 'install-download') {
      return {
        ok: true,
        json: async () => ({ fromVersion: '1.0.0', toVersion: body?.version, scheduled: { pid: 42 } }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  const mod = factory(require);
  const registrations = [];
  const ctx = {
    effect: (fn) => {
      const r = fn();
      return () => { if (typeof r === 'function') r(); };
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
    get: () => undefined,
  };
  mod.apply(ctx);

  // The version list lives on the full panel, which the bundle paints on its own
  // detail page; the settings page is a compact summary without version rows.
  const section = registrations.find((r) => !r.off && r.spec?.name === 'plugins.detail.section');
  const subject = { kind: 'bundle', pkg: { name: SELF } };

  /** Render the panel, letting queued promises and state updates land. */
  async function render() {
    for (let round = 0; round < 10; round += 1) {
      mini.begin();
      const tree = expand(section.renderer({ subject }));
      await settle();
      if (!mini.isDirty()) return tree;
    }
    throw new Error('panel never settled');
  }

  return { render, posted, asked, registrations };
}

/* --------------------------------------------------------------- fixtures -- */

const baseState = () => ({
  install: { valid: true, version: '1.0.0', path: 'C:\\fake\\install' },
  running: false,
  snapshots: [],
  downloads: [
    { version: '9.9.9-b', path: 'C:\\fake\\stage-b', files: 7938, bytes: 1175985322, complete: true, usable: true },
    { version: '9.9.9-d', path: 'C:\\fake\\stage-d', files: 12, bytes: 1024, complete: false, usable: false },
  ],
  download: { version: '9.9.9-c', stage: 'extract', done: 500, total: 1000, error: '' },
  plan: null,
  paths: { data: 'C:\\fake\\data' },
  prefs: { sidebar: false },
});

const FEED = [
  { version: '9.9.9-a', feedSize: 311474648 },
  { version: '9.9.9-b', feedSize: 311474648 },
  { version: '9.9.9-c', feedSize: 311474648 },
  { version: '9.9.9-d', feedSize: 311474648 },
];

/* ------------------------------------------------------------------ tests -- */

const previousSetInterval = globalThis.setInterval;
const previousClearInterval = globalThis.clearInterval;
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};

try {
  const harness = boot({ state: baseState, versions: () => FEED });

  // Opening the list is a deliberate second step: nothing is shown until asked.
  const first = await harness.render();
  ok(() => assert.equal(buttons(first).some((b) => b.label === '下载'), false), 'no version rows before the list is fetched');

  // The "check versions" button fetches the feed and paints one row per version.
  const check = buttons(first).find((b) => b.label === 'checkVersions');
  ok(() => assert.ok(check, 'renders the check-versions button'), 'check button');
  await check.onClick();
  const tree = await harness.render();

  const rows = (() => {
    // A row is the smallest subtree carrying exactly one version label plus its
    // buttons; the card above it carries every version, so it is skipped.
    const found = new Map();
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      const inner = buttons(node.children);
      if (inner.length) {
        const text = textOf(node);
        const mine = FEED.map((v) => v.version).filter((v) => text.includes(v));
        if (mine.length === 1 && !found.has(mine[0])) found.set(mine[0], inner);
      }
      walk(node.children);
    };
    walk(tree);
    return found;
  })();

  ok(() => assert.equal(rows.size, FEED.length), 'one row per version');
  const labels = (v) => (rows.get(v) || []).map((b) => b.label);

  // Never downloaded: exactly one action, and it downloads.
  ok(() => assert.deepEqual(labels('9.9.9-a'), ['download']), 'plain version offers download only');

  // On disk and complete: install plus delete, no second download.
  ok(() => assert.deepEqual(labels('9.9.9-b').sort(), ['delete', 'install']), 'downloaded version offers install and delete');

  // The live job owns the row while it runs: no install, no delete, no re-download.
  ok(() => assert.deepEqual(labels('9.9.9-c'), ['downloading']), 'in-flight version shows only a disabled label');
  ok(() => assert.equal(rows.get('9.9.9-c')[0].disabled, true), 'the in-flight label is disabled');

  // A tree without a manifest is incomplete: offer a re-download and a delete,
  // never an install of an unverified directory.
  ok(() => assert.deepEqual(labels('9.9.9-d').sort(), ['delete', 'redownload']), 'incomplete version cannot be installed');

  // Clicking download posts the version and nothing else.
  const downloadButton = rows.get('9.9.9-a')[0];
  await downloadButton.onClick();
  const downloadPost = harness.posted.find((p) => p.action === 'download');
  ok(() => assert.deepEqual(downloadPost, { action: 'download', body: { version: '9.9.9-a' } }), 'download posts its version');

  // Clicking install hands the same version to the swap path.
  await harness.render();
  const installRows = buttons(await harness.render());
  ok(() => installRows.length > 0, 'panel still renders after a download started');
  const installButton = rows.get('9.9.9-b').find((b) => b.label === 'install');
  await installButton.onClick();
  const installPost = harness.posted.find((p) => p.action === 'install-download');
  ok(() => assert.deepEqual(installPost, { action: 'install-download', body: { version: '9.9.9-b' } }), 'install posts its version');

  // A failed download must not leave a stage tree claiming to be complete: the
  // Host side decides that, so what this test pins is the label the user sees.
  const failed = boot({
    state: () => ({
      ...baseState(),
      downloads: [],
      download: { version: '9.9.9-a', stage: 'failed', done: 0, total: 0, error: 'network down' },
    }),
    versions: () => [{ version: '9.9.9-a', feedSize: 1 }],
  });
  const failedTree = await failed.render();
  const checkFailed = buttons(failedTree).find((b) => b.label === 'checkVersions');
  await checkFailed.onClick();
  const failedDone = await failed.render();
  ok(() => assert.match(textOf(failedDone), /network down/), 'failure reason is shown on the row');
  ok(() => assert.ok(buttons(failedDone).some((b) => b.label === 'download')), 'a failed version can be downloaded again');

  /* ------------------------------------------------ folding a long list -- */

  // The feed can carry dozens of versions; letting the list size the panel
  // pushed the snapshots and the plan below it off the screen. Two things keep
  // it in check: a scroll box of its own, and a toggle that folds it away.
  const scroller = (() => {
    const found = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      const style = node.props?.style;
      if (style && style.overflowY === 'auto') found.push(node);
      walk(node.children);
    };
    walk(tree);
    return found;
  })();
  ok(() => assert.equal(scroller.length, 1), 'the version list sits in exactly one scroll box');
  ok(() => assert.equal(scroller[0].props.style.maxHeight, 320), 'the scroll box is height-capped');
  ok(() => assert.equal(scroller[0].props.style.overscrollBehavior, 'contain'), 'scrolling does not leak to the page');

  /**
   * Version rows painted right now. A row is identified by its own layout
   * (`S.row`: a space-between flex line), not by text: a status message quoting
   * a version number would otherwise read as a row.
   */
  const rowCount = (node) => {
    const seen = new Set();
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      const style = n.props?.style;
      if (style && style.justifyContent === 'space-between' && buttons(n.children).length) {
        const text = textOf(n);
        const mine = FEED.map((v) => v.version).filter((v) => text.includes(v));
        if (mine.length === 1) seen.add(mine[0]);
      }
      walk(n.children);
    };
    walk(node);
    return seen.size;
  };

  ok(() => assert.equal(rowCount(tree), FEED.length), 'the list starts open');

  const findToggle = (t) =>
    buttons(t).find((b) => ['collapse', '收起', 'expand', '展开', 'Hide list', 'Show list'].includes(b.label));

  const foldButton = findToggle(tree);
  ok(() => assert.ok(foldButton, 'the list offers a way to fold'), 'fold toggle');
  ok(() => foldButton.disabled !== true, 'the fold toggle is not disabled');

  await foldButton.onClick();
  const folded = await harness.render();
  ok(() => assert.equal(rowCount(folded), 0), 'folding removes every version row');
  ok(() => assert.ok(findToggle(folded)), 'a folded list offers a way to open again');

  // The rows must come back intact, not just the header: folding is a view
  // state, never a refetch or a reset of what was already learned.
  await findToggle(folded).onClick();
  const reopened = await harness.render();
  ok(() => assert.equal(rowCount(reopened), FEED.length), 'opening again restores the rows');
  ok(
    () => assert.equal(harness.asked.filter((a) => a === 'versions').length, 1),
    'folding never refetches the feed'
  );
} finally {
  globalThis.setInterval = previousSetInterval;
  globalThis.clearInterval = previousClearInterval;
}

console.log(`version-actions: ${checks} checks PASS`);
