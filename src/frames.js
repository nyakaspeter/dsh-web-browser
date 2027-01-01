import { stopConsent } from './consent.js';
import { setTimeout as delay } from 'node:timers/promises';
import { shouldBlock, updateStyles } from './adblock.js';
import { youtubeScript } from './youtube-ads.js';
import { deadline } from './interactions.js';
import { PageLogs } from './logs.js';
import { isRedirect } from './search.js';
import { applyStealth, nativeIdentity, setUserAgent } from './stealth.js';
// Execution contexts for one guest page connection. Plugin DOM code runs in a
// CDP isolated world: pages cannot observe or monkeypatch it, and stored element
// references live outside the page's own JavaScript. Cross-origin iframes get
// their own worlds; out-of-process ones arrive as flattened child sessions.
export const WORLD = 'dsh-sidebar-browser';
const STALE =
  /Cannot find context|Execution context was destroyed|No frame|Inspected target navigated|uniqueContextId/i;

export class PageContext {
  constructor(cdp, identity, blocker, initialUrl, consent) {
    this.consent = consent;
    this.consentScripts = new Map();
    this.cdp = cdp;
    this.blocker = blocker;
    this.filterScripts = new Map();
    this.frameUrls = new Map();
    // { userAgent, chromeVersion } of the host browser, from the controller's
    // /json/version check; sites block the Electron shape without it.
    this.identity = identity;
    this.initialUrl = initialUrl;
    this.worlds = new Map();
    this.sessions = new Map(); // sessionId -> { targetId, url }
    this.refFrames = new Map(); // "f1" -> frame
    this.mainFrame = null;
    this.ready = null;
    this.disposers = [];
    this.inflight = new Map(); // request id -> url, still loading
    this.logs = new PageLogs(cdp);
  }
  // Set up once and shared by every later action, so it does not run under
  // the first caller's signal: a cancel would leave it half done, or failed,
  // for good. The caller only stops waiting. A failed setup starts over.
  init(signal) {
    this.ready ??= this.setup().catch((error) => {
      this.ready = null;
      this.dispose();
      throw error;
    });
    return abortable(this.ready, signal);
  }
  async setup() {
    const cdp = this.cdp;
    this.disposers.push(
      cdp.on('Runtime.bindingCalled', ({ name }, sessionId) => {
        if (!sessionId && name === '__dshRefreshAds' && this.blocker)
          void updateStyles(this).catch(() => {});
      }),
      cdp.on('Fetch.requestPaused', (event, sessionId) => {
        // follow() temporarily owns main-session interception.
        if (this.following && !sessionId) return;
        const { requestId, frameId, resourceType } = event;
        const document = resourceType === 'Document';
        const top =
          document &&
          !sessionId &&
          (!this.mainFrame || frameId === this.mainFrame);
        const source =
          (!document && this.frameUrls.get(frameId)) ||
          this.frameUrls.get(this.mainFrame) ||
          event.request.headers?.Referer ||
          '';
        let block = false;
        try {
          block = shouldBlock(this.blocker, event, source, top);
        } catch {
          // A filter error must never leave the request paused.
        }
        void cdp
          .call(
            block ? 'Fetch.failRequest' : 'Fetch.continueRequest',
            block
              ? { requestId, errorReason: 'BlockedByClient' }
              : { requestId },
            undefined,
            sessionId,
          )
          .catch(() => {});
      }),
      cdp.on('Page.domContentEventFired', (_, sessionId) => {
        if (!sessionId && this.blocker) void updateStyles(this).catch(() => {});
      }),
      cdp.on('Page.frameNavigated', ({ frame }, sessionId) => {
        this.frameUrls.set(frame.id, frame.url);
        this.forget(sessionId, frame.id);
        if (!frame.parentId && !sessionId) this.mainFrame = frame.id;
      }),
      cdp.on('Page.frameDetached', ({ frameId }, sessionId) => {
        this.frameUrls.delete(frameId);
        this.forget(sessionId, frameId);
      }),
      cdp.on('Target.attachedToTarget', (event) =>
        this.adopt(event.sessionId, event.targetInfo),
      ),
      cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
        this.sessions.delete(sessionId);
        this.filterScripts.delete(sessionId);
        this.consentScripts.delete(sessionId);
        for (const key of this.worlds.keys())
          if (key.startsWith(`${sessionId}|`)) this.worlds.delete(key);
      }),
    );
    // Track requests from first attach so network idle also sees requests
    // that started before a wait began.
    const done = ({ requestId }) => this.inflight.delete(requestId);
    this.disposers.push(
      cdp.on('Network.requestWillBeSent', (event, sessionId) => {
        // Iframe documents finish in other sessions (out-of-process
        // frames), possibly before tracking reaches them, so only the main
        // document and main-frame-session subrequests count.
        if (
          sessionId ||
          event.type === 'EventSource' ||
          (event.type === 'Document' &&
            this.mainFrame &&
            event.frameId !== this.mainFrame)
        )
          return;
        this.inflight.set(event.requestId, event.request?.url);
        // Also cover redirects, sidebar navigation and clicks within the tab.
        if (event.type === 'Document')
          void this.prepareNavigation(event.request?.url);
      }),
      cdp.on('Network.loadingFinished', done),
      cdp.on('Network.loadingFailed', done),
    );
    for (const [sessionId, info] of cdp.children ?? [])
      this.adopt(sessionId, info);
    await cdp.call('Page.enable', {});
    await this.main().catch(() => {});
    this.native = nativeIdentity(
      this.initialUrl ?? this.frameUrls.get(this.mainFrame),
    );
    if (!this.passive) await this.enableTools();
    if (this.consent) await this.applyConsent();
    if (this.blocker) {
      await this.applyAdRules();
      if (this.passive || !this.initialUrl)
        void updateStyles(this).catch(() => {});
    }
    // Older or restricted targets may refuse auto-attach; cross-origin
    // out-of-process frames are then reported as inaccessible.
    await cdp.call('Target.setAutoAttach', autoAttach).catch(() => {});
  }
  // Browsing alone needs no console recording, request log or focus emulation.
  // Enable those only when the agent actually operates the tab.
  async enableTools() {
    const cdp = this.cdp;
    const upgrading = this.passive;
    if (upgrading && this.frameUrls.has(this.mainFrame))
      this.native = nativeIdentity(this.frameUrls.get(this.mainFrame));
    this.passive = false;
    await applyStealth(cdp, this.identity, undefined, undefined, this.native);
    await cdp
      .call('Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch(() => {});
    this.logs.listen();
    await cdp.call('Network.enable', {}).catch(() => {});
    await this.logs.enable();
    if (upgrading)
      for (const id of this.sessions.keys()) {
        await cdp.call('Network.enable', {}, undefined, id).catch(() => {});
        await this.logs.enable(id).catch(() => {});
      }
  }
  async prepareNavigation(url) {
    const native = nativeIdentity(url);
    if (!this.identity || native === this.native) return;
    this.native = native;
    await setUserAgent(this.cdp, this.identity, undefined, undefined, native);
  }
  // Both hooks run on existing documents and future navigations. Consent
  // runs in the isolated world. YouTube needs the page's own player APIs.
  async updateScript(sessionId, scripts, source, stop, worldName) {
    const call = (method, params) =>
      this.cdp.call(method, params, undefined, sessionId).catch(() => {});
    const add = (source) =>
      call('Page.addScriptToEvaluateOnNewDocument', {
        source,
        worldName,
        runImmediately: true,
      });
    const remove = (identifier) =>
      call('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    const id = scripts.get(sessionId);
    if (id) {
      scripts.delete(sessionId);
      await remove(id);
      const cleanup = await add(stop);
      if (cleanup?.identifier) await remove(cleanup.identifier);
    }
    if (source) {
      const result = await add(source);
      if (!result?.identifier) return;
      if (worldName ? source !== this.consent : !this.blocker)
        await remove(result.identifier);
      else scripts.set(sessionId, result.identifier);
    }
  }
  applyConsent(sessionId) {
    return this.updateScript(
      sessionId,
      this.consentScripts,
      this.consent,
      stopConsent,
      WORLD,
    );
  }
  async applyAdRules(sessionId) {
    await this.updateScript(
      sessionId,
      this.filterScripts,
      this.blocker && youtubeScript(true),
      youtubeScript(false),
    );
    if (!sessionId) {
      const name = '__dshRefreshAds';
      await (
        this.blocker
          ? this.cdp.call('Runtime.addBinding', {
              name,
              executionContextName: WORLD,
            })
          : this.cdp.call('Runtime.removeBinding', { name })
      ).catch(() => {});
    }
    return this.intercept(sessionId);
  }
  intercept(sessionId) {
    if (this.following && !sessionId) return;
    return this.cdp
      .call(
        this.blocker ? 'Fetch.enable' : 'Fetch.disable',
        this.blocker
          ? {
              patterns: [
                { urlPattern: 'http://*' },
                { urlPattern: 'https://*' },
              ],
            }
          : {},
        undefined,
        sessionId,
      )
      .catch(() => {});
  }
  async setFilters(blocker, consent) {
    const adsChanged = blocker !== this.blocker;
    const toggleAds = !!blocker !== !!this.blocker;
    const changeConsent = consent !== this.consent;
    if (!adsChanged && !changeConsent) return;
    this.blocker = blocker;
    this.consent = consent;
    const jobs = [];
    for (const id of [undefined, ...this.sessions.keys()]) {
      if (toggleAds) jobs.push(this.applyAdRules(id));
      if (changeConsent) jobs.push(this.applyConsent(id));
    }
    await Promise.all(jobs);
    if (adsChanged) await updateStyles(this).catch(() => {});
  }
  // Out-of-process iframe sessions: track them and enable the domains frame
  // reads and network-idle tracking need.
  adopt(sessionId, info) {
    if (info.type !== 'iframe' || this.sessions.has(sessionId)) return;
    this.sessions.set(sessionId, {
      targetId: info.targetId,
      url: info.url,
    });
    const call = (method, params = {}) =>
      this.cdp.call(method, params, undefined, sessionId);
    if (this.blocker) void this.applyAdRules(sessionId);
    void call('Page.enable')
      .then(async () => {
        if (this.consent) await this.applyConsent(sessionId);
        if (this.passive) return;
        await applyStealth(
          this.cdp,
          this.identity,
          undefined,
          sessionId,
          nativeIdentity(info.url),
        );
        await call('Network.enable');
        await this.logs.enable(sessionId);
      })
      .then(() => call('Target.setAutoAttach', autoAttach))
      .catch(() => {});
  }
  forget(sessionId = '', frameId) {
    this.worlds.delete(`${sessionId}|${frameId}`);
  }
  dispose() {
    void this.setFilters(undefined, undefined);
    this.logs.dispose();
    for (const off of this.disposers.splice(0)) off();
  }
  async main(signal) {
    if (!this.mainFrame) {
      const { frameTree } = await this.cdp.call(
        'Page.getFrameTree',
        {},
        signal,
      );
      this.mainFrame = frameTree.frame.id;
      this.frameUrls.set(this.mainFrame, frameTree.frame.url);
    }
    return { sessionId: undefined, frameId: this.mainFrame, main: true };
  }
  async world(frame, signal) {
    const key = `${frame.sessionId ?? ''}|${frame.frameId}`;
    if (this.worlds.has(key)) return this.worlds.get(key);
    const { executionContextId } = await this.cdp.call(
      'Page.createIsolatedWorld',
      { frameId: frame.frameId, worldName: WORLD },
      signal,
      frame.sessionId,
    );
    this.worlds.set(key, executionContextId);
    return executionContextId;
  }
  // Evaluates in the frame's isolated world, recreating it once after navigation.
  async evaluate(frame, expression, signal, { byValue = true } = {}) {
    frame ??= await this.main(signal);
    for (let attempt = 0; ; attempt++) {
      const contextId = await this.world(frame, signal);
      try {
        const result = await this.cdp.call(
          'Runtime.evaluate',
          {
            expression,
            contextId,
            awaitPromise: true,
            returnByValue: byValue,
          },
          signal,
          frame.sessionId,
        );
        if (result.exceptionDetails) {
          const message =
            result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text;
          throw new Error(message);
        }
        return byValue ? result.result.value : result.result;
      } catch (error) {
        if (attempt || error.dialog || !STALE.test(error.message)) throw error;
        this.forget(frame.sessionId, frame.frameId);
        if (frame.main) this.mainFrame = null;
        if (frame.main) frame = await this.main(signal);
      }
    }
  }
  // Watches the top-level document around an action that may navigate it.
  // settle() gives the action a short grace period to start a navigation and,
  // if one started, waits until it finishes loading.
  watchNavigation() {
    const state = {
      started: false,
      url: null,
      sameDocument: null,
      loaded: false,
      dialog: false,
    };
    const top = (frameId, sessionId) =>
      !sessionId && (!this.mainFrame || frameId === this.mainFrame);
    const start = ({ frameId }, sessionId) => {
      if (top(frameId, sessionId)) {
        state.started = true;
        state.loaded = false;
      }
    };
    const offs = [
      this.cdp.on('Page.frameRequestedNavigation', start),
      this.cdp.on('Page.frameStartedLoading', start),
      this.cdp.on('Page.frameNavigated', ({ frame }, sessionId) => {
        if (sessionId || frame.parentId) return;
        state.started = true;
        state.url = frame.url;
      }),
      this.cdp.on('Page.navigatedWithinDocument', (event, sessionId) => {
        if (top(event.frameId, sessionId)) state.sameDocument = event.url;
      }),
      this.cdp.on('Page.frameStoppedLoading', ({ frameId }, sessionId) => {
        if (state.started && top(frameId, sessionId)) state.loaded = true;
      }),
      this.cdp.on('Page.javascriptDialogOpening', (_, sessionId) => {
        if (!sessionId) state.dialog = true;
      }),
    ];
    return {
      settle: async (timeoutMs = 10000, signal, grace = 250) => {
        const { bound, combined } = deadline(timeoutMs, signal);
        const startBy = Date.now() + grace;
        try {
          while (true) {
            if (state.dialog)
              return {
                dialog: true,
                message: 'A dialog opened; inspect it before continuing.',
              };
            if (state.started && state.loaded) {
              const url = state.url ?? state.sameDocument;
              return { ...(url && { url }), loaded: true };
            }
            if (!state.started && Date.now() >= startBy)
              return state.sameDocument ? { url: state.sameDocument } : null;
            await delay(25, undefined, { signal: combined });
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (bound.aborted)
            return {
              ...(state.url && { url: state.url }),
              loaded: false,
              message:
                'Navigation is still loading; wait or read before acting.',
            };
          throw error;
        }
      },
      dispose: () => offs.splice(0).forEach((off) => off()),
    };
  }
  // Where a search engine's redirect link leads: opened as a click opens it,
  // and stopped before the page it leads to is asked for. null when the engine
  // shows something else instead, or takes too long.
  async follow(url, timeoutMs, signal) {
    const { combined } = deadline(timeoutMs, signal);
    const { frameId: top } = await this.main(signal);
    this.following = true;
    let off;
    const left = new Promise((resolve) => {
      off = this.cdp.on(
        'Fetch.requestPaused',
        ({ requestId, request, frameId, resourceType }, sessionId) => {
          if (sessionId) return;
          const leaves =
            (!resourceType || resourceType === 'Document') &&
            frameId === top &&
            !isRedirect(request.url);
          void this.cdp
            .call(
              leaves ? 'Fetch.failRequest' : 'Fetch.continueRequest',
              { requestId, ...(leaves && { errorReason: 'Aborted' }) },
              undefined,
              sessionId,
            )
            .catch(() => {});
          if (leaves) resolve(request.url + (request.urlFragment ?? ''));
        },
      );
    });
    try {
      // Two Brave links differ only after the #: from one to the next would
      // not load anything.
      await this.cdp.call('Page.navigate', { url: 'about:blank' }, combined);
      await this.cdp.call(
        'Fetch.enable',
        {
          patterns: [
            {
              urlPattern: '*',
              resourceType: 'Document',
              requestStage: 'Request',
            },
          ],
        },
        combined,
      );
      // Not waited for: it only ends once the link has led somewhere.
      void this.cdp.call('Page.navigate', { url }).catch(() => {});
      return await abortable(left, combined);
    } catch (error) {
      signal?.throwIfAborted();
      if (combined.aborted) return null;
      throw error;
    } finally {
      // A link still loading would cancel the tab's next navigation.
      await this.cdp.call('Page.stopLoading').catch(() => {});
      off();
      this.following = false;
      await this.intercept();
    }
  }
  // Idle: the document finished loading (covers requests from before the
  // plugin attached) and no tracked request was in flight for 500 ms.
  async networkIdle(timeoutMs, signal) {
    const { bound, combined } = deadline(timeoutMs, signal);
    try {
      let idleSince = Date.now();
      while (true) {
        const loaded =
          (await this.evaluate(undefined, 'document.readyState', combined)) ===
          'complete';
        if (!loaded || this.inflight.size) idleSince = Date.now();
        else if (Date.now() - idleSince >= 500) return { matched: true };
        await delay(50, undefined, { signal: combined });
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (bound.aborted)
        return {
          matched: false,
          code: 'WAIT_TIMEOUT',
          pendingRequests: this.inflight.size,
          pending: [...this.inflight.values()].slice(0, 5),
          message:
            'The network did not go idle within the deadline (long-polling pages may never idle). Read the page before deciding what to do next.',
        };
      throw error;
    }
  }
  // Frames whose content the main-world walk cannot reach: in-process frames
  // whose origin differs from their parent, and out-of-process frame roots.
  async isolatedFrames(signal) {
    const frames = [];
    const visit = (node, sessionId, parentOrigin, root) => {
      const { frame } = node;
      const origin = frame.securityOrigin ?? '';
      if (!root && (origin !== parentOrigin || origin === 'null'))
        frames.push({ sessionId, frameId: frame.id, url: frame.url });
      for (const child of node.childFrames ?? [])
        visit(child, sessionId, origin, false);
    };
    const tree = await this.cdp.call('Page.getFrameTree', {}, signal);
    visit(tree.frameTree, undefined, '', true);
    for (const sessionId of this.sessions.keys()) {
      try {
        const child = await this.cdp.call(
          'Page.getFrameTree',
          {},
          signal,
          sessionId,
        );
        frames.push({
          sessionId,
          frameId: child.frameTree.frame.id,
          url: child.frameTree.frame.url,
          oopif: true,
        });
        visit(
          child.frameTree,
          sessionId,
          child.frameTree.frame.securityOrigin,
          true,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (error.dialog) throw error;
      }
    }
    // A remote frame can also appear in its parent's tree; its own session wins.
    const unique = new Map();
    for (const frame of frames)
      if (!unique.has(frame.frameId) || frame.oopif)
        unique.set(frame.frameId, frame);
    return [...unique.values()];
  }
  // Top-level viewport offset of a frame's content box.
  async offset(frame, signal, { scroll = false, depth = 0 } = {}) {
    if (frame.main || depth > 8) return { x: 0, y: 0 };
    const owners = [frame.sessionId, undefined, ...this.sessions.keys()].filter(
      (v, i, all) => all.indexOf(v) === i,
    );
    for (const sessionId of owners) {
      if (frame.oopif && sessionId === frame.sessionId) continue;
      try {
        const { backendNodeId } = await this.cdp.call(
          'DOM.getFrameOwner',
          { frameId: frame.frameId },
          signal,
          sessionId,
        );
        if (scroll)
          await this.cdp
            .call(
              'DOM.scrollIntoViewIfNeeded',
              { backendNodeId },
              signal,
              sessionId,
            )
            .catch(() => {});
        const { model } = await this.cdp.call(
          'DOM.getBoxModel',
          { backendNodeId },
          signal,
          sessionId,
        );
        const base = sessionId
          ? await this.offset(
              {
                sessionId,
                frameId: this.sessions.get(sessionId)?.targetId,
                oopif: true,
              },
              signal,
              { scroll, depth: depth + 1 },
            )
          : { x: 0, y: 0 };
        return { x: base.x + model.content[0], y: base.y + model.content[1] };
      } catch (error) {
        signal?.throwIfAborted();
        if (error.dialog) throw error;
      }
    }
    throw new Error('Frame position is unavailable; read the page again.');
  }
  // Frame-qualified references: "f2:r3.5" routes to registered frame 2.
  register(frame) {
    const key = `f${this.refFrames.size + 1}`;
    this.refFrames.set(key, frame);
    return key;
  }
  resetRefs() {
    this.refFrames.clear();
  }
  route(ref) {
    const match = /^(f\d+):(.+)$/.exec(ref ?? '');
    if (!match) return { frame: undefined, ref };
    const frame = this.refFrames.get(match[1]);
    if (!frame)
      throw new Error('Stale element reference; read the page again.');
    return { frame, ref: match[2] };
  }
}
// Stops waiting when the caller cancels; the work itself carries on.
function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
const autoAttach = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
};
