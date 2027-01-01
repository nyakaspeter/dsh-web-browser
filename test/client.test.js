import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(
  new URL('../src/client.js', import.meta.url),
  'utf8',
);
// DSH's list of chats: which exist, and which are archived.
function chatList() {
  const removed = new Set(),
    archive = new Set();
  const host = {
    rows: [{ sessionId: 'A' }, { sessionId: 'B' }],
    archived: [],
    ok: true,
    archive(...ids) {
      host.archived = ids;
      archive.forEach((fn) => fn());
    },
    remove: (id) => removed.forEach((fn) => fn(id)),
  };
  const on = (set, fn) => (set.add(fn), () => set.delete(fn));
  const session = {
    list: async () => ({ ok: host.ok, value: { items: host.rows } }),
  };
  host.services = {
    remote: { session, $on: (event, fn) => on(removed, fn) },
    'remote.session': session,
    workspaces: {
      list: {
        getSnapshot: () => ({ archivedSessionIds: host.archived }),
        subscribe: (fn) => on(archive, fn),
      },
    },
  };
  return host;
}
function setup(broken = false, { active, protocolVersion = 1 } = {}) {
  const nativeViews = new Map();
  const rows = new Map([
    ['A', []],
    ['B', []],
  ]);
  const calls = [],
    cleanups = [],
    watchers = new Set(),
    activities = [],
    components = {},
    saved = {},
    host = chatList();
  const rowsChanged = () => watchers.forEach((fn) => fn());
  const sidebar = {
    openTabs: {
      getSnapshot: () =>
        [...rows].flatMap(([sessionId, tabs]) =>
          tabs.map(({ id, kind }) => ({ sessionId, tabId: id, kind })),
        ),
      subscribe: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
    },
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
      rowsChanged();
    },
    closeIn(s, t) {
      rows.set(
        s,
        rows.get(s).filter((x) => x.id !== t),
      );
      calls.push(['close', s, t]);
      rowsChanged();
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
          .factory(() => ({
            createElement: (type, props, ...children) => ({
              type,
              props,
              children,
            }),
            useSyncExternalStore: (subscribe, read) => read(),
          }))
          .apply({
            sidebarRight: sidebar,
            sidebarRightTabs: { register: () => () => {} },
            slots,
            effect: (fn) => cleanups.push(fn()),
            // Runs a callback once every service it names exists, as DSH does.
            inject(names, fn) {
              const services = {
                slots,
                ...host.services,
                sessionPanelActivities: {
                  register: (activity) => (
                    activities.push(activity),
                    () => activities.splice(activities.indexOf(activity), 1)
                  ),
                },
              };
              if (names.every((name) => services[name]))
                fn({ ...services, effect: (run) => cleanups.push(run()) });
            },
          }),
    },
  };
  const slots = {
    inject: (name, register) => register() ?? (() => {}),
    register: (options, component) => {
      components[options.name] = { options, component };
      return () => {};
    },
  };
  const document = Object.assign(new EventTarget(), {
    querySelectorAll: () => [...nativeViews.values()],
    createElement: () => new Element(),
    body: new Element(),
  });
  const localStorage = {
    getItem: (key) => saved[key] ?? null,
    setItem() {},
  };
  vm.runInNewContext(source, {
    window,
    localStorage,
    document,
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
    activities,
    components,
    document,
    host,
    saved,
    nativeViews,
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
    assert.deepEqual([...api.filterTabs()], [api.lease('A', tab.tabId)]);
    assert.throws(() => api.lease('B', tab.tabId), /another chat/);
    api.focus('A', tab.tabId);
    await api.close('A', tab.tabId);
    assert.equal(api.list('A').length, 0);
    assert.equal(api.status().visibleSession, 'B');
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus', 'expanded', 'release', 'close'],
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
      ['open', 'focus', 'expanded'],
    );
    await api.close('B', tab.tabId);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus', 'expanded', 'release', 'close'],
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

// The rows DSH draws, without the callbacks.
const rowsOf = (list) =>
  plain(list.getSnapshot()).map(({ id, text, details }) => [
    id,
    text,
    details.statusText,
  ]);
test('the Session panel lists background and sidebar tabs of its own chat', async () => {
  const { api, activities, rows, calls, dispose } = setup();
  try {
    const [activity] = activities;
    assert.equal(activity.title(), 'Browser tabs');
    assert.equal(activity.showOnIsland, false);
    const list = activity.observe('B');
    let updates = 0;
    const stop = list.subscribe(() => updates++);
    assert.deepEqual(rowsOf(list), []);

    const quiet = await api.open('B', 'https://example.org/a');
    await api.open('A', 'https://example.com');
    await api.open('web-engine:1', 'https://example.net');
    assert.ok(updates > 0);
    assert.deepEqual(rowsOf(list), [[quiet.tabId, 'test', 'Background']]);
    const [row] = list.getSnapshot();
    assert.equal(row.status, 'waiting');
    assert.equal(row.time, null);
    assert.deepEqual(plain(row.details), {
      statusText: 'Background',
      description: ['https://example.org/a'],
    });
    assert.equal(list.getSnapshot(), list.getSnapshot());

    // Pressing the row shows the page; the sidebar opens if it was collapsed.
    calls.length = 0;
    row.action.onClick();
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['open', 'focus', 'expanded'],
    );
    assert.deepEqual(rowsOf(list), [[quiet.tabId, 'test', 'In sidebar']]);
    assert.equal(list.getSnapshot()[0].action, row.action);

    // A tab of DSH's own, and one of another kind that is not a browser.
    rows.get('B').push({ id: 'files', kind: 'files' });
    const native = await api.open('B', 'https://example.org/b', false);
    assert.equal(native.native, true);
    assert.deepEqual(
      rowsOf(list).map(([id, , place]) => [id, place]),
      [
        [quiet.tabId, 'In sidebar'],
        [native.tabId, 'In sidebar'],
      ],
    );

    api.hide('B', quiet.tabId);
    assert.equal(rowsOf(list)[0][2], 'Background');
    stop();
    updates = 0;
    await api.close('B', quiet.tabId);
    assert.equal(updates, 0);
    // Read again without a subscriber, then with one: never a stale list.
    list.subscribe(() => {})();
    assert.deepEqual(
      rowsOf(list).map(([id]) => id),
      [native.tabId],
    );
  } finally {
    await dispose();
  }
  assert.equal(activities.length, 0);
});
test('a row follows its page title and never shows the lease address', async () => {
  const { api, activities, document, nativeViews, dispose } = setup();
  try {
    const list = activities[0].observe('B');
    list.subscribe(() => {});
    const { tabId } = await api.open('B', 'https://example.org', false);
    const view = nativeViews.get(`B${tabId}`);
    view.url = 'about:blank#lease';
    document.dispatchEvent(new Event('did-navigate'));
    assert.deepEqual(rowsOf(list), [[tabId, 'Browser', 'In sidebar']]);
    view.url = 'https://news.example.org/today';
    view.getTitle = () => '';
    document.dispatchEvent(new Event('did-navigate'));
    assert.equal(rowsOf(list)[0][1], 'news.example.org');
    view.getTitle = () => 'Today';
    document.dispatchEvent(new Event('page-title-updated'));
    assert.equal(rowsOf(list)[0][1], 'Today');
    // A webview that is not ready throws; DSH's panel must not break on it.
    view.getURL = () => {
      throw new Error('The WebView must be attached to the DOM');
    };
    document.dispatchEvent(new Event('dom-ready'));
    assert.equal(rowsOf(list)[0][1], 'Browser');
  } finally {
    await dispose();
  }
});
test('a row shows the icon its page hands over, once per site', async () => {
  const { api, activities, nativeViews, document, dispose } = setup();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const list = activities[0].observe('B');
    list.subscribe(() => {});
    const { tabId } = await api.open('B', 'https://example.org', false);
    const view = nativeViews.get(`B${tabId}`);
    let answer = 'data:image/png;base64,AAAA',
      asked = 0;
    view.executeJavaScript = async (code) => {
      new vm.Script(code); // It must survive being sent as text.
      asked++;
      return answer;
    };
    const go = async (url) => {
      view.url = url;
      document.dispatchEvent(new Event('did-navigate'));
      list.getSnapshot();
      await settle();
      return list.getSnapshot()[0].icon;
    };
    assert.equal(await go('https://one.example/a'), answer);
    assert.equal(await go('https://one.example/b'), answer);
    assert.equal(asked, 1);
    // Pages can answer with anything: only a small PNG is ever shown.
    for (const [i, bad] of [
      null,
      'https://evil.example/x.png',
      'data:image/svg+xml;base64,AAAA',
      'data:image/png;base64,AAAA" onerror="x',
      `data:image/png;base64,${'A'.repeat(30_000)}`,
      { toString: () => 'data:image/png;base64,AAAA' },
    ].entries()) {
      answer = bad;
      assert.equal(await go(`https://bad${i}.example/`), undefined);
    }
  } finally {
    await dispose();
  }
});
test('a tab DSH has not restored yet keeps its saved name', () => {
  const { activities, rows, saved } = setup();
  rows.get('B').push({ id: 'tab7', kind: 'browser' });
  const read = () => rowsOf(activities[0].observe('B'));
  assert.deepEqual(read(), [['tab7', 'Browser', 'In sidebar']]);
  const page = { kind: 'http', url: 'https://example.org/a', title: 'Saved' };
  const save = (entries) =>
    (saved['dsh.sidebar-browser.v1.B'] = JSON.stringify({
      byTab: { tab7: { entries, index: 0 } },
    }));
  save([page]);
  assert.deepEqual(read(), [['tab7', 'Saved', 'In sidebar']]);
  save([{ ...page, title: undefined }]);
  assert.deepEqual(read(), [['tab7', 'example.org', 'In sidebar']]);
  save([]);
  assert.deepEqual(read(), [['tab7', 'Browser', 'In sidebar']]);
});
test('the close button of a row ends a background page and a DSH tab', async () => {
  const { api, activities, components, calls, dispose } = setup();
  try {
    const { options, component } =
      components['conversation.session.panel.activity.item.actions'];
    assert.equal(options.key, activities[0].id);
    const list = activities[0].observe('B');
    list.subscribe(() => {});
    const quiet = await api.open('B', 'https://example.org'),
      native = await api.open('B', 'https://example.org', false);
    const press = async (itemId) => {
      const button = component({ ...options.inject('B'), itemId });
      assert.equal(button.props['aria-label'].startsWith('Close '), true);
      // The mark that draws the row fainter.
      assert.equal(
        button.props['data-web-browser-background'],
        itemId === quiet.tabId || undefined,
      );
      button.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    calls.length = 0;
    await press(quiet.tabId);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['release'],
    );
    await press(native.tabId);
    assert.deepEqual(calls.at(-1), ['close', 'B', native.tabId]);
    assert.deepEqual(rowsOf(list), []);
    assert.equal(component({ ...options.inject('B'), itemId: 'gone' }), null);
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
  assert.deepEqual([...api.filterTabs()], [api.lease('B', tab.tabId)]);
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

const openPages = async (api, chats) => {
  for (const chat of chats) await api.open(chat, 'https://example.org');
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
test('archiving a chat closes its pages, unless it is undone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, calls, host, dispose } = setup();
  try {
    host.rows.push(
      { sessionId: 'sub', origin: 'subagent', parentSessionId: 'A' },
      { sessionId: 'fork', origin: 'fork', parentSessionId: 'A' },
    );
    await openPages(api, ['A', 'B', 'sub', 'fork', 'web-engine:1']);
    const shown = await api.open('A', 'https://example.org', false);
    const open = () =>
      ['A', 'B', 'sub', 'fork', 'web-engine:1'].map((s) => api.list(s).length);
    host.archive('A');
    t.mock.timers.tick(9000);
    host.archive();
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(open(), [2, 1, 1, 1, 1], 'undone in time');
    host.archive('A');
    t.mock.timers.tick(10_000);
    await settle();
    assert.deepEqual(open(), [0, 1, 0, 1, 1]);
    assert.ok(
      calls.some(([what, , id]) => what === 'close' && id === shown.tabId),
      'its sidebar tab goes too',
    );
  } finally {
    await dispose();
  }
});
test('pages close with a deleted chat, not with one DSH only unloaded', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, host, dispose } = setup();
  const remove = async (id) => {
    host.remove(id);
    t.mock.timers.tick(10_000);
    await settle();
  };
  try {
    await openPages(api, ['A', 'B']);
    await remove('A');
    assert.equal(api.list('A').length, 1, 'still in the list of chats');
    host.rows = [{ sessionId: 'B' }];
    host.ok = false;
    await remove('A');
    assert.equal(api.list('A').length, 1, 'the list could not be read');
    host.ok = true;
    await remove('A');
    assert.equal(api.list('A').length, 0);
    host.rows = [];
    await remove('A');
    assert.equal(api.list('B').length, 1, 'DSH never reported it as removed');
  } finally {
    await dispose();
  }
});

test("an archived chat keeps the user's own tabs, a deleted one keeps none", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, host, rows, dispose } = setup();
  try {
    const agents = await api.open('B', 'https://example.org', false);
    assert.equal(agents.native, true, "an agent's page in DSH's own tab");
    rows.get('B').push({ id: 'mine', kind: 'browser' });
    rows.get('B').push({ id: 'files', kind: 'files' });
    const left = () => rows.get('B').map((tab) => tab.id);
    host.archive('B');
    t.mock.timers.tick(10_000);
    await settle();
    assert.deepEqual(left(), ['mine', 'files']);
    host.rows = [];
    host.remove('B');
    t.mock.timers.tick(10_000);
    await settle();
    assert.deepEqual(left(), ['files']);
  } finally {
    await dispose();
  }
});
