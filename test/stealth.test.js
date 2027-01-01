import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  applyStealth,
  chromeVersion,
  cleanUserAgent,
  hideAutomation,
} from '../src/stealth.js';
import { PageContext } from '../src/frames.js';
import { SidebarController } from '../src/controller.js';

const ELECTRON_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @deepseek-ai/dsh-desktop/0.2.2-rc.5 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36';
const CLEAN_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.130 Safari/537.36';

test('chromeVersion reads the engine version from a UA or version field', () => {
  assert.equal(chromeVersion(ELECTRON_UA), '152.0.7977.130');
  assert.equal(chromeVersion('Chrome/120.0.6099.109'), '120.0.6099.109');
  assert.equal(chromeVersion('Mozilla/5.0 (X11; Linux)'), null);
  assert.equal(chromeVersion(undefined), null);
});

test('cleanUserAgent drops the app and Electron tokens, keeps platform and version', () => {
  assert.equal(cleanUserAgent(ELECTRON_UA), CLEAN_UA);
  // An explicit version wins, e.g. from /json/version's Browser field.
  assert.match(cleanUserAgent(ELECTRON_UA, '120.0.0'), /Chrome\/120\.0\.0 /);
  assert.equal(cleanUserAgent(undefined), null, 'no version, no identity');
  assert.match(
    cleanUserAgent(undefined, '120'),
    /^Mozilla\/5\.0 \(X11; Linux x86_64\)/,
  );
});

test('the new-document script hides webdriver and rebuilds client hints', () => {
  assert.match(hideAutomation, /delete Navigator\.prototype\.webdriver/);
  assert.match(hideAutomation, /userAgentData/);
  assert.match(hideAutomation, /Google Chrome/);
  assert.match(hideAutomation, /Not\?A_Brand/);
  assert.ok(!/electron|dsh-desktop/i.test(hideAutomation), 'no Electron leaks');
  // The script must be a single immediately-invoked statement.
  assert.equal(
    (0, eval)(`${hideAutomation}; 1`),
    1,
    'evaluates cleanly outside a browser',
  );
});

// Minimal CDP double recording calls per session.
function fakeCdp(fail = '') {
  const calls = [];
  return {
    calls,
    async call(method, params = {}, _signal, sessionId) {
      calls.push([sessionId ?? '', method, params]);
      if (method === fail) throw new Error('not supported');
      return {};
    },
  };
}

test('applyStealth overrides the UA and injects the script', async () => {
  const cdp = fakeCdp();
  const identity = { userAgent: ELECTRON_UA, chromeVersion: '152.0.7977.130' };
  assert.equal(await applyStealth(cdp, identity), true);
  const ua = cdp.calls.find(([, m]) => m === 'Emulation.setUserAgentOverride');
  assert.equal(ua[0], '', 'applies to the target session');
  // UA only: Electron's protocol rejects the userAgentMetadata parameter.
  assert.deepEqual(Object.keys(ua[2]), ['userAgent']);
  assert.equal(ua[2].userAgent, CLEAN_UA);
  const injected = cdp.calls.find(
    ([, m]) => m === 'Page.addScriptToEvaluateOnNewDocument',
  );
  assert.equal(injected[2].source, hideAutomation);
});

test('applyStealth is a no-op without a known version and survives refusals', async () => {
  const cdp = fakeCdp();
  assert.equal(await applyStealth(cdp, undefined), false);
  assert.equal(cdp.calls.length, 0);
  // The version can come from the UA itself when /json/version is unavailable.
  assert.equal(await applyStealth(cdp, { userAgent: ELECTRON_UA }), true);
  assert.equal(cdp.calls.length, 2);
  const broken = fakeCdp('Emulation.setUserAgentOverride');
  assert.equal(
    await applyStealth(broken, { userAgent: ELECTRON_UA }),
    false,
    'reports failure when the UA override is refused',
  );
  assert.ok(
    broken.calls.some(([, m]) => m === 'Page.addScriptToEvaluateOnNewDocument'),
    'still hides webdriver',
  );
});

// PageContext double: records CDP calls per session.
function contextCdp() {
  const calls = [];
  const listeners = new Map();
  return {
    calls,
    on(method, fn) {
      listeners.set(method, [...(listeners.get(method) ?? []), fn]);
      return () => {};
    },
    emit(method, params, sessionId) {
      for (const fn of listeners.get(method) ?? []) fn(params, sessionId);
    },
    async call(method, params = {}, _signal, sessionId) {
      calls.push([sessionId ?? '', method, params]);
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: { id: 'main', securityOrigin: 'https://a.test' },
          },
        };
      return {};
    },
    async evaluate() {
      return 'ignored';
    },
  };
}

test('PageContext applies the identity before the first load', async () => {
  const cdp = contextCdp();
  const ctx = new PageContext(cdp, { userAgent: ELECTRON_UA });
  await ctx.init();
  const ua = cdp.calls.find(([, m]) => m === 'Emulation.setUserAgentOverride');
  assert.ok(ua, 'UA override issued on init');
  assert.equal(ua[2].userAgent, CLEAN_UA);
  assert.ok(
    cdp.calls.some(([, m]) => m === 'Page.addScriptToEvaluateOnNewDocument'),
  );
});

test('YouTube retains native browser APIs and the UA follows top-level navigation', async () => {
  const cdp = contextCdp();
  const url = 'https://www.youtube.com/watch?v=test';
  const ctx = new PageContext(cdp, { userAgent: ELECTRON_UA }, undefined, url);
  await ctx.init();
  const overrides = () =>
    cdp.calls
      .filter(([, method]) => method === 'Emulation.setUserAgentOverride')
      .map(([, , params]) => params.userAgent);
  assert.deepEqual(overrides(), []);
  class Navigator {}
  Navigator.prototype.webdriver = false;
  vm.runInNewContext(hideAutomation, {
    URL,
    location: { href: url },
    Navigator,
    navigator: { userAgent: ELECTRON_UA },
  });
  assert.equal(Navigator.prototype.webdriver, false);
  assert.equal(Navigator.prototype.userAgentData, undefined);
  await ctx.prepareNavigation('https://youtube.com.example.org/');
  assert.deepEqual(overrides(), [CLEAN_UA]);
  const navigate = (frameId) =>
    cdp.emit('Network.requestWillBeSent', {
      frameId,
      type: 'Document',
      request: { url },
    });
  navigate('child');
  assert.deepEqual(overrides(), [CLEAN_UA]);
  navigate('main');
  assert.deepEqual(overrides(), [CLEAN_UA, '']);
});

test('PageContext gives out-of-process frames their own clean identity', async () => {
  const cdp = contextCdp();
  const ctx = new PageContext(cdp, {
    userAgent: ELECTRON_UA,
    chromeVersion: '152.0.7977.130',
  });
  await ctx.init();
  cdp.emit('Target.attachedToTarget', {
    sessionId: 'child-1',
    targetInfo: { type: 'iframe', targetId: 'frame-1', url: 'https://b.test/' },
  });
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  const ua = cdp.calls.find(
    ([s, m]) => m === 'Emulation.setUserAgentOverride' && s === 'child-1',
  );
  assert.ok(ua, 'child session gets the override');
  assert.equal(ua[2].userAgent, CLEAN_UA);
  assert.ok(
    cdp.calls.some(
      ([s, m]) =>
        m === 'Page.addScriptToEvaluateOnNewDocument' && s === 'child-1',
    ),
  );
});

test('PageContext without an identity leaves the page alone', async () => {
  const cdp = contextCdp();
  const ctx = new PageContext(cdp);
  await ctx.init();
  assert.ok(!cdp.calls.some(([, m]) => m === 'Emulation.setUserAgentOverride'));
});

test('the controller identity method survives its cache field', async () => {
  // A constructor field named `identity` shadowed the identity() method:
  // the own property won, every call threw, and stealth was skipped.
  const controller = new SidebarController({
    endpoint: 'http://127.0.0.1:9',
  });
  assert.equal(typeof controller.identity, 'function');
  controller.base = 'http://127.0.0.1:9'; // execute() sets this before use.
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(url, 'http://127.0.0.1:9/json/version');
    return {
      ok: true,
      json: async () => ({
        'User-Agent': ELECTRON_UA,
        Browser: 'Chrome/152.0.7977.130',
      }),
    };
  };
  try {
    const identity = await controller.identity();
    assert.deepEqual(identity, {
      userAgent: ELECTRON_UA,
      chromeVersion: '152.0.7977.130',
    });
    assert.equal(await controller.identity(), identity, 'cached');
    assert.equal(calls, 1, 'fetched once');
  } finally {
    globalThis.fetch = realFetch;
    controller.dispose();
  }
});

test('pages opened at the same time all get the identity', async () => {
  // The second of two concurrent callers used to get nothing, and its page
  // kept the Electron shape for life.
  const controller = new SidebarController({
    endpoint: 'http://127.0.0.1:9',
  });
  controller.base = 'http://127.0.0.1:9';
  const realFetch = globalThis.fetch;
  let calls = 0,
    fail = false;
  globalThis.fetch = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (fail) throw new Error('connection refused');
    return {
      ok: true,
      json: async () => ({ 'User-Agent': ELECTRON_UA, Browser: 'Chrome/152' }),
    };
  };
  try {
    fail = true;
    assert.equal(await controller.identity(), null);
    fail = false;
    const [first, second] = await Promise.all([
      controller.identity(),
      controller.identity(),
    ]);
    assert.equal(first.userAgent, ELECTRON_UA, 'a failed read is asked again');
    assert.equal(second, first);
    assert.equal(calls, 2, 'one failed read, one shared read');
  } finally {
    globalThis.fetch = realFetch;
    controller.dispose();
  }
});
