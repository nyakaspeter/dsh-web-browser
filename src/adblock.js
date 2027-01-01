import { FiltersEngine, Request } from '@ghostery/adblocker';
import { dailyUpdates } from './subscriptions.js';
import { subscriptions } from './filter-lists.js';
import { youtubeStyles } from './youtube-ads.js';

const trackers = new WeakMap();
export function listsFor(languages) {
  const preferred = new Set(
    languages.map((lang) => lang.toLowerCase().split('-')[0]),
  );
  return subscriptions.filter(
    (list) =>
      !list.languages ||
      list.languages.split(' ').some((lang) => preferred.has(lang)),
  );
}

async function fetchList(list, download, signal) {
  const read = async (url) => {
    const response = await download(url, { signal, redirect: 'error' });
    if (!response.ok) throw Error('Filter list unavailable');
    const text = await response.text();
    if (!text.trim() || text.trimStart().startsWith('<'))
      throw Error('Invalid filter list');
    return text;
  };
  const rules = await read(list.url);
  // uAssets splits its main subscription into yearly files. Only follow
  // simple sibling filenames on that host, never arbitrary remote URLs.
  if (!list.id.startsWith('ublock-')) return rules;
  const includes = [...rules.matchAll(/^!#include ([\w-]+\.txt)\s*$/gm)].slice(
    0,
    20,
  );
  const parts = await Promise.all(
    includes.map((m) => read(new URL(m[1], list.url).href)),
  );
  return [rules, ...parts].join('\n');
}

// Share one engine across tabs. Refresh each list independently and keep
// the last good copy on disk if a provider is down.
export function createAdBlocker(directory, download = fetch) {
  const get = dailyUpdates(directory, async (cached, languages) => {
    const signal = AbortSignal.timeout(5000);
    const sources = listsFor(languages);
    const lists = await Promise.all(
      sources.map((list) =>
        cached(list.id + '.txt', () => fetchList(list, download, signal)),
      ),
    );
    const domainIndex = sources.findIndex((list) => list.id === 'hagezi-pro');
    const domains =
      domainIndex < 0 ? undefined : lists.splice(domainIndex, 1)[0];
    if (lists.some(Boolean) || domains) {
      const updated = FiltersEngine.parse(lists.join('\n'), {
        loadPreprocessors: true,
      });
      updated.updateEnv(new Map([['env_chromium', true]]));
      if (domains)
        trackers.set(
          updated,
          new Set(
            domains.split(/\r?\n/).filter((d) => /^[\w.-]+\.[a-z]+$/i.test(d)),
          ),
        );
      return updated;
    }
  });
  return async (languages) => get(languages) ?? get.ready(languages);
}
export function shouldBlock(engine, event, sourceUrl, top) {
  const { request, resourceType } = event;
  if (!engine || top || !/^https?:/.test(request.url)) return false;
  // YouTube seeks fetch new byte ranges, including via XHR and Fetch.
  const url = new URL(request.url);
  if (
    /(^|\.)googlevideo\.com$/.test(url.hostname) &&
    url.pathname === '/videoplayback'
  )
    return false;
  const type =
    resourceType === 'Document' ? 'sub_frame' : resourceType.toLowerCase();
  const details = Request.fromRawDetails({ url: request.url, sourceUrl, type });
  const result = engine.match(details);
  if (result.match || result.exception || !details.isThirdParty)
    return result.match;
  // Apply DNS rules only to third parties and preserve filter exceptions.
  const hosts = trackers.get(engine);
  if (!hosts) return false;
  for (
    let host = url.hostname;
    host.includes('.');
    host = host.slice(host.indexOf('.') + 1)
  ) {
    if (hosts.has(host)) return true;
  }
  return false;
}

// Only apply CSS. Never execute scripts supplied by a filter list.
export async function updateStyles(page) {
  const engine = page.blocker;
  let styles = '',
    url;
  if (engine) {
    const dom = await page.evaluate(
      undefined,
      `(()=>{
      const classes = new Set(), ids = [];
      const nodes = document.querySelectorAll('[class],[id]');
      for(let i=0;i<Math.min(nodes.length,5000);i++){
        const el=nodes[i];
        if(el.id) ids.push(el.id);
        for(const name of el.classList) classes.add(name);
      }
      return {url:location.href, classes:[...classes], ids};
    })()`,
    );
    url = dom.url;
    if (!/^https?:/.test(url) || page.blocker !== engine) return;
    const { domain, hostname } = Request.fromRawDetails({ url });
    styles = engine.getCosmeticsFilters({
      ...dom,
      domain,
      hostname,
      getInjectionRules: false,
      getExtendedRules: false,
    }).styles;
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(hostname))
      styles += youtubeStyles;
  }
  await page.evaluate(
    undefined,
    `(()=>{
    if (${JSON.stringify(url)} && location.href !== ${JSON.stringify(url)}) return;
    globalThis.__dshObserveAds?.disconnect();
    clearTimeout(globalThis.__dshAdsTimer);
    const css = ${JSON.stringify(styles)};
    if (!css) globalThis.__dshAdsStyle?.remove();
    if (${!!engine} && typeof globalThis.__dshRefreshAds === 'function') {
      let queued=false;
      const observer=globalThis.__dshObserveAds=new MutationObserver(records=>{
        if(queued||!records.some(r=>r.type==='attributes'||r.addedNodes.length)) return;
        queued=true;
        globalThis.__dshAdsTimer=setTimeout(()=>{
          queued=false;
          globalThis.__dshRefreshAds?.('');
        },1000);
      });
      observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['class','id']});
    }
    if (!css) return;
    const style = globalThis.__dshAdsStyle ??= document.createElement('style');
    if (style.textContent !== css) style.textContent = css;
    if (!style.isConnected) document.documentElement.append(style);
    globalThis.__dshObserveAds?.takeRecords();
  })()`,
  );
}
