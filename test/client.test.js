import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(
  new URL('../src/client.js', import.meta.url),
  'utf8',
);
function setup(broken = false, { active, protocolVersion = 1 } = {}) {
  const nativeViews = new Map();
  const rows = new Map([
    ['A', []],
    ['B', []],
  ]);
  const calls = [],
    cleanups = [];
  const sidebar = {
    mounted: { getSnapshot: () => 'B' },
    active: () => active,
    isExpanded: () => true,
    actionsFor: (s) =>
      rows.has(s)
        ? {
            focusTab: (s, t) => calls.push(['focus', s, t]),
            setExpanded: (s, v) => calls.push(['expanded', s, v]),
          }
        : undefined,
    tabsIn: (s) => rows.get(s) ?? [],
    openTabIn(s, kind) {
      const id = `tab${rows.get(s).length + 1}`;
      rows.get(s).push({ id, kind });
      if (kind === 'browser') {
        const view = new Element();
        view.setAttribute('name', `native-${s}-${id}`);
        view.closest = (selector) => ({
          dataset: selector.includes('session')
            ? { sidebarRightSession: s }
            : { sidebarRightTab: id },
        });
        nativeViews.set(s + id, view);
      }
      calls.push(['open', s]);
    },
    closeIn(s, t) {
      rows.set(
        s,
        rows.get(s).filter((x) => x.id !== t),
      );
      calls.push(['close', s, t]);
    },
  };
  class Element extends EventTarget {
    style = {};
    dataset = {};
    attributes = new Map();
    children = [];
    isConnected = true;
    setAttribute(k, v) {
      this.attributes.set(k, v);
    }
    getAttribute(k) {
      return this.attributes.get(k);
    }
    append(child) {
      this.children.push(child);
      queueMicrotask(() => child.dispatchEvent(new Event('dom-ready')));
    }
    remove() {
      this.isConnected = false;
    }
    getURL() {
      return this.url ?? 'about:blank';
    }
    getTitle() {
      return 'test';
    }
    async loadURL(url) {
      this.url = url;
    }
  }
  const acquired = [],
    openers = new Map();
  let leases = 0;
  const bridge = {
    acquire: async (session) => (
      acquired.push(session),
      {
        lease: `lease-${session}-${++leases}`,
        partition: session,
      }
    ),
    release: async (lease) => calls.push(['release', lease]),
    // DSH forwards a guest's window.open to whoever subscribed to its lease.
    onOpenRequested(lease, listener) {
      openers.set(lease, listener);
      return () => openers.delete(lease);
    },
  };
  if (broken) delete bridge.acquire;
  const window = {
    addEventListener() {},
    removeEventListener() {},
    dshDesktop: { protocolVersion, browser: bridge },
    __ModuleLoader__: {
      load: (d) =>
        d
          .factory(() => ({}))
          .apply({
            sidebarRight: sidebar,
            sidebarRightTabs: { register: () => () => {} },
            slots: { inject: () => () => {}, register: () => () => {} },
            effect: (fn) => cleanups.push(fn()),
          }),
    },
  };
  vm.runInNewContext(source, {
    window,
    document: {
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll: () => [...nativeViews.values()],
      createElement: () => new Element(),
      body: new Element(),
    },
    URL,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    console,
  });
  return {
    api: window.__dshWebBrowser,
    acquired,
    openers,
    calls,
    rows,
    dispose: async () => {
      for (const c of cleanups.reverse()) await c?.();
    },
  };
}
test('background session owns page lifetime independently of selected chat', async () => {
  const { api, calls, dispose } = setup();
  try {
    const tab = await api.open('A', 'https://example.org', false);
    assert.equal(api.list('A').length, 1);
    assert.equal(api.list('B').length, 0);
    assert.ok(api.lease('A', tab.tabId));
    assert.throws(() => api.lease('B', tab.tabId), /another chat/);
    api.focus('A', tab.tabId);
    await api.close('A', tab.tabId);
    assert.equal(api.list('A').length, 0);
    assert.equal(api.status().visibleSession, 'B');
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus', 'release', 'close'],
    );
  } finally {
    await dispose();
  }
});
test('a missing chat ID and invalid URLs cannot create pages', async () => {
  const { api, acquired, dispose } = setup();
  try {
    await assert.rejects(api.open('', 'https://example.org'), /chat ID/);
    await assert.rejects(api.open('A', 'file:///etc/passwd'), /HTTP/);
    assert.deepEqual(acquired, []);
  } finally {
    await dispose();
  }
});
test('a chat never opened in the DSH window browses in the background until it is', async () => {
  const { api, calls, rows, openers, dispose } = setup();
  try {
    // C was only used from another device: the sidebar does not know it.
    const quiet = await api.open('C', 'https://example.org');
    assert.deepEqual(plain(quiet), { tabId: quiet.tabId, background: true });
    // Asked to show a page, it says that nobody can see it.
    const shown = await api.open('C', 'https://example.org/2', false, {
      deferLoad: true,
    });
    assert.equal(shown.pendingLoad, true);
    assert.equal(shown.background, true);
    assert.equal(shown.visible, false);
    assert.match(shown.message, /cannot see it/);
    api.load('C', shown.tabId);
    const focused = api.focus('C', shown.tabId);
    assert.equal(focused.tabId, shown.tabId);
    assert.equal(focused.visible, false);
    assert.match(focused.message, /cannot see it/);
    // Everything else works, and other chats still cannot reach its pages.
    assert.ok(api.lease('C', shown.tabId));
    assert.throws(() => api.lease('B', shown.tabId), /Unknown tab/);
    assert.throws(() => api.focus('C', 'missing'), /Unknown tab/);
    assert.equal(api.hide('C', shown.tabId).background, true);
    assert.equal(api.captureSurface('C', shown.tabId, true).raised, true);
    openers.get(api.lease('C', shown.tabId))({ url: 'https://popup.example/' });
    assert.equal((await api.opened('C', shown.tabId)).length, 1);
    assert.equal(api.list('C').length, 3);
    await api.close('C', quiet.tabId);
    assert.equal(api.list('C').length, 2);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['release'],
    );
    // Once the window opens the chat, the same page can be shown.
    const lease = api.lease('C', shown.tabId);
    rows.set('C', []);
    assert.equal(api.focus('C', shown.tabId).message, undefined);
    assert.equal(api.lease('C', shown.tabId), lease);
    assert.equal(
      api.list('C').find((t) => t.tabId === shown.tabId).background,
      false,
    );
  } finally {
    await dispose();
  }
});
test('plugin disposal releases every leased webview', async () => {
  const { api, calls, dispose } = setup();
  await api.open('A', 'https://example.org');
  await api.open('B', 'https://example.org');
  await dispose();
  assert.equal(calls.filter((c) => c[0] === 'release').length, 2);
});

test('identical tab IDs in different chats never collide', async () => {
  const { api, dispose } = setup();
  try {
    const a = await api.open('A', 'https://a.example', false);
    const b = await api.open('B', 'https://b.example', false);
    assert.equal(a.tabId, b.tabId);
    assert.equal(api.list('A')[0].native, false);
    assert.equal(api.list('B')[0].native, true);
    await api.close('A', a.tabId);
    assert.equal(api.list('B').length, 1);
  } finally {
    await dispose();
  }
});

test('invisible tabs never open sidebar; focus presents the same guest with a stable ID', async () => {
  const { api, calls, dispose } = setup();
  try {
    const tab = await api.open('B', 'https://example.org');
    const lease = api.lease('B', tab.tabId);
    assert.equal(calls.length, 0);
    assert.equal(api.list('B')[0].background, true);
    api.focus('B', tab.tabId);
    assert.equal(api.lease('B', tab.tabId), lease);
    assert.equal(api.list('B')[0].background, false);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus'],
    );
    await api.close('B', tab.tabId);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus', 'release', 'close'],
    );
  } finally {
    await dispose();
  }
});
test('closing an invisible tab never touches sidebar state', async () => {
  const { api, calls, dispose } = setup();
  try {
    const tab = await api.open('B', 'https://example.org');
    await api.close('B', tab.tabId);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['release'],
    );
    assert.equal(api.list('B').length, 0);
  } finally {
    await dispose();
  }
});
test('hide preserves the running guest and can reveal it again', async () => {
  const { api, dispose } = setup();
  try {
    const tab = await api.open('A', 'https://example.org'),
      lease = api.lease('A', tab.tabId);
    api.focus('A', tab.tabId);
    api.hide('A', tab.tabId);
    assert.equal(api.list('A')[0].background, true);
    assert.equal(api.lease('A', tab.tabId), lease);
    api.focus('A', tab.tabId);
    assert.equal(api.lease('A', tab.tabId), lease);
    assert.equal(api.list('A')[0].background, false);
  } finally {
    await dispose();
  }
});

test('missing DSH bridge methods produce an explicit compatibility status', async () => {
  const { api, dispose } = setup(true);
  try {
    assert.match(api.status().compatibilityError, /browser.acquire/);
    assert.equal(api.open, undefined);
  } finally {
    await dispose();
  }
});

test('native pages retain DSH ownership on plugin disposal', async () => {
  const { api, calls, dispose } = setup();
  const tab = await api.open('B', 'https://example.org', false);
  assert.equal(api.list('B')[0].native, true);
  assert.match(api.lease('B', tab.tabId), /^native-B/);
  assert.throws(() => api.lease('A', tab.tabId), /Unknown tab/);
  await dispose();
  assert.equal(
    calls.some((c) => c[0] === 'release'),
    false,
  );
});

// The client runs in a vm realm; compare its objects structurally.
const plain = (value) => JSON.parse(JSON.stringify(value));
test('status warns when DSH markup or desktop protocol stop matching', async () => {
  const healthy = setup();
  try {
    assert.deepEqual(plain(healthy.api.status().diagnostics.warnings), []);
  } finally {
    await healthy.dispose();
  }
  const changed = setup(false, {
    active: { id: 'tab-x', kind: 'browser' },
    protocolVersion: 2,
  });
  try {
    const { warnings } = changed.api.status().diagnostics;
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /markup may have changed/);
    assert.match(warnings[1], /protocol 2/);
  } finally {
    await changed.dispose();
  }
});
test('capture surface raises parked plugin tabs and reports hidden native tabs', async () => {
  const { api, dispose } = setup();
  try {
    const parked = await api.open('B', 'https://example.org');
    assert.deepEqual(plain(api.captureSurface('B', parked.tabId, true)), {
      native: false,
      visible: false,
      raised: true,
    });
    const native = await api.open('B', 'https://example.org', false);
    assert.deepEqual(plain(api.captureSurface('B', native.tabId, true)), {
      native: true,
      visible: false,
    });
    assert.throws(
      () => api.captureSurface('B', 'missing', true),
      /Unknown tab/,
    );
  } finally {
    await dispose();
  }
});
test('plugin tabs use storage private to the calling chat', async () => {
  const { api, acquired, dispose } = setup();
  try {
    await api.open('A', 'https://example.org');
    await api.open('A', 'https://example.org/2');
    await api.open('B', 'https://example.org');
    assert.deepEqual(acquired, [
      'dsh-web-browser:A',
      'dsh-web-browser:A',
      'dsh-web-browser:B',
    ]);
  } finally {
    await dispose();
  }
});
test('a tab opened by a page is reported once, to its own chat', async () => {
  const { api, openers, dispose } = setup();
  try {
    const parent = await api.open('A', 'https://example.org');
    openers.get(api.lease('A', parent.tabId))({
      url: 'https://example.org/popup',
    });
    const opened = plain(await api.opened('A', parent.tabId));
    assert.equal(opened.length, 1);
    assert.notEqual(opened[0], parent.tabId);
    assert.ok(api.list('A').some((tab) => tab.tabId === opened[0]));
    assert.deepEqual(plain(await api.opened('A', parent.tabId)), []);
    assert.deepEqual(plain(await api.opened('B', parent.tabId)), []);
    // A popup that cannot be opened is dropped (and logged), not reported.
    const { error } = console;
    console.error = () => {};
    try {
      openers.get(api.lease('A', parent.tabId))({ url: 'about:blank' });
      assert.deepEqual(plain(await api.opened('A', parent.tabId)), []);
    } finally {
      console.error = error;
    }
  } finally {
    await dispose();
  }
});
test('search and fetch pages ignore popups', async () => {
  const { api, openers, dispose } = setup();
  try {
    const page = await api.open('web-engine:1', 'https://example.org');
    assert.ok(api.lease('web-engine:1', page.tabId));
    assert.equal(openers.size, 0, 'nothing listens for their popups');
    assert.deepEqual(plain(await api.opened('web-engine:1', page.tabId)), []);
  } finally {
    await dispose();
  }
});
