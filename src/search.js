// Search engines web_search tries, in the default order (the user can set
// another, see config.js), read from their result pages in a
// real browser. Those whose links give the real address come first: Startpage
// has Google's results, Bing and DuckDuckGo carry the address in the link.
// Brave and Google only give redirects of their own (Brave encrypts the
// address, Google's /goto tokens are opaque), so they are asked when the
// others have nothing, and their links are then opened to see where they lead,
// with a pause between them: opened in a burst, they bring up a bot check. Any
// that there was no time for stay redirects, which web_fetch follows, with the
// address the engine displays added to the snippet.
const q = encodeURIComponent;
export const ENGINES = [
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
    id: 'bing',
    url: (query) => `https://www.bing.com/search?q=${q(query)}`,
    result: '#b_results > li.b_algo',
    link: 'h2 a',
    title: 'h2',
    snippet: '.b_caption p, p[class*="b_lineclamp"], .b_algoSlug',
  },
  {
    id: 'duckduckgo',
    url: (query) => `https://html.duckduckgo.com/html/?q=${q(query)}`,
    result: '#links .result:not(.result--ad)',
    link: 'a.result__a',
    title: 'a.result__a',
    snippet: '.result__snippet',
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
    id: 'google',
    url: (query) => `https://www.google.com/search?q=${q(query)}`,
    result: 'div.MjjYud',
    link: 'a:has(h3)',
    title: 'h3',
    snippet: '.VwiC3b',
    site: 'cite',
  },
];

// The engines in the order the user set, by ID. Any the order leaves out (it
// can come from a file, or from before an engine was added) follow in the
// default order, so none is ever lost.
export function orderedEngines(order = []) {
  const chosen = order
    .map((id) => ENGINES.find((engine) => engine.id === id))
    .filter(Boolean);
  return [...new Set([...chosen, ...ENGINES])];
}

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
  } else if (
    /(^|\.)startpage\.com$/.test(url.hostname) &&
    url.pathname === '/clev'
  ) {
    return null; // An invisible copy of a result that leads nowhere.
  }
  return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
}

// One key for the forms of an address that different engines give the same
// page: with or without www, a closing slash, or a jump to a section or text.
// A fragment that is a route of its own (#/, #!) stays.
export function pageKey(href) {
  try {
    const { hostname, pathname, search, hash } = new URL(href);
    return [
      hostname.replace(/^www\./, ''),
      pathname.replace(/\/+$/, ''),
      search,
      /^#[/!]/.test(hash) ? hash : '',
    ].join('');
  } catch {
    return href;
  }
}

// An engine's own redirect, which says nothing about where it leads.
export function isRedirect(href) {
  try {
    const { hostname, pathname } = new URL(href);
    return (
      (/(^|\.)google\.com$/.test(hostname) &&
        /^\/(goto|url)$/.test(pathname)) ||
      (hostname === 'search.brave.com' && pathname.startsWith('/go/'))
    );
  } catch {
    return false;
  }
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
