// Search engines web_search tries in order, read from their result pages in a
// real browser. Google and Brave link through their own redirects (Google's
// /goto tokens are opaque): they are returned as-is, since web_fetch follows
// them in the browser, with the address the engine displays added to the
// snippet.
const q = encodeURIComponent;
export const ENGINES = [
  {
    id: 'google',
    url: (query) => `https://www.google.com/search?q=${q(query)}`,
    result: 'div.MjjYud',
    link: 'a:has(h3)',
    title: 'h3',
    snippet: '.VwiC3b',
    site: 'cite',
  },
  {
    id: 'bing',
    url: (query) => `https://www.bing.com/search?q=${q(query)}`,
    result: '#b_results > li.b_algo',
    link: 'h2 a',
    title: 'h2',
    snippet: '.b_caption p, p[class*="b_lineclamp"], .b_algoSlug',
  },
  {
    id: 'brave',
    url: (query) => `https://search.brave.com/search?q=${q(query)}&source=web`,
    result: '.snippet[data-type="web"]',
    link: 'a[href^="/go/"], a[href^="http"]',
    title: '.search-snippet-title, .title',
    snippet: '.generic-snippet .content, .generic-snippet',
    site: '.site-name-wrapper',
  },
  {
    // Google's results.
    id: 'startpage',
    url: (query) => `https://www.startpage.com/do/search?q=${q(query)}`,
    result: '.w-gl .result',
    link: 'a.result-title, a.result-link, a[href^="http"]',
    title: 'h2, .wgl-title, .result-title',
    snippet: 'p.description, .description',
  },
  {
    id: 'duckduckgo',
    url: (query) => `https://html.duckduckgo.com/html/?q=${q(query)}`,
    result: '#links .result:not(.result--ad)',
    link: 'a.result__a',
    title: 'a.result__a',
    snippet: '.result__snippet',
  },
];

// Unwraps an engine's click-tracking link to the destination. Runs in the
// page too (serialized), so it uses only URL and atob.
export function destination(href, base) {
  let url;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (
    /(^|\.)bing\.com$/.test(url.hostname) &&
    url.pathname.startsWith('/ck/')
  ) {
    const encoded = url.searchParams.get('u');
    if (!encoded?.startsWith('a1')) return null;
    try {
      const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
      url = new URL(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    } catch {
      return null;
    }
  } else if (/(^|\.)duckduckgo\.com$/.test(url.hostname)) {
    const target = url.searchParams.get('uddg');
    if (!target) return null;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
  }
  return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
}

// Bing snippets end with a localized "read more" after the last ellipsis.
export function cleanSnippet(text) {
  let value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = value.lastIndexOf('…');
  if (cut > 40 && value.length - cut < 40) value = value.slice(0, cut + 1);
  return value.length > 400 ? `${value.slice(0, 399)}…` : value;
}

// Page expression returning { results, loading } for one engine.
export function extractExpression(engine, max) {
  return `(() => {
  const destination = ${destination.toString()};
  const cleanSnippet = ${cleanSnippet.toString()};
  const engine = ${JSON.stringify({ ...engine, url: undefined })};
  const seen = new Set(), results = [];
  for (const item of document.querySelectorAll(engine.result)) {
    const link = item.querySelector(engine.link);
    const url = link && destination(link.getAttribute('href'), location.href);
    if (!url || seen.has(url)) continue;
    const title = (item.querySelector(engine.title)?.innerText || link.innerText || '').replace(/\\s+/g, ' ').trim();
    if (!title) continue;
    seen.add(url);
    const site = engine.site ? cleanSnippet(item.querySelector(engine.site)?.innerText) : '';
    const text = cleanSnippet(item.querySelector(engine.snippet)?.innerText);
    const snippet = site ? (text ? site + ' — ' + text : site) : text;
    results.push(snippet ? { url, title, snippet } : { url, title });
    if (results.length >= ${Number(max)}) break;
  }
  return { results, loading: document.readyState !== 'complete' };
})()`;
}
