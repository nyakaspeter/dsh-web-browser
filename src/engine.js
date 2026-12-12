// Runs DSH's web_search and web_fetch in real browser pages: hidden tabs that
// belong to no chat, kept in a small pool and reused while busy.
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sanitizeName } from './transfer.js';
import { pdfPages, pdfText } from './pdf.js';
import { ENGINES, extractExpression } from './search.js';

// Owner IDs of the pool's pages; keep the prefix in sync with client.js.
export const ENGINE = 'web-engine:';
const POOL = 3,
  IDLE_MS = 60_000,
  LOAD_MS = 15_000,
  SETTLE_MS = 1500,
  RESULTS_MS = 6000,
  LINKS = 60;

const READY = `(() => ({
  ready: location.protocol !== 'about:' && document.readyState === 'complete',
  url: location.href,
  contentType: document.contentType,
  status: performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0,
}))()`;

export class WebEngine {
  constructor(controller, { pool = POOL, idleMs = IDLE_MS } = {}) {
    this.controller = controller;
    this.idleMs = idleMs;
    this.slots = Array.from({ length: pool }, (_, i) => ({
      session: `${ENGINE}${i + 1}`,
      tabId: null,
      busy: false,
      timer: null,
    }));
    this.waiting = [];
    this.disposed = false;
  }

  async call(slot, args, signal) {
    const result = await this.controller.run(args, slot.session, signal);
    if (result && typeof result === 'object' && result.ok === false)
      throw new Error(result.message ?? result.code ?? 'Browser unavailable');
    return result;
  }

  async acquire(signal) {
    signal?.throwIfAborted();
    const free = this.slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      clearTimeout(free.timer);
      return free;
    }
    return new Promise((resolve, reject) => {
      const waiter = (slot) => {
        signal?.removeEventListener('abort', abort);
        resolve(slot);
      };
      const abort = () => {
        this.waiting = this.waiting.filter((w) => w !== waiter);
        reject(signal.reason);
      };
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
        .run({ action: 'close', tabId }, slot.session)
        .catch(() => {});
  }

  async use(work, signal) {
    if (this.disposed) throw new Error('Browser engine stopped');
    const slot = await this.acquire(signal);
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

  // Starts loading url in the slot's page and waits for the document.
  async load(slot, url, signal) {
    if (slot.tabId) {
      try {
        await this.call(
          slot,
          { action: 'navigate', tabId: slot.tabId, url, timeoutMs: 10_000 },
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (!/Unknown tab|disappeared|closed/.test(error.message)) throw error;
        slot.tabId = null;
      }
    }
    if (!slot.tabId) {
      const opened = await this.call(
        slot,
        { action: 'open', url, background: true },
        signal,
      );
      slot.tabId = opened.tabId;
    }
    const until = Date.now() + LOAD_MS;
    let state;
    while (Date.now() < until) {
      state = await this.extract(slot, READY, signal).catch(() => null);
      if (state?.ready) return state;
      await delay(150, undefined, { signal });
    }
    if (state?.url?.startsWith('http')) return state; // Slow page: use what loaded.
    throw new Error(`Timed out loading ${url}`);
  }

  extract(slot, expression, signal) {
    return this.call(
      slot,
      { action: 'extract', tabId: slot.tabId, expression },
      signal,
    );
  }

  // One query: engines in order until one returns results.
  async search({ query, maxResults = 10 }, signal) {
    const failures = [];
    for (const engine of ENGINES) {
      try {
        const results = await this.use(async (slot) => {
          await this.load(slot, engine.url(query), signal);
          const expression = extractExpression(engine, maxResults);
          const start = Date.now();
          while (true) {
            const found = await this.extract(slot, expression, signal).catch(
              () => ({ results: [], loading: true }),
            );
            if (found.results.length) return found.results;
            // Loaded with nothing: no results, a block page or a layout change.
            const waited = Date.now() - start;
            if ((!found.loading && waited > 2000) || waited > RESULTS_MS) break;
            await delay(250, undefined, { signal });
          }
          return [];
        }, signal);
        if (results.length) return { sources: results, truncated: false };
        failures.push(`${engine.id}: no results`);
      } catch (error) {
        signal?.throwIfAborted();
        failures.push(`${engine.id}: ${error.message}`);
      }
    }
    throw new Error(
      `No search engine returned results (${failures.join('; ')})`,
    );
  }

  // One URL: the rendered page as text, with its links.
  async fetch({ url }, signal) {
    return this.use(async (slot) => {
      let state = await this.load(slot, url, signal);
      if (state.contentType === 'application/pdf')
        return this.pdf(slot, url, state, signal);
      // Give pages that render with JavaScript a moment to settle.
      await this.call(
        slot,
        {
          action: 'wait',
          tabId: slot.tabId,
          condition: 'networkidle',
          timeoutMs: SETTLE_MS,
        },
        signal,
      ).catch(() => {});
      state =
        (await this.extract(slot, READY, signal).catch(() => null)) ?? state;
      const page = await this.call(
        slot,
        { action: 'read', tabId: slot.tabId, detail: 'full' },
        signal,
      );
      return {
        url: reportedUrl(url, state.url),
        statusCode: state.status || 200,
        body: {
          kind: 'text',
          content: refusalNote(state.status, url) + pageText(page),
        },
        truncated: !!page.next,
      };
    }, signal);
  }

  // The viewer page has no readable text: fetch the file through the page,
  // with its cookies, and parse it here.
  async pdf(slot, url, state, signal) {
    const saved = await this.call(
      slot,
      {
        action: 'download',
        tabId: slot.tabId,
        url: state.url,
        text: 'web-fetch.pdf',
      },
      signal,
    );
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
    const { content, truncated, scanned } = pdfText(finalUrl, parsed, kept);
    if (scanned) {
      await mkdir(dirname(kept), { recursive: true });
      await rename(saved.path, kept);
    } else await rm(saved.path, { force: true }).catch(() => {});
    return {
      url: finalUrl,
      statusCode: state.status || 200,
      body: { kind: 'text', content },
      truncated,
    };
  }

  async dispose() {
    this.disposed = true;
    for (const slot of this.slots) clearTimeout(slot.timer);
    await Promise.all(this.slots.map((slot) => this.retire(slot)));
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

// Text for web_fetch: title, URL, readable text, then the page's links.
// A site refusing the address: point to the page a person would open, since
// sites block API and .json endpoints that their regular pages still serve.
export function refusalNote(status, url) {
  if (![401, 403, 429].includes(status)) return '';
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
