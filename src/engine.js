// Runs DSH's web_search and web_fetch in real browser pages: hidden tabs that
// belong to no chat, kept in a small pool and reused while busy.
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sanitizeName } from './transfer.js';
import { markdownExpression } from './markdown.js';
import { pdfPages, pdfStart, pdfText } from './pdf.js';
import {
  destination,
  extractExpression,
  isRedirect,
  orderedEngines,
  pageKey,
} from './search.js';

// Owner IDs of the pool's pages; keep the prefix in sync with client.js.
export const ENGINE = 'web-engine:';
const POOL = 3,
  IDLE_MS = 60_000,
  LOAD_MS = 15_000,
  SETTLE_MS = 1500,
  RESULTS_MS = 6000,
  // How long a loaded result page with no results gets to render some.
  EMPTY_MS = 2000,
  LINKS = 60,
  // DSH stops a web tool call after 30 seconds, and with it every query of
  // the same call. Both tools answer before that with what they have.
  SEARCH_MS = 24_000,
  FETCH_MS = 25_000,
  // Less than this is not worth starting another search engine for.
  ENGINE_MIN_MS = 2500,
  // Fewer results than this are topped up by the other engines among the
  // user's first few, for at most this long. The rest are for when nothing is
  // found: more engines mean slower searches and more bot checks.
  ENOUGH = 5,
  TOP_ENGINES = 3,
  TOP_UP_MS = 8000,
  // How long one result link gets to show where it leads.
  FOLLOW_MS = 2500,
  // From one link to the next: opened in a burst, they bring up a bot check.
  // Ten links at this pace fit into SEARCH_MS.
  FOLLOW_GAP_MS = 2000,
  // How long a bot check gets to pass by itself.
  CHECK_MS = 8000,
  MARKDOWN_CHARS = 50_000,
  // A feed that comes back with less text than this is scrolled for more,
  // until it has this much, for at most this long and this many times.
  GROW_BELOW = 6000,
  GROW_ENOUGH = 20_000,
  GROW_MS = 7000,
  GROW_ROUNDS = 3,
  // After a scroll: how long the page gets to start loading, and to grow.
  GROW_ASK_MS = 1500,
  GROW_WAIT_MS = 3000,
  // The PDF read last stays in memory this long, so reading on by page does
  // not download it again.
  PDF_KEPT_MS = 5 * 60_000,
  PDF_KEPT_CHARS = 5_000_000,
  // An engine that shows a block page is left alone for a while; one that
  // keeps finding nothing where a later engine finds results, a shorter one.
  BLOCKED_MS = 15 * 60_000,
  MISSED_MS = 5 * 60_000,
  MISSES = 2;

const READY = `(() => ({
  ready: location.protocol !== 'about:' && document.readyState === 'complete',
  url: location.href,
  contentType: document.contentType,
  status: performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0,
}))()`;
// Scrolls to the end of the page, where a feed loads its next entries.
const SCROLL_TO_END = `(() => {
  const height = document.documentElement.scrollHeight;
  scrollTo({ top: height, behavior: 'instant' });
  return { height, screen: innerHeight };
})()`;
const HEIGHT = 'document.documentElement.scrollHeight';
// What tells a bot check from a page: read once the page has loaded.
const LOOK = `(() => ({
  title: document.title,
  chars: document.body?.innerText.length ?? 0,
  scripts: document.scripts.length,
  refresh: !!document.querySelector('meta[http-equiv="refresh" i]'),
}))()`;

export class WebEngine {
  constructor(
    controller,
    {
      pool = POOL,
      idleMs = IDLE_MS,
      searchMs = SEARCH_MS,
      topUpMs = TOP_UP_MS,
      fetchMs = FETCH_MS,
      checkMs = CHECK_MS,
      emptyMs = EMPTY_MS,
      resultsMs = RESULTS_MS,
      growMs = GROW_MS,
      growWaitMs = GROW_WAIT_MS,
      growAskMs = GROW_ASK_MS,
      growStepMs = 150,
      followMs = FOLLOW_MS,
      followGapMs = FOLLOW_GAP_MS,
      // The engine IDs in the user's order, asked for on every search.
      order = () => undefined,
    } = {},
  ) {
    this.controller = controller;
    this.idleMs = idleMs;
    this.searchMs = searchMs;
    this.topUpMs = topUpMs;
    this.fetchMs = fetchMs;
    this.checkMs = checkMs;
    this.emptyMs = emptyMs;
    this.resultsMs = resultsMs;
    this.growMs = growMs;
    this.growWaitMs = growWaitMs;
    this.growAskMs = growAskMs;
    this.growStepMs = growStepMs;
    this.followMs = followMs;
    this.followGapMs = followGapMs;
    this.order = order;
    this.slots = Array.from({ length: pool }, (_, i) => ({
      session: `${ENGINE}${i + 1}`,
      tabId: null,
      busy: false,
      timer: null,
    }));
    this.waiting = [];
    this.disposed = false;
    this.resting = new Map(); // engine id -> time it may be tried first again
    this.misses = new Map(); // engine id -> searches in a row it found nothing
    this.refused = new Map(); // engine id -> time its links may be followed again
    this.nextFollow = new Map(); // engine id -> time its next link may be opened
    this.lastPdf = null; // { address, requested, parsed, statusCode, at }
  }

  async call(slot, args, signal) {
    const result = await this.controller.run(args, slot.session, signal);
    if (result && typeof result === 'object' && result.ok === false)
      throw new Error(result.message ?? result.code ?? 'Browser unavailable');
    return result;
  }

  // A free page, or the next one to come free before `until`.
  async acquire(signal, until = Infinity) {
    signal?.throwIfAborted();
    const free = this.slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      clearTimeout(free.timer);
      return free;
    }
    return new Promise((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.waiting = this.waiting.filter((w) => w !== waiter);
      };
      const waiter = (slot) => (leave(), resolve(slot));
      const abort = () => (leave(), reject(signal.reason));
      const timer = Number.isFinite(until)
        ? setTimeout(
            () => {
              leave();
              reject(
                Object.assign(
                  new Error(
                    'The browser was busy with other searches and fetches',
                  ),
                  { busy: true },
                ),
              );
            },
            Math.max(0, until - Date.now()),
          )
        : undefined;
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.push(waiter);
    });
  }

  release(slot, failed) {
    // A failed page may be stuck on a dialog or a broken state: start fresh.
    if (failed) void this.retire(slot);
    const next = this.waiting.shift();
    if (next) return next(slot); // Handed over still busy.
    slot.busy = false;
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => {
      if (!slot.busy) void this.retire(slot);
    }, this.idleMs);
    slot.timer.unref?.();
  }

  async retire(slot) {
    const tabId = slot.tabId;
    slot.tabId = null;
    if (tabId)
      await this.controller
        .run({ action: 'close', tabId }, slot.session, undefined, {
          cleanup: true,
        })
        .catch(() => {});
  }

  async use(work, signal, until) {
    if (this.disposed) throw new Error('Browser engine stopped');
    const slot = await this.acquire(signal, until);
    let failed = false;
    try {
      return await work(slot);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.release(slot, failed);
    }
  }

  // Starts loading url in the slot's page and waits for the document, until
  // `until` at the latest.
  async load(slot, url, signal, until = Infinity) {
    const limit = Math.min(Date.now() + LOAD_MS, until);
    if (slot.tabId) {
      try {
        await this.call(
          slot,
          {
            action: 'navigate',
            tabId: slot.tabId,
            url,
            timeoutMs: Math.max(1000, Math.min(10_000, limit - Date.now())),
          },
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (!/Unknown tab|disappeared|closed/.test(error.message))
          throw loadFailure(url, error.message);
        slot.tabId = null;
      }
    }
    // Only a tab opened here has a first load whose failure is recorded.
    const fresh = !slot.tabId;
    if (fresh) {
      const opened = await this.call(
        slot,
        { action: 'open', url, background: true },
        signal,
      );
      slot.tabId = opened.tabId;
    }
    let state,
      polls = 0;
    while (Date.now() < limit) {
      state = await this.extract(slot, READY, signal).catch(() => null);
      // Chromium's own error page: the site was not reached.
      if (state?.url?.startsWith('chrome-error:'))
        throw loadFailure(url, fresh ? await this.loadError(slot, signal) : '');
      if (state?.ready) return state;
      // A first load that failed (a download, a refused connection) leaves
      // the new tab blank: do not wait that out.
      if (fresh && ++polls % 5 === 0 && state?.url?.startsWith('about:')) {
        const error = await this.loadError(slot, signal);
        if (error) throw loadFailure(url, error);
      }
      await delay(150, undefined, { signal });
    }
    if (state?.url?.startsWith('http')) return state; // Slow page: use what loaded.
    throw new Error(`Timed out loading ${url}`);
  }

  // Why the page's first load failed, as the client recorded it.
  async loadError(slot, signal) {
    const tabs = await this.call(slot, { action: 'list' }, signal).catch(
      () => null,
    );
    return (
      (Array.isArray(tabs) ? tabs : []).find((t) => t.tabId === slot.tabId)
        ?.loadError ?? ''
    );
  }

  extract(slot, expression, signal) {
    return this.call(
      slot,
      { action: 'extract', tabId: slot.tabId, expression },
      signal,
    );
  }

  // Engines in the order to try them, the user's: those resting after a block
  // page or repeated misses go last, so they are still asked when the others
  // fail.
  engines(now = Date.now()) {
    const resting = (engine) => this.isResting(engine, now);
    const engines = orderedEngines(this.order());
    return [...engines.filter((e) => !resting(e)), ...engines.filter(resting)];
  }

  isResting(engine, now = Date.now()) {
    return (this.resting.get(engine.id) ?? 0) > now;
  }

  // Whether an engine is asked to add to results another one found.
  topsUp(engine) {
    const top = orderedEngines(this.order()).slice(0, TOP_ENGINES);
    return top.includes(engine) && !this.isResting(engine);
  }

  // One engine's results for a query, or that it showed a block page.
  async results(slot, engine, query, maxResults, signal, until) {
    const state = await this.load(slot, engine.url(query), signal, until);
    if (blockPage(state)) return { results: [], blocked: true };
    const expression = extractExpression(engine, maxResults);
    const start = Date.now();
    while (true) {
      const found = await this.extract(slot, expression, signal).catch(() => ({
        results: [],
        loading: true,
      }));
      if (found.results.length)
        return {
          results: await this.reveal(
            slot,
            engine,
            found.results,
            signal,
            until,
          ),
        };
      // Loaded with nothing: no results, a block page or a layout change.
      const waited = Date.now() - start;
      if (
        (!found.loading && waited > this.emptyMs) ||
        waited > this.resultsMs ||
        Date.now() > until
      )
        return { results: [] };
      await delay(250, undefined, { signal });
    }
  }

  // Results with the addresses their redirect links lead to, for the engines
  // that give nothing else. The links are opened in order with a pause between
  // them, which searches that run together share, for as long as there is time.
  // An engine that shows a check instead has its links left alone for a while.
  // Results not looked up keep their redirects.
  async reveal(slot, engine, results, signal, until) {
    const revealed = [...results];
    for (const [i, result] of results.entries()) {
      if (!isRedirect(result.url)) continue;
      const turn = Math.max(Date.now(), this.nextFollow.get(engine.id) ?? 0);
      if (until - turn < Math.min(500, this.followMs)) break;
      if (this.leftAlone(engine)) break;
      this.nextFollow.set(engine.id, turn + this.followGapMs);
      await delay(turn - Date.now(), undefined, { signal });
      if (this.leftAlone(engine)) break; // Another search met the check.
      const timeoutMs = Math.max(
        1,
        Math.min(this.followMs, until - Date.now()),
      );
      let led;
      try {
        led = await this.call(
          slot,
          { action: 'follow', tabId: slot.tabId, url: result.url, timeoutMs },
          signal,
        );
      } catch {
        signal?.throwIfAborted();
      }
      const url = led?.url && destination(led.url);
      if (!url || blockPage({ url })) {
        // Cut short by the search's own deadline says nothing about the engine.
        if (url || timeoutMs === this.followMs)
          this.refused.set(engine.id, Date.now() + BLOCKED_MS);
        break;
      }
      revealed[i] = { ...result, url };
    }
    // Two links can lead to the same page.
    const seen = new Set();
    return revealed.filter(({ url }) => !seen.has(url) && seen.add(url));
  }

  leftAlone(engine) {
    return (this.refused.get(engine.id) ?? 0) > Date.now();
  }

  // One query: engines in order until there are enough results. A query that
  // finds nothing is an answer, not a failure: DSH runs the queries of one
  // call together and a failure would cancel the others. Only a browser that
  // cannot be used at all throws.
  async search({ query, maxResults = 10 }, signal) {
    let until = Date.now() + this.searchMs;
    const notes = [],
      missed = [],
      sources = [],
      seen = new Set(),
      enough = Math.min(ENOUGH, maxResults);
    let reached = false;
    for (const engine of this.engines()) {
      if (sources.length && !this.topsUp(engine)) continue;
      if (until - Date.now() < ENGINE_MIN_MS) {
        notes.push('out of time');
        break;
      }
      try {
        const { results, blocked } = await this.use(
          (slot) =>
            this.results(slot, engine, query, maxResults, signal, until - 500),
          signal,
          until - ENGINE_MIN_MS,
        );
        reached = true;
        if (results.length && sources.length) {
          // More for a thin result, after what is there: engines pad a rare
          // query with loose matches. A link still hidden behind a redirect
          // could be any of the pages already found, so it is left out.
          for (const result of results) {
            const key = pageKey(result.url);
            if (isRedirect(result.url) || seen.has(key)) continue;
            seen.add(key);
            sources.push(result);
          }
          if (sources.length >= enough) break;
          continue;
        }
        if (results.length) {
          this.misses.delete(engine.id);
          this.resting.delete(engine.id);
          // Engines asked first that had nothing for a query with results.
          for (const id of missed) {
            const misses = (this.misses.get(id) ?? 0) + 1;
            this.misses.set(id, misses);
            if (misses >= MISSES) this.rest(id, MISSED_MS);
          }
          sources.push(...results);
          if (sources.length >= enough) break;
          for (const { url } of results) seen.add(pageKey(url));
          until = Math.min(until, Date.now() + this.topUpMs);
          continue;
        }
        if (blocked) {
          this.rest(engine.id, BLOCKED_MS);
          notes.push(`${engine.id}: blocked`);
        } else {
          missed.push(engine.id);
          notes.push(`${engine.id}: no results`);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error.busy) {
          notes.push('out of time');
          break;
        }
        // An engine that cannot be loaded costs every search its wait.
        this.rest(engine.id, MISSED_MS);
        notes.push(`${engine.id}: ${error.message}`);
      }
    }
    if (sources.length)
      return { sources: sources.slice(0, maxResults), truncated: false };
    const tried = notes.filter((note) => note !== 'out of time');
    if (!reached && tried.length)
      throw new Error(`Search failed (${notes.join('; ')})`);
    return {
      sources: [],
      truncated: false,
      content: tried.length
        ? `No results for "${query}" (${notes.join('; ')}). Try fewer or different words.`
        : `"${query}" was not searched: the browser was busy with other searches. Search it again in a call of its own.`,
    };
  }

  rest(id, ms) {
    this.resting.set(id, Date.now() + ms);
    this.misses.delete(id);
  }

  // One URL: the rendered page as Markdown.
  async fetch({ url }, signal) {
    const until = Date.now() + this.fetchMs;
    const again = this.pdfAgain(url);
    if (again) return again;
    return this.use(
      async (slot) => {
        const result = await this.page(slot, url, signal, until);
        // A refused data address (.json, .rss): sites block those and serve
        // the page they belong to. Read that right away instead of sending
        // the agent back for it.
        const page = REFUSED.includes(result.statusCode) && jsonPage(url);
        if (!page || until - Date.now() < 10_000) return result;
        try {
          const regular = await this.page(slot, page, signal, until);
          // Only a page that loaded: a guess that is refused too, or is not
          // there, is no better than the first answer.
          if (regular.statusCode >= 400) return result;
          const note = `[${url} was refused (HTTP ${result.statusCode}), so this is the regular page it belongs to.]\n\n`;
          // `regular` reports the page's own address, for citing.
          return {
            ...regular,
            body: { kind: 'text', content: note + regular.body.content },
          };
        } catch {
          signal?.throwIfAborted();
          return result;
        }
      },
      signal,
      until - 8000,
    );
  }

  // One address in one page: loaded, past its bot check, settled and read.
  async page(slot, url, signal, until) {
    let state;
    try {
      state = await this.load(slot, url, signal, until - 6000);
    } catch (error) {
      signal?.throwIfAborted();
      if (!error.download || !pdfAddress(url)) throw error;
      return this.pdfSentAsDownload(slot, url, error, signal, until);
    }
    if (state.contentType === 'application/pdf')
      return this.pdf(slot, url, state, signal, until);
    let stuck;
    ({ state, stuck } = await this.passCheck(
      slot,
      state,
      signal,
      until - 4000,
    ));
    // Give pages that render with JavaScript a moment to settle.
    await this.call(
      slot,
      {
        action: 'wait',
        tabId: slot.tabId,
        condition: 'networkidle',
        timeoutMs: Math.max(
          100,
          Math.min(SETTLE_MS, until - 3000 - Date.now()),
        ),
      },
      signal,
    ).catch(() => {});
    state =
      (await this.extract(slot, READY, signal).catch(() => null)) ?? state;
    // The check may have passed while the page settled.
    if (stuck)
      stuck = botCheck(
        state,
        await this.extract(slot, LOOK, signal).catch(() => null),
      );
    const reported = reportedUrl(url, state.url);
    const { content, truncated } = await this.content(
      slot,
      signal,
      reported,
      stuck ? 0 : until - 3000,
    );
    return {
      url: reported,
      statusCode: state.status || 200,
      body: {
        kind: 'text',
        content:
          (stuck ? CHECK_NOTE : refusalNote(state.status, url)) + content,
      },
      truncated,
    };
  }

  // Bot checks that pass by themselves in a real browser (Cloudflare, Anubis,
  // Reddit) reload the page once they have: wait for that instead of
  // returning the check. stuck: it was still there at the end.
  async passCheck(slot, state, signal, until) {
    const look = () => this.extract(slot, LOOK, signal).catch(() => null);
    if (!botCheck(state, await look())) return { state, stuck: false };
    const limit = Math.min(Date.now() + this.checkMs, until);
    while (Date.now() < limit) {
      await delay(400, undefined, { signal });
      const now = await this.extract(slot, READY, signal).catch(() => null);
      if (!now?.ready) continue; // Between the check and the page.
      state = now;
      if (!botCheck(state, await look())) return { state, stuck: false };
    }
    return { state, stuck: true };
  }

  // The page as Markdown, headed by the address reported for the page, not
  // one a bot check left. null when the reader fails.
  async markdown(slot, signal, url) {
    let doc = null;
    try {
      doc = await this.extract(
        slot,
        markdownExpression({ max: MARKDOWN_CHARS }),
        signal,
      );
    } catch {
      signal?.throwIfAborted();
    }
    return typeof doc?.text === 'string'
      ? { ...doc, url: url ?? doc.url }
      : null;
  }

  // A feed shows a few entries and loads the next ones when its end is
  // scrolled into view, as a reader would. Scrolls there a few times and
  // keeps the longest reading: some feeds (Reddit) drop the entries that
  // were scrolled far past. more: scrolling brought more, so it may again.
  async grow(slot, first, signal, url, until) {
    const limit = Math.min(Date.now() + this.growMs, until);
    let best = first;
    try {
      for (let round = 0; round < GROW_ROUNDS && Date.now() < limit; round++) {
        if (!(await this.scrollForMore(slot, signal, limit))) break;
        const next = await this.markdown(slot, signal, url);
        if (!next || next.text.length <= best.text.length) break;
        best = next;
        if (best.truncated || best.text.length >= GROW_ENOUGH) break;
      }
    } catch {
      signal?.throwIfAborted();
    }
    return best === first ? first : { ...best, more: true };
  }

  // One scroll to the end of the page. true once the page has grown; false
  // when nothing started loading, or it did not grow in time.
  async scrollForMore(slot, signal, limit) {
    const requests = () =>
      this.call(
        slot,
        { action: 'logs', tabId: slot.tabId, mode: 'requests' },
        signal,
      );
    await requests().catch(() => {}); // Only requests from here on count.
    const before = await this.extract(slot, SCROLL_TO_END, signal);
    const started = Date.now();
    let asked;
    for (;;) {
      await delay(this.growStepMs, undefined, { signal });
      const height = await this.extract(slot, HEIGHT, signal);
      if (height > before.height + before.screen / 2) {
        // The rest of the batch gets a moment to render.
        await delay(this.growStepMs * 2, undefined, { signal });
        return true;
      }
      const waited = Date.now() - started;
      if (Date.now() >= limit || waited >= this.growWaitMs) return false;
      // Nothing was asked for by now: the page has no more to load.
      if (asked === undefined && waited >= this.growAskMs) {
        asked = await requests().then(
          (log) =>
            (log?.requests ?? []).some((r) => /^(fetch|xhr)$/.test(r.type)),
          () => true,
        );
        if (!asked) return false;
      }
    }
  }

  // The page as Markdown; as plain text with its links when that says little
  // (content in frames from other sites, on a canvas, in unusual markup).
  async content(slot, signal, url, until = 0) {
    let doc = await this.markdown(slot, signal, url);
    if (doc?.feed && !doc.fromSection && doc.text.length < GROW_BELOW)
      doc = await this.grow(slot, doc, signal, url, until);
    // Little text usually means the reader missed the content, and the plain
    // read is compared. A section the address asked for is short by design.
    if (doc && (doc.fromSection || (doc.text.length >= 500 && !doc.frames)))
      return { content: documentText(doc), truncated: doc.truncated };
    const page = await this.call(
      slot,
      { action: 'read', tabId: slot.tabId, detail: 'full' },
      signal,
    ).catch((error) => {
      signal?.throwIfAborted();
      if (doc) return null;
      throw error;
    });
    const plain = page?.text?.trim().length ?? 0;
    if (doc && plain <= doc.text.length * 2 + 200)
      return { content: documentText(doc), truncated: doc.truncated };
    return { content: pageText(page), truncated: !!page.next };
  }

  // The viewer page has no readable text: fetch the file through the page,
  // with its cookies, and parse it here.
  async pdf(slot, url, state, signal, until = Infinity) {
    // The download gets the time that is left: past it DSH cancels the call.
    const limit = Number.isFinite(until)
      ? AbortSignal.timeout(Math.max(1000, until - 2000 - Date.now()))
      : undefined;
    const signals = [signal, limit].filter(Boolean);
    let saved;
    try {
      saved = await this.call(
        slot,
        {
          action: 'download',
          tabId: slot.tabId,
          url: state.url,
          text: 'web-fetch.pdf',
        },
        signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (limit?.aborted)
        throw new Error(
          `The PDF at ${url} did not download within web_fetch's time limit. Save it with the browser tool's download action instead.`,
        );
      throw error;
    }
    let parsed;
    try {
      parsed = await pdfPages(await readFile(saved.path));
    } catch (error) {
      await rm(saved.path, { force: true }).catch(() => {});
      signal?.throwIfAborted();
      throw new Error(`Could not read the PDF: ${error.message}`);
    }
    const finalUrl = reportedUrl(url, state.url);
    // Scanned PDFs are kept, named after the URL, for OCR or image tools.
    const kept = join(
      this.controller.stateDir ?? '',
      'downloads',
      'web-fetch',
      pdfName(finalUrl),
    );
    const { content, truncated, scanned } = pdfText(
      finalUrl,
      parsed,
      kept,
      pdfStart(url),
    );
    const statusCode = state.status || 200;
    if (scanned) {
      await mkdir(dirname(kept), { recursive: true });
      await rename(saved.path, kept);
    } else {
      await rm(saved.path, { force: true }).catch(() => {});
      if (parsed.pages.join('').length <= PDF_KEPT_CHARS)
        this.lastPdf = {
          address: finalUrl.split('#')[0],
          requested: url.split('#')[0],
          parsed,
          statusCode,
          at: Date.now(),
        };
    }
    return {
      url: finalUrl,
      statusCode,
      body: { kind: 'text', content },
      truncated,
    };
  }

  // A PDF the site sends as a download never becomes a page, with or without
  // a viewer. It is read through a page of the same site instead: any page
  // there may fetch it, with the site's cookies.
  async pdfSentAsDownload(slot, url, failure, signal, until) {
    try {
      await this.load(slot, new URL('/', url).href, signal, until - 6000);
      return await this.pdf(slot, url, { url, status: 200 }, signal, until);
    } catch {
      signal?.throwIfAborted();
      throw failure; // Not a PDF after all, or out of reach: a download.
    }
  }

  // The same PDF asked for again, usually from another page on: answered
  // from the text read a moment ago.
  pdfAgain(url) {
    const last = this.lastPdf;
    const address = url.split('#')[0];
    if (!last || (last.address !== address && last.requested !== address))
      return null;
    if (Date.now() - last.at > PDF_KEPT_MS) return (this.lastPdf = null);
    const [, fragment] = url.split('#');
    const finalUrl = `${last.address}${fragment ? `#${fragment}` : ''}`;
    const { content, truncated } = pdfText(
      finalUrl,
      last.parsed,
      '',
      pdfStart(url),
    );
    return {
      url: finalUrl,
      statusCode: last.statusCode,
      body: { kind: 'text', content },
      truncated,
    };
  }

  async dispose() {
    this.disposed = true;
    this.lastPdf = null;
    for (const slot of this.slots) clearTimeout(slot.timer);
    await Promise.all(this.slots.map((slot) => this.retire(slot)));
  }
}

// A search engine answering with a CAPTCHA, a consent wall or a refusal
// instead of results. Only the address counts, never the query in it.
export function blockPage(state) {
  if ([403, 429, 503].includes(state?.status)) return true;
  try {
    const { hostname, pathname } = new URL(state.url);
    return (
      /^consent\./.test(hostname) ||
      /\/sorry\/|captcha|challenge|anomaly/i.test(pathname)
    );
  } catch {
    return false;
  }
}

// A page that is a bot check and not the content: nearly empty, scripted,
// and either refused by status, about to redirect, or titled as a check.
const CHECKING =
  /just a moment|checking (your|if|the)|not a (ro)?bot|verif(y|ying) (you|that)|one moment|please wait|being redirected|security check/i;
export function botCheck(state, look) {
  if (!look || !/html/i.test(state?.contentType ?? '')) return false;
  // Still on a search engine's redirect: it is checking the browser first.
  if (isRedirect(state.url)) return true;
  if (look.chars > 1500 || !look.scripts) return false;
  return (
    [403, 429, 503].includes(state.status) ||
    (look.refresh && look.chars < 300) ||
    CHECKING.test(look.title ?? '')
  );
}
const CHECK_NOTE =
  '[This site showed a bot check that did not pass by itself, so what follows may be the check and not the page. To get past it, show the page to the user with the browser tool (open with background:false), let them solve it, then read the page there.]\n\n';

// Why an address did not become a page, in words the agent can act on.
export function loadFailure(url, message = '') {
  // A response that is saved, not shown, aborts the navigation.
  if (/ERR_ABORTED/.test(message))
    return Object.assign(
      new Error(
        `${url} did not open as a page: it is most likely a file download. To save the file, use the browser tool's download action.`,
      ),
      { download: true },
    );
  const code = /ERR_[A-Z0-9_]+/.exec(message)?.[0];
  return new Error(
    `Could not load ${url}${code ? ` (${code})` : message ? `: ${message}` : ''}`,
  );
}

// Addresses worth trying as a PDF when they turn out to be a download.
export function pdfAddress(url) {
  try {
    return /\.pdf$|\/pdf\//i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// The page's final URL, unless it is the requested page with query parameters
// a bot check added (Reddit appends ?solution=…&js_challenge=1).
export function reportedUrl(requested, final) {
  try {
    const a = new URL(requested),
      b = new URL(final);
    if (a.origin === b.origin && a.pathname === b.pathname && a.search === '')
      return requested;
  } catch {}
  return final;
}

// A file name for a kept PDF: the URL's last path segment, made unique.
export function pdfName(url) {
  let base = '';
  try {
    base = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  } catch {}
  base = sanitizeName(base.replace(/\.pdf$/i, '')) || 'document';
  return `${base}-${Date.now().toString(36)}.pdf`;
}

// A site refusing the address: point to the page a person would open, since
// sites block API and .json endpoints that their regular pages still serve.
const REFUSED = [401, 403, 429];
// The page a data address belongs to (/r/popular.json, /r/popular/.rss): the
// same address without the suffix and its parameters. '' when it is not one.
// Only the suffixes sites hang on a page's own address: a feed.xml or an
// api. host has no page that can be told from its address.
const DATA_SUFFIX = /\/?\.(json|rss|atom)$/;
export function jsonPage(url) {
  try {
    const u = new URL(url);
    const page = u.pathname.replace(DATA_SUFFIX, '');
    // Nothing before the suffix (/.json): the site's front page.
    if (page === u.pathname) return '';
    u.pathname = page || '/';
    u.search = '';
    return u.href;
  } catch {
    return '';
  }
}
export function refusalNote(status, url) {
  if (!REFUSED.includes(status)) return '';
  let page = '';
  try {
    const u = new URL(url);
    if (/\.json$/.test(u.pathname) || /^api\./.test(u.hostname)) {
      u.hostname = u.hostname.replace(/^(api|old)\./, 'www.');
      u.pathname = u.pathname.replace(/\.json$/, '');
      u.search = '';
      page = ` Try the regular page instead, such as ${u.href}`;
    }
  } catch {}
  return `[HTTP ${status}: the site refused this address.${page || ' Try the page a person would open on this site instead of an API or feed URL.'}]\n\n`;
}

// Text for web_fetch from the page's Markdown: title, URL, what the page says
// about itself, the content, and how to read on when it was cut.
export function documentText(doc) {
  const lines = [`# ${doc.title || '(untitled)'}`, doc.url];
  const facts = [
    doc.published && `Published: ${doc.published}`,
    doc.modified &&
      doc.modified !== doc.published &&
      `Updated: ${doc.modified}`,
    doc.author && `By: ${doc.author}`,
  ].filter(Boolean);
  if (facts.length) lines.push(facts.join(' · '));
  lines.push('');
  if (doc.text) lines.push(doc.text, '');
  if (doc.truncated) {
    const sections = (doc.sections ?? []).filter((s) => s.address);
    if (sections.length)
      lines.push(
        '[The page continues past what web_fetch returns. To read on, fetch one of these section addresses:]',
        ...sections.map(
          (s) =>
            `- ${s.title}${s.partial ? ' (cut off part-way)' : ''} → ${s.address}`,
        ),
        '',
      );
    else
      lines.push(
        '[The page continues past what web_fetch returns. For the rest, open it with the browser tool and use find, or read.]',
        '',
      );
  }
  if (doc.lean)
    lines.push(
      '[Link addresses inside paragraphs were left out to fit more of the page.]',
    );
  if (doc.more)
    lines.push(
      '[This list loads more entries as the page is scrolled, and web_fetch scrolled it a few times. For more, open the page with the browser tool, scroll and read.]',
    );
  return lines.join('\n').trim();
}

// Text for web_fetch from a plain read: title, URL, readable text, then the
// page's links.
export function pageText(page) {
  const lines = [`# ${page.title || '(untitled)'}`, page.url, ''];
  if (page.text) lines.push(page.text.trim(), '');
  const links = [];
  const seen = new Set();
  for (const item of page.elements ?? []) {
    if (item.kind !== 'link' || !item.href) continue;
    let href;
    try {
      href = new URL(item.href, page.url).href;
    } catch {
      continue;
    }
    if (!/^https?:/.test(href) || seen.has(href)) continue;
    seen.add(href);
    links.push(`- ${item.label ? `${item.label} → ` : ''}${href}`);
    if (links.length >= LINKS) break;
  }
  if (links.length) lines.push('Links:', ...links, '');
  if (page.next)
    lines.push(
      '[The page continues. To read the rest, open it with the browser tool and read with the offset it reports.]',
    );
  return lines.join('\n').trim();
}
