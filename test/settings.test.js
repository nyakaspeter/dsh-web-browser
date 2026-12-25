// The search engine order: its schema, how the engine uses it, and the page
// that edits it.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, statSync } from 'node:fs';
import { Config } from '../src/config.js';
import { WebEngine } from '../src/engine.js';
import { ENGINES, orderedEngines } from '../src/search.js';

const DEFAULT = ENGINES.map((e) => e.id);
const file = (path) => new URL(`../${path}`, import.meta.url);
const manifest = JSON.parse(readFileSync(file('package.json'), 'utf8'));

test('the order setting defaults to the built-in one and refuses other engines', () => {
  assert.deepEqual(Config({}).engines.get(), DEFAULT);
  assert.deepEqual(Config({ engines: ['google'] }).engines.get(), ['google']);
  assert.throws(() => Config({ engines: ['altavista'] }), /altavista/);
});

test('an order that is incomplete or has errors still has every engine once', () => {
  const ids = (order) => orderedEngines(order).map((e) => e.id);
  assert.deepEqual(ids(), DEFAULT);
  assert.deepEqual(ids(['google', 'nope', 'bing', 'google']), [
    'google',
    'bing',
    'startpage',
    'duckduckgo',
    'brave',
  ]);
});

test('searches use the order as it is now, with resting engines last', () => {
  let order = ['google', 'bing'];
  const engine = new WebEngine({}, { order: () => order });
  const ids = () => engine.engines().map((e) => e.id);
  assert.deepEqual(ids().slice(0, 3), ['google', 'bing', 'startpage']);
  order = ['brave'];
  assert.equal(ids()[0], 'brave', 'a change applies without a restart');
  engine.resting.set('brave', Date.now() + 60_000);
  assert.deepEqual([ids()[0], ids().at(-1)], ['startpage', 'brave']);
});

test('the package ships the name DSH shows for it', () => {
  assert.ok(manifest.files.includes('locale'));
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');
  const { meta } = JSON.parse(readFileSync(file('locale/en.json'), 'utf8'));
  assert.equal(meta.title, 'Web browser');
});

test('the package ships an icon DSH accepts', () => {
  const icon = manifest.icon.replace('./', '');
  assert.ok(manifest.files.includes(icon));
  assert.ok(statSync(file(icon)).size < 256 * 1024);
  assert.match(readFileSync(file(icon), 'utf8'), /^<svg [^>]*viewBox=/);
});

// Loads client.js with just enough of React to render the settings page, and
// a form store in place of DSH's.
function page({ engines, writable = true, accept = true } = {}) {
  const writes = [],
    cells = [],
    registered = [];
  let cursor = 0;
  const cell = (initial) => {
    const i = cursor++;
    if (!(i in cells)) cells[i] = initial;
    return i;
  };
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...props, children: children.flat(Infinity) },
    }),
    useState(initial) {
      const i = cell(initial);
      return [cells[i], (value) => (cells[i] = value)];
    },
    useRef: (current) => cells[cell({ current })],
    useLayoutEffect() {},
    useSyncExternalStore: (subscribe, read) => read(),
  };
  const SettingsForm = () => {};
  const snapshot = { status: 'ready', writable, value: { engines } };
  const write = (value) => {
    writes.push(value);
    if (accept) snapshot.value = { engines: value ?? DEFAULT };
    return Promise.resolve(accept);
  };
  const configForms = {
    get: (entry) => {
      assert.equal(entry, 'web-browser');
      return {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        set: (field, value) => (assert.equal(field, 'engines'), write(value)),
        unset: (field) => (assert.equal(field, 'engines'), write(undefined)),
      };
    },
    whileServed: (entries, register) => register(),
  };
  const slots = {
    inject: (name, register) => register(),
    register: (slot, component) => registered.push({ slot, component }),
  };
  const node = { append() {}, remove() {} };
  vm.runInNewContext(readFileSync(file('src/client.js'), 'utf8'), {
    document: { createElement: () => ({ ...node }), body: node },
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          const plugin = factory((id) =>
            id === 'react' ? React : { SettingsForm },
          );
          // Only the settings part: the sidebar is not there to register with.
          try {
            plugin.apply({
              inject: (deps, callback) => {
                if (deps.includes('configForms'))
                  callback({ configForms, slots, effect: (fn) => fn() });
              },
            });
          } catch {}
        },
      },
    },
  });
  const { slot, component } = registered[0];
  const render = () => ((cursor = 0), component({ view: 'page' }));
  const all = (node, type) =>
    !node?.props
      ? []
      : [
          ...(node.type === type ? [node] : []),
          ...node.props.children.flatMap((child) => all(child, type)),
        ];
  const button = (label) =>
    all(render(), 'button').find(
      (b) =>
        b.props['aria-label'] === label || b.props.children.includes(label),
    ).props;
  return {
    slot,
    writes,
    button,
    form: () => render().props,
    order: () => all(render(), 'li').map((li) => li.props['data-engine']),
    save: async () => {
      render().props.onSave();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}
// Values from the page's own context fail strict prototype comparison.
const plain = (value) => JSON.parse(JSON.stringify(value));

test('the settings page lists the engines the plugin has, in the same order', () => {
  const view = page();
  assert.deepEqual(plain(view.slot), {
    name: 'plugins.bundle.config',
    key: manifest.name,
  });
  assert.deepEqual(plain(view.order()), DEFAULT);
  assert.equal(view.form().state.dirty, false);
  assert.equal(view.button('Move Startpage up').disabled, true);
  assert.equal(view.button('Move Google down').disabled, true);
  assert.equal(view.button('Use the default order').disabled, true);
});

test('moving an engine writes the new order on Save, and not before', async () => {
  const view = page();
  view.button('Move Bing up').onClick();
  const expected = ['bing', 'startpage', 'duckduckgo', 'brave', 'google'];
  assert.deepEqual(plain(view.order()), expected);
  assert.equal(view.form().state.dirty, true);
  assert.deepEqual(view.writes, []);
  await view.save();
  assert.deepEqual(plain(view.writes), [expected]);
  assert.equal(view.form().state.dirty, false);
});

test('going back to the default order clears the setting', async () => {
  const view = page({ engines: ['google'] });
  assert.equal(view.order()[0], 'google');
  view.button('Use the default order').onClick();
  await view.save();
  assert.deepEqual(view.writes, [undefined]);
  assert.deepEqual(plain(view.order()), DEFAULT);
});

test('a refused save keeps the edit and says so; read-only settings are locked', async () => {
  const view = page({ accept: false });
  view.button('Move Bing up').onClick();
  await view.save();
  assert.equal(view.form().state.failed, true);
  assert.equal(view.form().state.dirty, true);
  assert.equal(view.order()[0], 'bing');
  assert.equal(page({ writable: false }).button('Move Bing up').disabled, true);
});
