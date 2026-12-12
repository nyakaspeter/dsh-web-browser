import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { CDP, endpoint, website } from '../src/cdp.js';
import {
  apply,
  BROWSER_GUIDANCE,
  claimProviders,
  GUIDANCE,
} from '../src/index.js';

test('restricts debugging transport to loopback and navigation to HTTP(S)', () => {
  for (const value of [
    'http://example.com:9222',
    'http://127.0.0.1:9222/path',
    'https://127.0.0.1:9222',
    'http://u:p@127.0.0.1:9222',
  ])
    assert.throws(() => endpoint(value));
  assert.equal(endpoint('http://127.0.0.1:41234/'), 'http://127.0.0.1:41234');
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://u:p@example.com',
  ])
    assert.throws(() => website(url));
  assert.equal(website('https://example.com'), 'https://example.com/');
});
test('CDP propagates errors, collects events, and cancels requests', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  server.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.method === 'hang') return;
      ws.send(
        JSON.stringify({
          method: 'Log.entryAdded',
          params: { entry: { text: 'test' } },
        }),
      );
      ws.send(
        JSON.stringify(
          m.method === 'bad'
            ? { id: m.id, error: { message: 'rejected' } }
            : { id: m.id, result: { result: { value: 42 } } },
        ),
      );
    }),
  );
  const c = await CDP.connect(base.replace('http:', 'ws:'), base);
  try {
    assert.equal(await c.evaluate('21*2'), 42);
    await assert.rejects(c.call('bad'), /rejected/);
    const abort = new AbortController();
    const pending = c.call('hang', {}, abort.signal);
    abort.abort(new Error('cancelled'));
    await assert.rejects(pending, /cancelled/);
    assert.equal(c.pending.size, 0);
  } finally {
    c.close();
    await new Promise((r) => server.close(r));
  }
});
test('tool validates action and requires a live agent', async () => {
  let tool;
  const cleanup = [];
  apply({
    effect: (fn) => cleanup.push(fn()),
    tools: { register: (t) => (tool = t) },
  });
  try {
    assert.equal(tool.name, 'browser');
    assert.doesNotMatch(tool.description, /cookie/i);
    await assert.rejects(
      tool.execute(
        { action: 'list' },
        { signal: new AbortController().signal },
      ),
      /live DSH chat/,
    );
    await assert.rejects(
      tool.execute(
        { action: 'invalid' },
        { signal: new AbortController().signal },
      ),
      /action/,
    );
  } finally {
    cleanup.forEach((f) => f());
  }
});
test('context budget: tool definition and help stay small', async () => {
  let tool;
  apply({ effect: () => {}, tools: { register: (t) => (tool = t) } });
  const definition = JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  });
  // Sent with every model request; raise these limits only deliberately.
  assert.ok(
    definition.length < 2000,
    `definition is ${definition.length} chars`,
  );
  const { browserHelp } = await import('../src/help.js');
  assert.ok(browserHelp.length < 3500, `help is ${browserHelp.length} chars`);
});
test('registers search, fetch and guidance once DSH provides them', async () => {
  const sections = [],
    providers = { search: [], fetch: [] },
    effects = [];
  let fetchProvider = 'web-browser';
  const web = {
    config: { fetchProvider: { get: () => fetchProvider } },
    registerSearchProvider: (p) => (providers.search.push(p), () => {}),
    registerFetchProvider: (p) => (providers.fetch.push(p), () => {}),
  };
  apply({
    effect: () => {},
    tools: { register: () => {} },
    inject: (deps, callback) => {
      if (deps.includes('settings')) return; // Delayed claim: tested below.
      callback({
        web,
        effect: (fn) => effects.push(fn()),
        systemPrompt: {
          getSectionOrder: (name) => ({ TOOLS_SDK: 5000 })[name],
          section: (s) => sections.push(s),
        },
      });
    },
  });
  assert.equal(providers.search[0].id, 'web-browser');
  assert.equal(providers.fetch[0].id, 'web-browser');
  assert.equal(providers.search[0].available(), true);
  const [section] = sections;
  assert.equal(section.order, 5000);
  assert.equal(section.interpolate, false);
  // Says web_search/web_fetch use the browser only while this plugin backs them.
  assert.match(
    section.text(),
    /web_search and web_fetch run in a real browser/,
  );
  fetchProvider = 'http';
  assert.match(section.text(), /If web_fetch fails/);
  // Also sent with every model request.
  for (const text of [GUIDANCE, BROWSER_GUIDANCE])
    assert.ok(text.length < 1400, `guidance is ${text.length}`);
});
test('claims web providers only when none usable is configured', async () => {
  const missing = (id) =>
    Object.assign(
      new Error(`configured web provider "${id}" is not registered`),
      {
        code: 'WEB_PROVIDER_CONFIGURED_MISSING',
      },
    );
  const installed = ['web-browser', 'deepseek-search-api', 'http'];
  const run = async (search, fetch) => {
    const writes = [];
    const ref = (v) => ({ get: () => v });
    const select = (id) => () => {
      if (!installed.includes(id)) throw missing(id);
    };
    const outcome = await claimProviders(
      {
        config: { searchProvider: ref(search), fetchProvider: ref(fetch) },
        selectSearchProvider: select(search),
        selectFetchProvider: select(fetch),
      },
      { mutate: async (ns, ops) => writes.push([ns, ops]) },
    );
    return { outcome, writes };
  };
  // A removed plugin's provider and an unset one: claimed in one write.
  const stale = await run('ddg', undefined);
  assert.deepEqual(stale.writes, [
    [
      'web',
      [
        { op: 'set', path: ['searchProvider'], value: 'web-browser' },
        { op: 'set', path: ['fetchProvider'], value: 'web-browser' },
      ],
    ],
  ]);
  assert.deepEqual(stale.outcome.before, {
    searchProvider: 'ddg',
    fetchProvider: undefined,
  });
  // The user's installed choices, and our own, stay.
  assert.deepEqual((await run('deepseek-search-api', 'http')).writes, []);
  assert.deepEqual((await run('web-browser', 'web-browser')).writes, []);
});
