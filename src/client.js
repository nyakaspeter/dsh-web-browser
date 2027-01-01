/* Persistent webviews with a session-scoped DSH sidebar presentation. */
window.__ModuleLoader__.load({
  id: 'dsh-web-browser',
  factory: (require) => {
    const React = require('react');
    const icons = require('@deepseek-ai/dsh-client-ui-primitives');
    // Keep BUILD synchronized with package.json; the compatibility test checks it.
    const BUILD = '0.18.0',
      KIND = 'agent-browser',
      PROVIDER = 'dsh-web-browser',
      // The entry's ID in cordis.patch.yml, which names its settings.
      ENTRY = 'web-browser',
      // Keep in sync with ENGINE in engine.js.
      ENGINE = 'web-engine:',
      // Keep in sync with ICON_FRAGMENT in logs.js.
      ICON_FRAGMENT = 'dsh-web-browser-icon';
    const h = React.createElement;
    const keyFor = (session, id) => JSON.stringify([session, id]);

    // ---- Compatibility ---------------------------------------------------
    function missingApis(ctx, sidebar, bridge) {
      const missing = [];
      for (const method of ['acquire', 'release'])
        if (typeof bridge?.[method] !== 'function')
          missing.push(`browser.${method}`);
      for (const method of [
        'openTabIn',
        'closeIn',
        'tabsIn',
        'actionsFor',
        'active',
        'isExpanded',
      ])
        if (typeof sidebar?.[method] !== 'function')
          missing.push(`sidebar.${method}`);
      if (typeof sidebar?.mounted?.getSnapshot !== 'function')
        missing.push('sidebar.mounted.getSnapshot');
      for (const [object, method] of [
        [ctx.sidebarRightTabs, 'register'],
        [ctx.slots, 'inject'],
        [ctx.slots, 'register'],
      ])
        if (typeof object?.[method] !== 'function') missing.push(method);
      return missing;
    }
    // DOM markup is not an API DSH declares; detect when it stops matching.
    function diagnostics(sidebar, nativeView) {
      const session = sidebar.mounted.getSnapshot(),
        warnings = [],
        protocol = window.dshDesktop?.protocolVersion;
      const native = session
        ? sidebar.tabsIn(session).filter((t) => t.kind === 'browser')
        : [];
      const controllable = native.filter((t) =>
        nativeView(session, t.id),
      ).length;
      const active = sidebar.active?.();
      if (
        active?.kind === 'browser' &&
        sidebar.isExpanded() &&
        !nativeView(session, active.id)
      )
        warnings.push(
          'The visible DSH browser tab has no webview matching webview[data-sidebar-browser-frame] inside [data-sidebar-right-session] and [data-sidebar-right-tab]. DSH markup may have changed: native-tab control is unavailable until the plugin is updated.',
        );
      if (protocol !== 1)
        warnings.push(
          `DSH desktop protocol ${protocol ?? 'unknown'} is not the tested version 1; the browser bridge may behave differently.`,
        );
      return {
        desktopProtocol: protocol ?? null,
        nativeTabs: native.length,
        controllableNativeTabs: controllable,
        warnings,
      };
    }

    // ---- Update badge ----------------------------------------------------
    // DSH has no plugin auto-update and its own "update available" tag only
    // covers catalog installs, so this plugin's page gets its own tag beside
    // the version. GitHub is asked at most once a day per renderer.
    const RELEASES =
      'https://api.github.com/repos/nyakaspeter/dsh-web-browser/releases/latest';
    const newer = (a, b) => {
      const parse = (v) =>
        String(v)
          .replace(/^v/, '')
          .split('-')[0]
          .split('.')
          .map((n) => Number(n) || 0);
      const [x, y] = [parse(a), parse(b)];
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
      return false;
    };
    let latestRelease;
    const latest = () =>
      (latestRelease ??= (async () => {
        const key = 'dsh-web-browser:latest-release';
        try {
          const cached = JSON.parse(localStorage.getItem(key) ?? 'null');
          if (cached && Date.now() - cached.checkedAt < 864e5) return cached;
        } catch {}
        try {
          const response = await fetch(RELEASES, {
            headers: { accept: 'application/vnd.github+json' },
          });
          if (!response.ok) return null;
          const release = await response.json();
          const value = {
            checkedAt: Date.now(),
            version: String(release.tag_name ?? '').replace(/^v/, ''),
            url: release.html_url,
          };
          try {
            localStorage.setItem(key, JSON.stringify(value));
          } catch {}
          return value;
        } catch {
          return null;
        }
      })());
    function UpdateBadge({ subject }) {
      const [release, setRelease] = React.useState(null);
      const ours = subject?.kind === 'bundle' && subject.pkg?.name === PROVIDER;
      React.useEffect(() => {
        if (!ours) return;
        let live = true;
        void latest().then((value) => live && setRelease(value));
        return () => {
          live = false;
        };
      }, [ours]);
      if (!ours || !release?.version || !newer(release.version, BUILD))
        return null;
      const label = `Update available: v${release.version}`;
      const open = () =>
        window.open(release.url, '_blank', 'noopener,noreferrer');
      const props = {
        role: 'link',
        tabIndex: 0,
        title:
          'Open the release page. Reinstall from the repository URL to update.',
        onClick: open,
        onKeyDown: (e) => e.key === 'Enter' && open(),
        style: { cursor: 'pointer' },
      };
      return typeof icons.Tag === 'function'
        ? h('span', props, h(icons.Tag, { tone: 'info' }, label))
        : h(
            'span',
            {
              ...props,
              style: {
                ...props.style,
                padding: '1px 6px',
                borderRadius: 'var(--dsw-radius-sm)',
                font: 'var(--dsw-font-xxs-12)',
                color: 'var(--dsw-alias-state-business-primary)',
                border: '.5px solid currentColor',
              },
            },
            label,
          );
    }

    // ---- Settings --------------------------------------------------------
    // The search engines in their default order. Keep in sync with ENGINES in
    // search.js; a test checks it.
    const ENGINES = [
      ['startpage', 'Startpage', 'Shows Google’s results'],
      ['bing', 'Bing'],
      ['duckduckgo', 'DuckDuckGo'],
      ['brave', 'Brave', 'Slower: its links are looked up one by one'],
      ['google', 'Google', 'Slower: its links are looked up one by one'],
    ];
    const DEFAULT_ORDER = ENGINES.map(([id]) => id);
    // A stored order can leave engines out: they follow, as on the host.
    const fullOrder = (stored) => [
      ...new Set([
        ...(Array.isArray(stored) ? stored : []).filter((id) =>
          DEFAULT_ORDER.includes(id),
        ),
        ...DEFAULT_ORDER,
      ]),
    ];
    const moved = (order, id, by) => {
      const from = order.indexOf(id),
        to = from + by;
      if (from < 0 || to < 0 || to >= order.length) return order;
      const next = [...order];
      [next[from], next[to]] = [next[to], next[from]];
      return next;
    };
    const same = (a, b) => a.join() === b.join();
    const FORM_LABELS = {
      unavailable: 'These settings are not available right now.',
      readOnly: 'Settings cannot be changed in this DSH.',
      saveFailed: 'Not saved. Try again.',
      save: 'Save',
      saving: 'Saving…',
    };
    const browsingOptions = {
      blockAds: 'Block ads in built-in browser',
      rejectCookies: 'Automatically reject optional cookies',
    };
    // DSH stores accepted values in form. Keep edits local until Save.
    function createSettings(form) {
      const subscribe = (listener) => form.subscribe(listener),
        read = () => form.getSnapshot();
      return function BrowserSettings() {
        const snapshot = React.useSyncExternalStore(subscribe, read);
        const [draft, setDraft] = React.useState(null);
        const [options, setOptions] = React.useState({});
        const [saving, setSaving] = React.useState(false);
        const [failed, setFailed] = React.useState(false);
        const list = React.useRef(null),
          focus = React.useRef(null);
        const saved = fullOrder(snapshot.value?.engines);
        const order = draft ?? saved;
        const savedOption = (key) => snapshot.value?.[key] !== false;
        const changes = Object.keys(options).filter(
          (key) => options[key] !== savedOption(key),
        );
        const reset = () => {
          setDraft(null);
          setOptions({});
          setFailed(false);
        };
        const locked = saving || !snapshot.writable;
        // Moving a row in the document drops the focus of its buttons.
        React.useLayoutEffect(() => {
          const [id, by] = focus.current ?? [];
          focus.current = null;
          if (!id) return;
          const row = list.current?.querySelector(`[data-engine="${id}"]`);
          const buttons = [...(row?.querySelectorAll('button') ?? [])];
          const button = buttons[by < 0 ? 0 : 1];
          (button?.disabled
            ? buttons.find((b) => !b.disabled)
            : button
          )?.focus();
        }, [draft]);
        const change = (next) => {
          setFailed(false);
          setDraft(next);
        };
        const save = async () => {
          setSaving(true);
          setFailed(false);
          let accepted = false;
          try {
            // The default is stored as no choice, so it can still improve.
            accepted =
              same(order, saved) ||
              (same(order, DEFAULT_ORDER)
                ? await form.unset('engines')
                : await form.set('engines', order));
            for (const key of changes) {
              if (!accepted) break;
              accepted = options[key]
                ? await form.unset(key)
                : await form.set(key, false);
            }
          } catch {
            accepted = false;
          }
          setSaving(false);
          if (accepted) reset();
          else setFailed(true);
        };
        const arrow = (id, name, by) => {
          const disabled = locked || moved(order, id, by) === order;
          const label = `Move ${name} ${by < 0 ? 'up' : 'down'}`;
          return h(
            'button',
            {
              type: 'button',
              title: label,
              'aria-label': label,
              disabled,
              onClick: () => {
                focus.current = [id, by];
                change(moved(order, id, by));
              },
            },
            h(
              'svg',
              { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none' },
              h('path', {
                d: by < 0 ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          );
        };
        return h(
          icons.SettingsForm,
          {
            labels: FORM_LABELS,
            state: {
              available: snapshot.status === 'ready',
              writable: snapshot.writable,
              dirty: !same(order, saved) || changes.length > 0,
              invalid: false,
              saving,
              failed,
            },
            onSave: () => void save(),
            onDiscard: reset,
          },
          h(
            'section',
            {
              'aria-labelledby': 'dsh-browsing-title',
              className: 'dsh-web-browser-browsing',
            },
            h('h4', { id: 'dsh-browsing-title' }, 'Web browsing'),
            Object.entries(browsingOptions).map(([key, label]) =>
              h(
                'label',
                { key, className: 'dsh-web-browser-option' },
                h('input', {
                  type: 'checkbox',
                  checked: options[key] ?? savedOption(key),
                  disabled: locked,
                  onChange: (event) => {
                    setFailed(false);
                    setOptions({ ...options, [key]: event.target.checked });
                  },
                }),
                label,
              ),
            ),
          ),
          h(
            'section',
            {
              className: 'dsh-web-browser-engines',
              'aria-labelledby': 'dsh-web-browser-engines-title',
            },
            h('h4', { id: 'dsh-web-browser-engines-title' }, 'Search engines'),
            h(
              'p',
              null,
              'Searches ask the first engine. The next two add to it when it finds little, and all of them are asked when nothing is found.',
            ),
            h(
              'ol',
              { ref: list },
              order.map((id, i) => {
                const [, name, note] = ENGINES.find((e) => e[0] === id);
                return h(
                  'li',
                  { key: id, 'data-engine': id },
                  h('span', { className: 'position' }, i + 1),
                  h(
                    'span',
                    { className: 'name' },
                    name,
                    note && h('small', null, note),
                  ),
                  arrow(id, name, -1),
                  arrow(id, name, 1),
                );
              }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'reset',
                disabled: locked || same(order, DEFAULT_ORDER),
                onClick: () => change(DEFAULT_ORDER),
              },
              'Use the default order',
            ),
          ),
        );
      };
    }
    const SETTINGS_STYLES = `
.dsh-web-browser-browsing{display:grid;gap:8px;margin-bottom:20px}
.dsh-web-browser-option{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary)}
.dsh-web-browser-browsing h4,.dsh-web-browser-engines h4{margin:0;font-size:13px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-primary)}
.dsh-web-browser-engines p{margin:2px 0 10px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dsh-web-browser-engines ol{margin:0;padding:0;list-style:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md)}
.dsh-web-browser-engines li{display:flex;align-items:center;gap:4px;min-height:44px;padding:4px 8px 4px 12px;box-sizing:border-box}
.dsh-web-browser-engines li+li{border-top:.5px solid var(--dsw-alias-border-l2)}
.dsh-web-browser-engines .position{flex:0 0 20px;font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsh-web-browser-engines .name{flex:1;min-width:0;font-size:13px;line-height:1.4;color:var(--dsw-alias-label-primary)}
.dsh-web-browser-engines small{display:block;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-web-browser-engines button{appearance:none;border:0;background:transparent;font:inherit;cursor:pointer;color:var(--dsw-alias-label-secondary);border-radius:var(--dsw-radius-sm)}
.dsh-web-browser-engines li button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0}
.dsh-web-browser-engines button:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-web-browser-engines button:disabled{opacity:.35;cursor:default}
.dsh-web-browser-engines button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.dsh-web-browser-engines .reset{margin:8px 0 0 -6px;padding:4px 6px;font-size:12px}
`;
    // On the plugin's page under Plugins, on DSH builds that serve settings.
    function registerSettings(ctx) {
      ctx.inject?.(['configForms', 'slots'], (inner) => {
        if (typeof icons.SettingsForm !== 'function') return;
        inner.effect(() => {
          const style = document.createElement('style');
          style.textContent = SETTINGS_STYLES;
          document.body.append(style);
          return () => style.remove();
        });
        const Settings = createSettings(inner.configForms.get(ENTRY));
        inner.effect(() =>
          inner.configForms.whileServed([ENTRY], () =>
            inner.slots.inject('plugins.bundle.config', () =>
              inner.slots.register(
                { name: 'plugins.bundle.config', key: PROVIDER },
                Settings,
              ),
            ),
          ),
        );
      });
    }

    // ---- Page registry and agent API ---------------------------------------
    function createPages({ sidebar, bridge, requestLayout }) {
      const owned = new Map(),
        panels = new Map(),
        listeners = new Set(),
        // DSH's own tabs that an agent opened, not the user.
        nativeOpened = new Set();
      // A plugin page opened, closed, or moved in or out of the sidebar.
      const changed = () => listeners.forEach((listener) => listener());
      let disposed = false,
        backgroundSequence = 0;
      // web_search and web_fetch run in hidden pages owned by no chat.
      const engine = (session) => session.startsWith(ENGINE);
      const check = (session) => {
        if (typeof session !== 'string' || !session)
          throw new Error('A calling chat ID is required');
      };
      // DSH has a sidebar for a chat only once its window has opened that chat
      // since it started. One used only from another device (a phone's browser)
      // has none: its pages work in the background but cannot be shown.
      const showable = (session) => !!sidebar.actionsFor(session);
      const NOT_SHOWN = {
        background: true,
        visible: false,
        message:
          'The page is running in the background but the user cannot see it: this chat has not been opened in the DSH app window. Continue in the background. If the user needs to see the page, give them its link, or ask them to open this chat in the DSH app and then use focus.',
      };
      const nativeTab = (session, id) =>
        engine(session)
          ? undefined
          : sidebar
              .tabsIn(session)
              .find((t) => t.id === id && t.kind === 'browser');
      const chatOnly = (session) => {
        if (engine(session))
          throw new Error('Search and fetch pages cannot be shown');
      };
      const nativeView = (session, id) =>
        [
          ...document.querySelectorAll(
            'webview[data-sidebar-browser-frame="webview"]',
          ),
        ].find(
          (v) =>
            v.closest('[data-sidebar-right-session]')?.dataset
              .sidebarRightSession === session &&
            v.closest('[data-sidebar-right-tab]')?.dataset.sidebarRightTab ===
              id,
        );
      const nativePage = (session, id) => {
        if (!nativeTab(session, id)) return;
        const view = nativeView(session, id);
        if (!view) {
          const { warnings } = diagnostics(sidebar, nativeView);
          throw new Error(
            warnings[0] ??
              'Native browser tab has no running page. Open or restore it in DSH first; do not retry in a loop.',
          );
        }
        return {
          native: true,
          session,
          tabId: id,
          sidebarTabId: id,
          view,
          lease: view.getAttribute('name'),
        };
      };
      const get = (session, id) => {
        check(session);
        const page = owned.get(keyFor(session, id)) ?? nativePage(session, id);
        if (!page || page.session !== session)
          throw new Error('Unknown tab or tab belongs to another chat');
        if (
          page.sidebarTabId &&
          !sidebar.tabsIn(session).some((t) => t.id === page.sidebarTabId)
        )
          throw new Error('Sidebar tab has been closed');
        return page;
      };
      const release = async (key) => {
        const page = owned.get(key);
        if (!page) return;
        owned.delete(key);
        page.unsubscribe?.();
        page.container.remove();
        changed();
        await bridge.release(page.lease);
      };
      const validURL = (value) => {
        const u = new URL(value);
        if (
          !['http:', 'https:'].includes(u.protocol) ||
          u.username ||
          u.password
        )
          throw new Error('HTTP(S) URL required');
        return u.href;
      };
      // A name and address to show for a page. A webview throws until it is
      // ready, and starts on about:blank with the lease in its address.
      const describe = (view, fallback) => {
        let url, title;
        try {
          url = view?.getURL();
          title = view?.getTitle();
        } catch {}
        if (!/^https?:/.test(url)) ({ url, title } = fallback);
        try {
          title ||= new URL(url).hostname;
        } catch {}
        return { view, url, title: title || 'Browser' };
      };
      // DSH's own tabs have no webview after a restart until the user restores
      // them. DSH keeps their name and address here; without it the row is
      // just called "Browser".
      const savedPage = (session, id) => {
        try {
          const saved = localStorage.getItem(
            `dsh.sidebar-browser.v1.${session}`,
          );
          const { entries, index } = JSON.parse(saved).byTab[id];
          const { url, title } = entries[index];
          return { url, title };
        } catch {
          return {};
        }
      };
      // What people type in an address bar: "example.com/docs" has no scheme.
      const typedURL = (value) => {
        const text = String(value).trim();
        if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return validURL(text);
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(text);
        return validURL(`${local ? 'http' : 'https'}://${text}`);
      };
      const openPresentation = (session, url) => {
        const before = new Set(sidebar.tabsIn(session).map((t) => t.id));
        sidebar.openTabIn(session, KIND, { params: { url } });
        return sidebar
          .tabsIn(session)
          .find((t) => t.kind === KIND && !before.has(t.id));
      };
      const parked = {
        left: '0px',
        top: '0px',
        width: '1100px',
        height: '760px',
        pointerEvents: 'none',
        opacity: '0',
      };
      async function openNative(session, url) {
        const before = new Set(sidebar.tabsIn(session).map((t) => t.id));
        sidebar.openTabIn(session, 'browser', { params: { url } });
        const tab = sidebar
          .tabsIn(session)
          .find((t) => t.kind === 'browser' && !before.has(t.id));
        if (!tab) throw new Error('DSH did not create a native browser tab');
        nativeOpened.add(keyFor(session, tab.id));
        for (let i = 0; i < 80; i++) {
          const view = nativeView(session, tab.id);
          if (view) {
            try {
              view.getURL();
              return { tabId: tab.id, background: false, native: true };
            } catch {}
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        return {
          tabId: tab.id,
          background: false,
          native: true,
          loading: true,
        };
      }
      // The webview never changes DOM parents: Electron can destroy a guest on
      // reparenting. Transparent parked pages keep a composited viewport.
      async function openOwned(session, url, background, deferLoad) {
        const tab = background
          ? { id: `background-${++backgroundSequence}` }
          : openPresentation(session, url);
        if (!tab)
          throw new Error(
            'DSH did not create a sidebar tab for the calling chat',
          );
        const key = keyFor(session, tab.id);
        let reservation, container;
        try {
          // One private storage partition per chat, separate from DSH's
          // own browser tabs and from every other chat.
          // Search and fetch pages share one partition of their own.
          reservation = await bridge.acquire(
            `dsh-web-browser:${engine(session) ? ENGINE : session}`,
          );
          if (disposed) throw new Error('Plugin was unloaded');
          container = document.createElement('div');
          Object.assign(container.style, {
            position: 'fixed',
            zIndex: '20',
            ...parked,
          });
          container.dataset.webBrowserSession = session;
          container.dataset.webBrowserTab = tab.id;
          const view = document.createElement('webview');
          view.dataset.sidebarBrowserFrame = 'webview';
          view.setAttribute('tabindex', '-1');
          view.setAttribute('name', reservation.lease);
          view.setAttribute('partition', reservation.partition);
          view.setAttribute('allowpopups', '');
          view.setAttribute('src', `about:blank#${reservation.lease}`);
          Object.assign(view.style, {
            width: '100%',
            height: '100%',
            display: 'flex',
          });
          const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              view.removeEventListener('dom-ready', loaded);
              reject(new Error('Webview initialization timed out'));
            }, 8000);
            const loaded = () => {
              clearTimeout(timer);
              resolve();
            };
            view.addEventListener('dom-ready', loaded, { once: true });
          });
          const page = {
            session,
            tabId: tab.id,
            sidebarTabId: background ? null : tab.id,
            lease: reservation.lease,
            container,
            view,
            requestedURL: url,
            opened: [],
          };
          owned.set(key, page);
          container.append(view);
          document.body.append(container);
          changed();
          await ready;
          // Search and fetch pages are read and reused: a popup from one
          // would be a hidden tab that nothing ever closes.
          if (!engine(session))
            page.unsubscribe = bridge.onOpenRequested?.(
              reservation.lease,
              (request) => {
                // Kept for the action that caused it, which reports the tab.
                // Nothing waits to attach to a popup: no deferLoad.
                page.opened.push(
                  api
                    .open(session, request.url ?? request, !page.sidebarTabId)
                    .then(
                      (tab) => tab.tabId,
                      (error) => (console.error(error), null),
                    ),
                );
                if (page.opened.length > 10) page.opened.shift();
              },
            );
          requestLayout(true);
          // The host attaches logging before the first load, then calls load.
          if (deferLoad) {
            page.pendingURL = url;
            return { tabId: tab.id, background, pendingLoad: true };
          }
          startLoad(page, url);
          return { tabId: tab.id, background };
        } catch (error) {
          if (owned.has(key)) await release(key);
          else {
            container?.remove();
            if (reservation) await bridge.release(reservation.lease);
          }
          if (!background) sidebar.closeIn(session, tab.id);
          throw error;
        }
      }
      const startLoad = (page, url) => {
        delete page.pendingURL;
        page.started = true;
        void page.view.loadURL(url).catch((error) => {
          page.loadError = error.message;
        });
      };
      const visibleNative = (session, id) =>
        sidebar.mounted.getSnapshot() === session &&
        sidebar.active()?.id === id &&
        sidebar.isExpanded();
      const api = {
        // Native sidebar tabs and popups can be used without a tool call.
        // Only share lease identifiers with the filter, never page content.
        filterTabs() {
          const native = [
            ...document.querySelectorAll(
              'webview[data-sidebar-browser-frame="webview"]',
            ),
          ].filter(
            (view) =>
              view.closest('[data-sidebar-right-session]') &&
              view.closest('[data-sidebar-right-tab]'),
          );
          return [
            ...Array.from(native, (view) => view.getAttribute('name')),
            ...[...owned.values()].filter((p) => p.started).map((p) => p.lease),
          ].filter(Boolean);
        },
        status() {
          return {
            build: BUILD,
            languages: window.navigator?.languages,
            visibleSession: sidebar.mounted.getSnapshot() ?? null,
            tabs: owned.size,
            diagnostics: diagnostics(sidebar, nativeView),
          };
        },
        async open(session, value, background = true, options = {}) {
          check(session);
          const url = validURL(value);
          if (!background) chatOnly(session);
          if (!background && !showable(session))
            return {
              ...(await openOwned(session, url, true, options.deferLoad)),
              ...NOT_SHOWN,
            };
          if (!background && sidebar.mounted.getSnapshot() === session)
            return openNative(session, url);
          return openOwned(session, url, background, options.deferLoad);
        },
        list(session) {
          check(session);
          // Search and fetch pages have no sidebar tabs: only their own
          // pages are listed, which is how a failed first load is noticed.
          const native = engine(session)
            ? []
            : sidebar.tabsIn(session).filter((t) => t.kind === 'browser');
          return [
            ...[...owned.values()]
              .filter((p) => p.session === session)
              .map((p) => ({
                tabId: p.tabId,
                background: !p.sidebarTabId,
                native: false,
                url: p.view.getURL(),
                title: p.view.getTitle(),
                ...(p.loadError ? { loadError: p.loadError } : {}),
              })),
            ...native.map((t) => {
              const view = nativeView(session, t.id);
              let url, title;
              try {
                url = view?.getURL();
                title = view?.getTitle();
              } catch {}
              return {
                tabId: t.id,
                native: true,
                controllable: !!view,
                url: url ?? null,
                title: title ?? t.title,
                background: !visibleNative(session, t.id),
              };
            }),
          ];
        },
        focus(session, id) {
          check(session);
          chatOnly(session);
          const actions = sidebar.actionsFor(session);
          if (nativeTab(session, id)) {
            actions.focusTab(session, id);
            actions.setExpanded(session, true);
            return {
              tabId: id,
              native: true,
              visible: sidebar.mounted.getSnapshot() === session,
            };
          }
          const page = get(session, id);
          if (!actions) return { tabId: id, ...NOT_SHOWN };
          if (!page.sidebarTabId) {
            const tab = openPresentation(session, page.view.getURL());
            if (!tab)
              throw new Error('DSH did not create a sidebar presentation');
            page.sidebarTabId = tab.id;
          }
          actions.focusTab(session, page.sidebarTabId);
          // Focusing a tab does not open a sidebar the user has collapsed.
          actions.setExpanded(session, true);
          requestLayout(true);
          changed();
          return {
            tabId: id,
            visible: sidebar.mounted.getSnapshot() === session,
          };
        },
        navigate(session, id, mode) {
          const view = get(session, id).view;
          if (mode === 'reload') {
            view.reload();
            return { reloading: true };
          }
          if (mode === 'back' || mode === 'forward') {
            const available =
              mode === 'back' ? view.canGoBack() : view.canGoForward();
            if (available) {
              if (mode === 'back') view.goBack();
              else view.goForward();
            }
            return { navigated: available };
          }
          throw new Error('Unsupported navigation mode');
        },
        hide(session, id) {
          check(session);
          chatOnly(session);
          if (nativeTab(session, id)) {
            sidebar.actionsFor(session).setExpanded(session, false);
            return {
              tabId: id,
              native: true,
              background: true,
              message:
                'The chat sidebar is collapsed; its native tabs remain open.',
            };
          }
          const page = get(session, id),
            tab = page.sidebarTabId;
          page.sidebarTabId = null;
          panels.delete(keyFor(session, id));
          if (tab) sidebar.closeIn(session, tab);
          requestLayout(true);
          changed();
          return { tabId: id, background: true };
        },
        async close(session, id) {
          check(session);
          if (nativeTab(session, id)) {
            sidebar.closeIn(session, id);
            return { closed: id, native: true };
          }
          const page = get(session, id);
          await release(keyFor(session, id));
          if (page.sidebarTabId) sidebar.closeIn(session, page.sidebarTabId);
          return { closed: id };
        },
        lease(session, id) {
          return get(session, id).lease;
        },
        // Tabs this page opened (window.open, links to a new tab) since the
        // last call, once they exist. DSH handles its native tabs' popups.
        async opened(session, id) {
          check(session);
          const pending = owned.get(keyFor(session, id))?.opened.splice(0);
          return (await Promise.all(pending ?? [])).filter(Boolean);
        },
        load(session, id) {
          const page = get(session, id);
          if (page.pendingURL) startLoad(page, page.pendingURL);
          return { tabId: id };
        },
        // Chromium produces no frames for opacity:0 layers, so captures of a
        // parked page stall: raise it imperceptibly for the capture only.
        // Hidden native tabs belong to DSH and cannot be raised.
        captureSurface(session, id, active) {
          check(session);
          if (nativeTab(session, id))
            return { native: true, visible: visibleNative(session, id) };
          const page = get(session, id);
          if (page.container.style.pointerEvents !== 'none')
            return { native: false, visible: true, raised: false };
          page.container.style.opacity = active ? '0.01' : '0';
          return { native: false, visible: false, raised: true };
        },
      };
      return {
        api,
        owned,
        panels,
        release,
        validURL,
        typedURL,
        parked,
        pageFor: (session, tabId) =>
          [...owned.values()].find(
            (p) => p.session === session && p.sidebarTabId === tabId,
          ),
        // What the tab list shows for a chat: its plugin pages, then the
        // browser tabs DSH owns. Never throws: DSH draws from it.
        tabsOf: (session) => [
          ...[...owned.values()]
            .filter((p) => p.session === session)
            .map((p) => ({
              tabId: p.tabId,
              background: !p.sidebarTabId,
              ...describe(p.view, { url: p.requestedURL }),
            })),
          // Unlike tabsIn, openTabs also knows a chat's saved tabs before DSH
          // has loaded its sidebar, and reports every change.
          ...sidebar.openTabs
            .getSnapshot()
            .filter((t) => t.sessionId === session && t.kind === 'browser')
            .map((t) => ({
              tabId: t.tabId,
              background: false,
              ...describe(
                nativeView(session, t.tabId),
                savedPage(session, t.tabId),
              ),
            })),
        ],
        isBackground: (session, id) =>
          owned.get(keyFor(session, id))?.sidebarTabId === null,
        // The chats that have browser tabs of any kind.
        chats: () =>
          [
            ...new Set([
              ...[...owned.values()].map((p) => p.session),
              ...sidebar.openTabs
                .getSnapshot()
                .filter((t) => t.kind === 'browser')
                .map((t) => t.sessionId),
            ]),
          ].filter((session) => !engine(session)),
        // Closes what agents opened in a chat, or every browser tab it has.
        closeChat(session, everything) {
          for (const [key, page] of owned) {
            if (page.session !== session) continue;
            void release(key).catch(console.error);
            if (page.sidebarTabId) sidebar.closeIn(session, page.sidebarTabId);
          }
          for (const { id, kind } of [...sidebar.tabsIn(session)])
            if (
              kind === 'browser' &&
              (everything || nativeOpened.has(keyFor(session, id)))
            )
              sidebar.closeIn(session, id);
        },
        changed,
        onChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        dispose: async () => {
          disposed = true;
          await Promise.all([...owned.keys()].map(release));
          panels.clear();
          listeners.clear();
        },
      };
    }

    // ---- Layout ------------------------------------------------------------
    // Positions each revealed page's fixed container over its tab panel.
    function createLayout(sidebar, pages) {
      let frame = null,
        animateUntil = 0,
        stopped = false;
      const layout = () => {
        for (const [key, page] of pages.owned) {
          const id = page.sidebarTabId;
          if (id && !sidebar.tabsIn(page.session).some((t) => t.id === id)) {
            void pages.release(key).catch(console.error);
            continue;
          }
          const rect = pages.panels.get(key)?.getBoundingClientRect();
          const visible =
            sidebar.mounted.getSnapshot() === page.session &&
            sidebar.active()?.id === id &&
            sidebar.isExpanded() &&
            rect &&
            rect.width > 0 &&
            rect.height > 0;
          const signature = visible
            ? `${rect.left},${rect.top},${rect.width},${rect.height}`
            : 'hidden';
          if (page.layoutSignature === signature) continue;
          page.layoutSignature = signature;
          page.container.setAttribute('aria-hidden', String(!visible));
          Object.assign(
            page.container.style,
            visible
              ? {
                  left: `${rect.left}px`,
                  top: `${rect.top}px`,
                  width: `${rect.width}px`,
                  height: `${rect.height}px`,
                  pointerEvents: 'auto',
                  opacity: '1',
                }
              : pages.parked,
          );
        }
      };
      const request = (now = false) => {
        if (now === true) return layout();
        if (stopped || !pages.owned.size || frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          layout();
          if (Date.now() < animateUntil && pages.panels.size) request();
        });
      };
      return {
        request,
        animate() {
          if (!pages.panels.size) return;
          animateUntil = Date.now() + 500;
          request();
        },
        stop() {
          stopped = true;
          if (frame !== null) cancelAnimationFrame(frame);
        },
      };
    }

    // ---- Tab title, toolbar and body ----------------------------------------
    function createTabComponents(pages, requestLayout) {
      const watchPage = (page, update) => {
        if (!page) return () => {};
        const events = [
          'page-title-updated',
          'did-navigate',
          'did-navigate-in-page',
          'did-start-loading',
          'did-stop-loading',
          'dom-ready',
        ];
        for (const event of events) page.view.addEventListener(event, update);
        return () => {
          for (const event of events)
            page.view.removeEventListener(event, update);
        };
      };
      function Title(props) {
        const { tab } = props.useTabInfo();
        const [title, setTitle] = React.useState('Browser');
        React.useEffect(() => {
          const update = () => {
            const page = pages.pageFor(props.ownerSession, tab.id);
            let value = 'Browser';
            if (page) {
              try {
                value =
                  page.view.getTitle() ||
                  new URL(page.view.getURL()).hostname ||
                  'Browser';
              } catch {}
            }
            setTitle(value);
          };
          update();
          return watchPage(pages.pageFor(props.ownerSession, tab.id), update);
        }, [props.ownerSession, tab.id]);
        return h('span', { title }, title);
      }
      function Body(props) {
        const { tab } = props.useTabInfo();
        const match = pages.pageFor(props.ownerSession, tab.id);
        const key = keyFor(props.ownerSession, match?.tabId ?? tab.id);
        const panel = React.useRef(null),
          [url, setUrl] = React.useState(''),
          [navigation, setNavigation] = React.useState({
            back: false,
            forward: false,
          });
        React.useLayoutEffect(() => {
          pages.panels.set(key, panel.current);
          const observer = new ResizeObserver(() => requestLayout());
          observer.observe(panel.current);
          requestLayout();
          return () => {
            observer.disconnect();
            pages.panels.delete(key);
            requestLayout();
          };
        }, [key]);
        React.useEffect(() => {
          const update = () => {
            const p = pages.owned.get(key);
            if (!p) return;
            if (document.activeElement?.dataset.webBrowserAddress !== tab.id)
              setUrl(p.view.getURL());
            setNavigation({
              back: p.view.canGoBack(),
              forward: p.view.canGoForward(),
            });
          };
          update();
          return watchPage(pages.owned.get(key), update);
        }, [key]);
        const page = () => pages.owned.get(key);
        const button = (label, icon, fn, disabled = false, type = 'button') =>
          h(
            'button',
            {
              className: 'dsh-agent-browser-tool',
              onClick: fn,
              type,
              disabled,
              'aria-label': label,
              title: label,
            },
            h(icons[icon]),
          );
        return h(
          'div',
          { className: 'dsh-agent-browser-root' },
          h(
            'form',
            {
              className: 'dsh-agent-browser-toolbar',
              onSubmit: (e) => {
                e.preventDefault();
                const p = page();
                if (!p) return;
                let address;
                try {
                  address = pages.typedURL(url);
                } catch {
                  return; // Not an address: the text stays for the user to fix.
                }
                void p.view.loadURL(address).catch(console.error);
              },
            },
            button(
              'Back',
              'IconChevronLeftOutlineRegular',
              () => page()?.view.goBack(),
              !navigation.back,
            ),
            button(
              'Forward',
              'IconChevronRightOutlineRegular',
              () => page()?.view.goForward(),
              !navigation.forward,
            ),
            button(
              'Reload',
              'IconRefreshOutlineRegular',
              () => page()?.view.reload(),
              !page(),
            ),
            h(
              'div',
              { className: 'dsh-agent-browser-address-box' },
              h('input', {
                className: 'dsh-agent-browser-address',
                'aria-label': 'Browser address',
                'data-web-browser-address': tab.id,
                spellCheck: false,
                value: url,
                onChange: (e) => setUrl(e.target.value),
              }),
              button(
                'Go',
                'IconLinkOutlineRegular',
                undefined,
                false,
                'submit',
              ),
            ),
            button(
              'Open in external browser',
              'IconRightUpOutlineRegular',
              () => {
                const p = page();
                if (p)
                  window.open(
                    pages.validURL(p.view.getURL()),
                    '_blank',
                    'noopener,noreferrer',
                  );
              },
              !page(),
            ),
          ),
          h(
            'div',
            { ref: panel, style: { flex: 1, minHeight: 0 } },
            pages.owned.has(key)
              ? null
              : 'This browser page is no longer running. Ask the agent to open a new tab.',
          ),
        );
      }
      return { Title, Body };
    }
    const STYLES = `
.dsh-agent-browser-root{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base)}
.dsh-agent-browser-toolbar{display:flex;flex:0 0 auto;gap:4px;align-items:center;box-sizing:border-box;height:38px;padding:5px 6px;border-bottom:.5px solid var(--dsw-alias-border-l3)}
.dsh-agent-browser-tool{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;color:var(--dsw-alias-label-secondary);background:transparent;border:0;border-radius:var(--dsw-radius-sm);cursor:pointer}
.dsh-agent-browser-tool svg{width:16px;height:16px}
.dsh-agent-browser-tool:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-agent-browser-tool:disabled{color:var(--dsw-alias-label-quaternary);cursor:default}
.dsh-agent-browser-address-box{position:relative;flex:1 1 auto;min-width:0}
.dsh-agent-browser-address{width:100%;height:28px;box-sizing:border-box;padding:0 34px 0 9px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm)}
.dsh-agent-browser-address-box button{position:absolute;top:0;right:0;visibility:hidden}
.dsh-agent-browser-address-box:focus-within button{visibility:visible}
.dsh-agent-browser-address:focus{outline:1px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
[data-activity-row]:has([data-web-browser-background]) :is([data-activity-text],[data-activity-status-slot]){color:var(--dsw-alias-label-tertiary)}
[data-activity-row]:has([data-web-browser-background]) [data-activity-status-slot] img{opacity:.5}
@media (hover:hover){[data-activity-row]:not(:hover):not(:has(:focus-visible))>[data-activity-actions]:has(.dsh-agent-browser-close){position:absolute;right:6px;opacity:0;pointer-events:none}}
`;

    // ---- Tab list ------------------------------------------------------------
    // A "Browser tabs" section in DSH's Session panel, the one with
    // "Environment": background pages have no other place on screen. DSH draws
    // the rows; builds without the service do not get the section.
    const PAGE_EVENTS = [
      'page-title-updated',
      'did-navigate',
      'did-navigate-in-page',
      'dom-ready',
    ];
    // Runs in the page: its icon as a small PNG, or null. The page loads the
    // icon itself, and only from its own site: DSH's window must not request an
    // address a page chose, and a canvas gives back nothing from other sites.
    // Sites that keep their icon elsewhere mostly have a /favicon.ico as well.
    const readIcon = async (fragment) => {
      const links = [...document.querySelectorAll('link[rel~="icon" i]')];
      const urls = [...links.map((l) => l.href), '/favicon.ico']
        .map((href) => new URL(href, location.href))
        .filter((u) => u.protocol === 'data:' || u.origin === location.origin);
      for (const url of urls.slice(-4))
        try {
          url.hash = fragment;
          const image = new Image();
          image.src = url.href;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 32;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0, 32, 32);
          const { data } = context.getImageData(0, 0, 32, 32);
          let ink = 0,
            light = 0;
          for (let i = 0; i < data.length; i += 4) {
            ink += data[i + 3];
            light +=
              data[i + 3] *
              (0.3 * data[i] + 0.6 * data[i + 1] + 0.1 * data[i + 2]);
          }
          if (!ink) continue;
          // A dark icon would vanish on DSH's dark theme: give it a plate.
          if (light < ink * 70) {
            context.globalCompositeOperation = 'destination-over';
            context.fillStyle = '#fff';
            context.roundRect(0, 0, 32, 32, 6);
            context.fill();
          }
          return canvas.toDataURL('image/png');
        } catch {}
      return null;
    };
    // The icon of each webview's current site, once it has arrived.
    function createIcons(changed) {
      const icons = new WeakMap();
      return (view, url) => {
        let origin;
        try {
          origin = new URL(url).origin;
        } catch {}
        if (!view || !origin) return;
        const known = icons.get(view);
        if (known?.origin === origin) return known.data;
        const entry = { origin };
        icons.set(view, entry);
        // Electron runs it when the page has loaded. A page could answer with
        // anything, so only a picture is accepted.
        Promise.resolve()
          .then(() =>
            view.executeJavaScript(
              `(${readIcon})(${JSON.stringify(ICON_FRAGMENT)})`,
            ),
          )
          .then(
            (data) => {
              if (
                icons.get(view) !== entry ||
                typeof data !== 'string' ||
                data.length > 20_000 ||
                !/^data:image\/png;base64,[\w+/]+=*$/.test(data)
              )
                return;
              entry.data = data;
              changed();
            },
            // Navigated away or not ready: the next change tries again.
            () => icons.get(view) === entry && icons.delete(view),
          );
      };
    }
    function observeTabs(sidebar, pages, iconOf, session) {
      const actions = new Map();
      let items = null;
      // DSH compares callbacks by identity: one per tab avoids repaints.
      const show = (id) => {
        if (!actions.has(id))
          actions.set(id, {
            kind: 'goto',
            onClick: () => {
              try {
                pages.api.focus(session, id);
              } catch (error) {
                console.error(error); // Closed a moment ago.
              }
            },
          });
        return actions.get(id);
      };
      const read = () => {
        const tabs = pages.tabsOf(session);
        for (const id of actions.keys())
          if (!tabs.some((t) => t.tabId === id)) actions.delete(id);
        return tabs.map(({ tabId, title, url, background, view }) => {
          const icon = iconOf(view, url);
          return {
            id: tabId,
            // Not "running", which DSH animates, nor "inactive": DSH hides all
            // such rows once the panel is long, but keeps four of these.
            status: 'waiting',
            text: title,
            time: null,
            ...(icon && { icon }),
            action: show(tabId),
            details: {
              statusText: background ? 'Background' : 'In sidebar',
              ...(url && { description: [url] }),
            },
          };
        });
      };
      return {
        getSnapshot: () => (items ??= read()),
        subscribe(listener) {
          const update = () => {
            items = null;
            listener();
          };
          items = null;
          const stops = [
            pages.onChange(update),
            sidebar.openTabs.subscribe(update),
          ];
          // Webview events do not bubble, but the document still captures
          // them: this covers DSH's own tabs, which come and go.
          for (const event of PAGE_EVENTS)
            document.addEventListener(event, update, true);
          return () => {
            stops.forEach((stop) => stop());
            for (const event of PAGE_EVENTS)
              document.removeEventListener(event, update, true);
          };
        },
      };
    }
    function registerTabList(ctx, sidebar, pages) {
      if (
        typeof sidebar.openTabs?.getSnapshot !== 'function' ||
        typeof sidebar.openTabs.subscribe !== 'function'
      )
        return;
      const iconOf = createIcons(pages.changed);
      const Globe = () => h(icons.IconGlobeOutlineRegular, { size: 16 });
      const Close = ({ ownerSession, itemId }) => {
        // Also marks the row of a background tab, which STYLES draws fainter.
        const background = React.useSyncExternalStore(pages.onChange, () =>
          pages.isBackground(ownerSession, itemId),
        );
        const tab = pages.tabsOf(ownerSession).find((t) => t.tabId === itemId);
        if (!tab) return null;
        return h(
          'button',
          {
            type: 'button',
            // Hidden until its row is hovered, as DSH's own stop button is.
            className: 'dsh-agent-browser-close',
            title: 'Close tab',
            'data-web-browser-background': background || undefined,
            'aria-label': `Close ${tab.title}`,
            onClick: () =>
              void pages.api.close(ownerSession, itemId).catch(console.error),
          },
          h(icons.IconCloseOutlineRegular, { size: 14 }),
        );
      };
      ctx.inject?.(['sessionPanelActivities', 'slots'], (inner) => {
        inner.effect(() =>
          inner.sessionPanelActivities.register({
            id: PROVIDER,
            order: 500, // After DSH's own sections, which end at 400.
            title: () => 'Browser tabs',
            showOnIsland: false,
            observe: (session) => observeTabs(sidebar, pages, iconOf, session),
          }),
        );
        for (const [part, component] of [
          ['status', Globe],
          ['actions', Close],
        ]) {
          const name = `conversation.session.panel.activity.item.${part}`;
          inner.effect(() =>
            inner.slots.inject(name, () =>
              inner.slots.register(
                {
                  name,
                  key: PROVIDER,
                  inject: (sessionId) => ({ ownerSession: sessionId }),
                },
                component,
              ),
            ),
          );
        }
      });
    }

    // ---- Archived and deleted chats ----------------------------------------
    // DSH cannot open such a chat, so nobody could reach its pages any more,
    // and DSH keeps even its own tabs running. An archived chat can come back,
    // so it keeps the tabs the user opened. DSH itself has no deleting; other
    // plugins add it.
    function closeWithChat(ctx, sidebar, pages) {
      if (typeof sidebar.openTabs?.getSnapshot !== 'function') return;
      ctx.inject?.(['remote', 'remote.session', 'workspaces'], (inner) => {
        const { remote, workspaces } = inner;
        const archivedIds = () =>
          workspaces.list.getSnapshot().archivedSessionIds;
        const removed = new Set();
        let timer,
          known = archivedIds();
        const sweep = async () => {
          const chats = pages.chats();
          if (!chats.length) return;
          const result = await remote.session.list({});
          if (!result.ok) return;
          const rows = new Map(
            result.value.items.map((row) => [row.sessionId, row]),
          );
          const archived = new Set(archivedIds());
          // Subagents and side chats go with the chat they belong to.
          const isArchived = (id) => {
            const { origin, parentSessionId } = rows.get(id) ?? {};
            return (
              archived.has(id) ||
              (['subagent', 'side'].includes(origin) &&
                isArchived(parentSessionId))
            );
          };
          for (const chat of chats) {
            // DSH also reports a chat as removed when it only unloads it.
            const deleted = removed.has(chat) && !rows.has(chat);
            if (deleted || isArchived(chat)) pages.closeChat(chat, deleted);
          }
        };
        // DSH offers to undo archiving for 7 seconds: keep the pages until then.
        const schedule = () => {
          clearTimeout(timer);
          timer = setTimeout(() => void sweep().catch(console.error), 10_000);
        };
        inner.effect(() => () => clearTimeout(timer));
        inner.effect(() =>
          workspaces.list.subscribe(() => {
            if (known === (known = archivedIds())) return;
            schedule();
          }),
        );
        inner.effect(() =>
          remote.$on('api-session/removed', (session) => {
            removed.add(session);
            schedule();
          }),
        );
      });
    }

    // ---- Wiring ------------------------------------------------------------
    return {
      inject: ['sidebarRight', 'sidebarRightTabs', 'slots'],
      apply(ctx) {
        // First: search order matters even where the sidebar has changed.
        registerSettings(ctx);
        const sidebar = ctx.sidebarRight,
          bridge = window.dshDesktop?.browser;
        const missing = missingApis(ctx, sidebar, bridge);
        if (missing.length) {
          ctx.effect(() => {
            const api = {
              status: () => ({
                build: BUILD,
                compatibilityError: missing.join(', '),
              }),
            };
            window.__dshWebBrowser = api;
            return () => {
              if (window.__dshWebBrowser === api) delete window.__dshWebBrowser;
            };
          });
          return;
        }
        ctx.effect(() =>
          ctx.slots.inject('plugins.detail.badge', () =>
            ctx.slots.register(
              { name: 'plugins.detail.badge', id: PROVIDER, order: 100 },
              UpdateBadge,
            ),
          ),
        );
        let layout;
        const pages = createPages({
          sidebar,
          bridge,
          requestLayout: (now) => layout.request(now),
        });
        layout = createLayout(sidebar, pages);
        const { Title, Body } = createTabComponents(pages, layout.request);
        ctx.effect(() => {
          const style = document.createElement('style');
          style.textContent = STYLES;
          document.body.append(style);
          return () => style.remove();
        });
        const slot = (name, component) =>
          ctx.effect(() =>
            ctx.slots.inject(name, () =>
              ctx.slots.register(
                {
                  name,
                  key: PROVIDER,
                  inject: (sessionId) => ({ ownerSession: sessionId }),
                },
                component,
              ),
            ),
          );
        slot('sidebar.right.pane.tab.title', Title);
        ctx.effect(() =>
          ctx.sidebarRightTabs.register({
            id: PROVIDER,
            kind: KIND,
            multiple: true,
            keepMounted: true,
            title: () => 'Browser',
          }),
        );
        slot('sidebar.right.pane.tab', Body);
        registerTabList(ctx, sidebar, pages);
        closeWithChat(ctx, sidebar, pages);
        ctx.effect(() => {
          if (window.__dshWebBrowser)
            throw new Error('Sidebar control already loaded');
          window.__dshWebBrowser = pages.api;
          const disposers = [
            sidebar.mounted.subscribe?.(layout.request),
            sidebar.openTabs?.subscribe?.(layout.request),
          ].filter(Boolean);
          const observer = new MutationObserver(() => layout.request());
          observer.observe(document.body, {
            subtree: true,
            attributes: true,
            attributeFilter: [
              'hidden',
              'data-sidebar-right-open',
              'aria-selected',
            ],
          });
          const onEvent = () => layout.request();
          // Pointer moves only matter while dragging (resizing the sidebar);
          // plain hovering would force a layout read every frame.
          const onPointer = (e) => e.buttons && layout.request();
          for (const event of ['resize', 'scroll'])
            window.addEventListener(event, onEvent, {
              passive: true,
              capture: true,
            });
          window.addEventListener('pointermove', onPointer, {
            passive: true,
            capture: true,
          });
          document.addEventListener('transitionrun', layout.animate, true);
          const filterGuest = ({ target }) => {
            if (
              target.matches?.('webview[data-sidebar-browser-frame="webview"]')
            )
              window.__dshFilterTab?.('');
          };
          document.addEventListener('did-attach', filterGuest, true);
          document.addEventListener('dom-ready', filterGuest, true);
          return async () => {
            layout.stop();
            observer.disconnect();
            disposers.forEach((fn) => fn());
            for (const event of ['resize', 'scroll'])
              window.removeEventListener(event, onEvent, true);
            window.removeEventListener('pointermove', onPointer, true);
            document.removeEventListener('transitionrun', layout.animate, true);
            document.removeEventListener('did-attach', filterGuest, true);
            document.removeEventListener('dom-ready', filterGuest, true);
            if (window.__dshWebBrowser === pages.api)
              delete window.__dshWebBrowser;
            await pages.dispose();
          };
        });
      },
    };
  },
});
