/**
 * Panel filter contract: the `plugins.detail.section` contribution must paint on this
 * bundle's own detail page and nowhere else. The slot is mounted for every plugin
 * page, so a subject we cannot read has to fall through to null — not render.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

/** Run the browser bundle headlessly and return the registered section renderer. */
function loadFilter() {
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

  let renderer;
  const ctx = {
    effect: (fn) => { fn(); return () => {}; },
    locale: { register: () => {}, bind: () => (k) => k },
    slots: {
      inject: (_name, fn) => fn(),
      register: (_spec, fn) => { renderer = fn; },
    },
  };
  mod.apply(ctx);
  return renderer;
}

const SELF = 'dsh-rollback-tool';
const render = loadFilter();

// Its own page — both subject shapes DSH can mount a detail page with.
assert.notEqual(
  render({ subject: { kind: 'bundle', pkg: { name: SELF } } }),
  null,
  'renders on its own bundle page'
);
assert.notEqual(
  render({ subject: { kind: 'row', pkg: { name: SELF }, row: { rowId: SELF } } }),
  null,
  'renders on its own row page'
);

// Someone else's page.
assert.equal(
  render({ subject: { kind: 'bundle', pkg: { name: 'dsh-ops' } } }),
  null,
  'stays off another bundle page'
);
assert.equal(
  render({ subject: { kind: 'row', pkg: { name: 'dshmarket' }, row: { rowId: 'x' } } }),
  null,
  'stays off another row page'
);

// Unreadable subjects must not fall through to a render.
for (const props of [
  undefined,
  {},
  { subject: undefined },
  { subject: { kind: 'bundle' } },
  { subject: { kind: 'bundle', pkg: {} } },
  { subject: { kind: 'item', pkg: { name: SELF } } },
]) {
  assert.equal(
    render(props),
    null,
    `stays off unreadable subject: ${JSON.stringify(props)}`
  );
}

console.log('panel-filter: 8/8 PASS');
