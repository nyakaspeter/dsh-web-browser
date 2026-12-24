import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENGINE,
  WebEngine,
  blockPage,
  botCheck,
  documentText,
  loadFailure,
  pageText,
  refusalNote,
  jsonPage,
  reportedUrl,
} from '../src/engine.js';
import { ENGINES } from '../src/search.js';
import { EMPTY_PDF, TEXT_PDF } from './pdf-fixtures.js';

// A controller that serves scripted pages by URL. A page may be a function
// of how often it was asked, for pages that change while they are polled.
function fakeController(pages) {
  const calls = [];
  let tabs = 0;
  const location = new Map(),
    asked = new Map();
  const pageAt = (key) => {
    const url = location.get(key);
    const page = pages(url);
    if (typeof page !== 'function') return page;
    asked.set(url, (asked.get(url) ?? 0) + 1);
    return page(asked.get(url));
  };
  return {
    calls,
    run: async (args, session) => {
      calls.push([session, args.action, args.url ?? args.tabId]);
      const key = `${session}|${args.tabId}`;
      switch (args.action) {
        case 'open': {
          const tabId = `t${++tabs}`;
          location.set(`${session}|${tabId}`, args.url);
          return { tabId };
        }
        case 'navigate': {
          const failure = pages(args.url).navigateError;
          if (failure) throw new Error(failure);
          location.set(key, args.url);
          return { navigated: true };
        }
        case 'list':
          return [...location].flatMap(([k, url]) =>
            k.startsWith(`${session}|`)
              ? [{ tabId: k.split('|')[1], loadError: pages(url).loadError }]
              : [],
          );
        case 'extract': {
          const page = pageAt(key);
          if (args.expression.includes('performance'))
            return {
              ready: page.ready ?? true,
              url: page.finalUrl ?? location.get(key),
              contentType: page.contentType ?? 'text/html',
              status: page.status ?? 200,
            };
          if (args.expression.includes('document.scripts'))
            return page.look ?? { title: '', chars: 9000, scripts: 2 };
          if (args.expression.includes('pageMarkdown')) {
            if (page.markdown) return page.markdown;
            throw new Error('no markdown');
          }
          // A feed: page.scroll() is told of each scroll to the end, and
          // page.height is what the page measures afterwards.
          if (args.expression.includes('scrollTo(')) {
            const height = page.height ?? 1000;
            page.scroll?.();
            return { height, screen: 800 };
          }
          if (args.expression.includes('scrollHeight'))
            return page.height ?? 1000;
          if (page.throws) throw new Error(page.throws);
          return { results: page.results ?? [], loading: false };
        }
        // Where a result link leads: page.leads of the link's own page.
        case 'follow':
          return { url: pages(args.url).leads ?? null };
        case 'read':
          return pages(location.get(key)).read;
        case 'logs':
          return { requests: pages(location.get(key)).requests?.() ?? [] };
        case 'wait':
          return { matched: true };
        case 'close':
          return { closed: args.tabId };
      }
    },
  };
}
const HIT = [{ url: 'https://r.test/', title: 'R' }];
const quick = { idleMs: 10, emptyMs: 5, resultsMs: 50, followGapMs: 1 };

test('search falls through engines until one has results', async () => {
  const controller = fakeController((url) =>
    url.includes('startpage.com') || url.includes('bing.com')
      ? { throws: 'blocked' }
      : url.includes('duckduckgo.com')
        ? { results: [] }
        : { results: HIT },
  );
  const engine = new WebEngine(controller, quick);
  const result = await engine.search({ query: 'x', maxResults: 5 });
  assert.deepEqual(result, { sources: HIT, truncated: false });
  assert.ok(controller.calls.some(([, , url]) => /brave/.test(url ?? '')));
  // Pages belong to the engine, never to a chat.
  assert.ok(controller.calls.every(([session]) => session.startsWith(ENGINE)));
  await engine.dispose();
});

test('a query with no results is an answer, so the other queries survive', async () => {
  const engine = new WebEngine(
    fakeController(() => ({ results: [] })),
    quick,
  );
  const result = await engine.search({ query: 'zxqv' });
  assert.deepEqual(result.sources, []);
  assert.match(
    result.content,
    /^No results for "zxqv" \(startpage: no results; bing: no results; duckduckgo: no results; brave: no results; google: no results\)/,
  );
  // Nothing found anywhere says nothing against an engine.
  assert.equal(engine.resting.size, 0);
  await engine.dispose();
});

test('search fails only when no engine could be reached', async () => {
  const engine = new WebEngine(
    fakeController(() => ({ navigateError: 'x' })),
    quick,
  );
  engine.load = async () => {
    throw new Error('Browser unavailable');
  };
  await assert.rejects(
    engine.search({ query: 'x' }),
    /^Error: Search failed \(startpage: Browser unavailable; bing: /,
  );
  await engine.dispose();
});

test('a blocked engine is not waited for, and is asked last for a while', async () => {
  const controller = fakeController((url) =>
    url.includes('startpage.com')
      ? { finalUrl: 'https://www.startpage.com/sp/captcha', status: 429 }
      : { results: HIT },
  );
  // A long wait for results would show: the block page must not be polled.
  const engine = new WebEngine(controller, { idleMs: 10, emptyMs: 60_000 });
  const first = await engine.search({ query: 'a' });
  assert.deepEqual(first.sources, HIT);
  assert.deepEqual(
    engine.engines().map((e) => e.id),
    ['bing', 'duckduckgo', 'brave', 'google', 'startpage'],
  );
  controller.calls.length = 0;
  await engine.search({ query: 'b' });
  assert.ok(!controller.calls.some(([, , url]) => /startpage/.test(url ?? '')));
  // Once the rest is over it leads again.
  assert.equal(engine.engines(Date.now() + 16 * 60_000)[0].id, 'startpage');
  await engine.dispose();
});

test('an engine that keeps finding nothing where the next one does, rests', async () => {
  const controller = fakeController((url) =>
    url.includes('startpage.com') ? { results: [] } : { results: HIT },
  );
  const engine = new WebEngine(controller, quick);
  await engine.search({ query: 'a' });
  assert.equal(engine.engines()[0].id, 'startpage', 'once can be the query');
  await engine.search({ query: 'b' });
  assert.equal(engine.engines().at(-1).id, 'startpage');
  await engine.dispose();
});

// Results by engine host: how many pages, or the addresses themselves.
const answers = (byHost) =>
  fakeController((url) => {
    const host = Object.keys(byHost).find((h) => url.includes(h));
    const found = byHost[host] ?? [];
    if (!Array.isArray(found)) return found;
    return { results: found.map((u) => ({ url: u, title: u })) };
  });
const numbered = (name, n) =>
  Array.from({ length: n }, (_, i) => `https://${name}.test/${i}`);
const asked = (controller) => [
  ...new Set(
    controller.calls
      .map(
        ([, , url]) =>
          /(startpage|bing|duckduckgo|brave|google)\.com/.exec(url ?? '')?.[1],
      )
      .filter(Boolean),
  ),
];
const urls = ({ sources }) => sources.map((s) => s.url);

test('a thin result is topped up by the next engines, without duplicates', async () => {
  const controller = answers({
    'startpage.com': ['https://a.test/x', 'https://b.test/'],
    'bing.com': [
      'https://www.a.test/x/',
      'https://c.test/',
      'https://b.test/#s',
    ],
    'duckduckgo.com': [...numbered('d', 9), 'https://c.test/'],
    'brave.com': numbered('never', 3),
  });
  const engine = new WebEngine(controller, quick);
  const result = await engine.search({ query: 'rare', maxResults: 10 });
  assert.deepEqual(urls(result), [
    'https://a.test/x',
    'https://b.test/',
    'https://c.test/',
    ...numbered('d', 7),
  ]);
  assert.deepEqual(asked(controller), ['startpage', 'bing', 'duckduckgo']);
  await engine.dispose();
});

test('enough results end the search at that engine', async () => {
  const controller = answers({
    'startpage.com': numbered('s', 5),
    'bing.com': numbered('b', 6),
  });
  const engine = new WebEngine(controller, quick);
  assert.equal((await engine.search({ query: 'x' })).sources.length, 5);
  assert.deepEqual(asked(controller), ['startpage']);
  // Asked for fewer than that, a thin result is what was asked for.
  controller.calls.length = 0;
  await engine.search({ query: 'x', maxResults: 3 });
  assert.deepEqual(asked(controller), ['startpage']);
  await engine.dispose();
});

test('only the first engines of the order top up, and none that rests', async () => {
  const controller = answers({
    'startpage.com': numbered('s', 2),
    'google.com': numbered('g', 1),
    'bing.com': numbered('b', 1),
    'duckduckgo.com': numbered('d', 1),
  });
  const engine = new WebEngine(controller, {
    ...quick,
    order: () => ['startpage', 'google', 'bing'],
  });
  await engine.search({ query: 'x' });
  assert.deepEqual(asked(controller), ['startpage', 'google', 'bing']);
  controller.calls.length = 0;
  engine.rest('google', 60_000);
  const result = await engine.search({ query: 'x' });
  assert.deepEqual(asked(controller), ['startpage', 'bing']);
  assert.equal(result.sources.length, 3);
  await engine.dispose();
});

test('a top-up that fails, is blocked or takes long leaves the result as it is', async () => {
  const thin = numbered('s', 2);
  const run = async (bing, options) => {
    const controller = answers({ 'startpage.com': thin, 'bing.com': bing });
    const engine = new WebEngine(controller, { ...quick, ...options });
    const result = await engine.search({ query: 'x' });
    assert.deepEqual(urls(result), thin);
    assert.equal(result.content, undefined);
    await engine.dispose();
    return { engine, controller };
  };
  await run({ navigateError: 'x', results: [] });
  const { engine } = await run({
    finalUrl: 'https://www.bing.com/captcha',
    status: 429,
  });
  assert.ok(engine.isResting({ id: 'bing' }), 'a block page still counts');
  // Too little time left to ask another engine.
  const { controller } = await run(numbered('b', 9), { topUpMs: 0 });
  assert.deepEqual(asked(controller), ['startpage']);
});

test('a top-up leaves out links that still hide where they lead', async () => {
  const link = (n) => `https://www.google.com/goto?url=${n}`;
  const controller = fakeController((url) =>
    url.includes('startpage.com')
      ? { results: HIT }
      : url === link(1)
        ? { leads: 'https://real.test/' }
        : url.includes('google.com/search')
          ? { results: [1, 2].map((n) => ({ url: link(n), title: `${n}` })) }
          : {},
  );
  const engine = new WebEngine(controller, {
    ...quick,
    order: () => ['startpage', 'google'],
  });
  assert.deepEqual(urls(await engine.search({ query: 'x' })), [
    'https://r.test/',
    'https://real.test/',
  ]);
  await engine.dispose();
});

// Only the named engine has results: redirect links, each leading to `leads`.
const redirects = (host, links) =>
  fakeController((url) =>
    links[url] !== undefined
      ? { leads: links[url] }
      : {
          results: url.includes(`${host}/search`)
            ? Object.keys(links).map((link, i) => ({
                url: link,
                title: `${i}`,
              }))
            : [],
        },
  );
const follows = (controller) =>
  controller.calls.filter(([, action]) => action === 'follow').length;

// As if the engines before it had nothing.
const only = (controller, id, options) => {
  const engine = new WebEngine(controller, { ...quick, ...options });
  engine.engines = () => ENGINES.filter((e) => e.id === id);
  return engine;
};

test('results that are redirects come with the address they lead to', async () => {
  const brave = (n) => `https://search.brave.com/go/v1#${n}`;
  const controller = redirects('search.brave.com', {
    [brave(1)]: 'https://a.test/x?y=1',
    [brave(2)]: 'https://b.test/',
    [brave(3)]: 'https://a.test/x?y=1',
    [brave(4)]: 'https://c.test/',
  });
  const engine = only(controller, 'brave');
  const { sources } = await engine.search({ query: 'x' });
  // The third leads where the first does.
  assert.deepEqual(sources, [
    { url: 'https://a.test/x?y=1', title: '0' },
    { url: 'https://b.test/', title: '1' },
    { url: 'https://c.test/', title: '3' },
  ]);
  assert.equal(engine.refused.size, 0);
  await engine.dispose();
});

test('links are opened with a pause between them, shared by all searches', async () => {
  const link = (n) => `https://www.google.com/goto?url=${n}`;
  const controller = redirects('google.com', {
    [link(1)]: 'https://r1.test/',
    [link(2)]: 'https://r2.test/',
  });
  const opened = [];
  const run = controller.run;
  controller.run = (args, session) => {
    if (args.action === 'follow') opened.push([Date.now(), args.url]);
    return run(args, session);
  };
  const engine = only(controller, 'google', { followGapMs: 200 });
  const found = await Promise.all(
    ['a', 'b'].map((query) => engine.search({ query })),
  );
  for (const { sources } of found)
    assert.deepEqual(
      sources.map((s) => s.url),
      ['https://r1.test/', 'https://r2.test/'],
    );
  // Timers are off by some milliseconds, on Windows by up to 16.
  for (let i = 1; i < opened.length; i++)
    assert.ok(opened[i][0] - opened[i - 1][0] >= 150, `${opened}`);
  // Both searches get their first result before either gets its second.
  assert.deepEqual(
    opened.map(([, url]) => url),
    [link(1), link(1), link(2), link(2)],
  );
  await engine.dispose();
});

test('links there is no time for stay redirects', async () => {
  const link = (n) => `https://www.google.com/goto?url=${n}`;
  const controller = redirects('google.com', {
    [link(1)]: 'https://r1.test/',
    [link(2)]: 'https://r2.test/',
  });
  const engine = only(controller, 'google', { followGapMs: 60_000 });
  const { sources } = await engine.search({ query: 'x' });
  assert.deepEqual(
    sources.map((s) => s.url),
    ['https://r1.test/', link(2)],
  );
  assert.equal(engine.refused.size, 0, 'the engine did nothing wrong');
  await engine.dispose();
});

test('an engine that answers a link with a check is left alone for a while', async () => {
  const link = (n) => `https://www.google.com/goto?url=${n}`;
  for (const check of [null, 'https://www.google.com/sorry/index?q=x']) {
    const controller = redirects('google.com', {
      [link(1)]: 'https://r1.test/',
      [link(2)]: check,
      [link(3)]: 'https://r3.test/',
    });
    const engine = only(controller, 'google');
    const { sources } = await engine.search({ query: 'x' });
    assert.deepEqual(
      sources.map((s) => s.url),
      ['https://r1.test/', link(2), link(3)],
    );
    assert.equal(follows(controller), 2, 'stops at the check');
    // The next search does not ask again, and still has its results.
    assert.equal((await engine.search({ query: 'y' })).sources.length, 3);
    assert.equal(follows(controller), 2);
    await engine.dispose();
  }
});

test('queries that get no page in time say so instead of failing', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const controller = fakeController(() => ({ results: HIT }));
  const engine = new WebEngine(controller, { pool: 1, searchMs: 2600 });
  const results = engine.results.bind(engine);
  engine.results = async (...args) => (await gate, results(...args));
  const [first, second] = await Promise.all([
    engine.search({ query: 'a' }),
    engine.search({ query: 'b' }).finally(release),
  ]);
  assert.deepEqual(first.sources, HIT);
  assert.deepEqual(second.sources, []);
  assert.match(second.content, /^"b" was not searched: the browser was busy/);
  await engine.dispose();
});

test('block pages are told by status and address, never by the query', () => {
  const at = (url, status = 200) => blockPage({ url, status });
  assert.ok(at('https://www.google.com/sorry/index?continue=x'));
  assert.ok(at('https://consent.google.com/m?continue=x'));
  assert.ok(at('https://www.bing.com/search?q=x', 429));
  assert.ok(at('https://search.brave.com/captcha'));
  assert.ok(!at('https://www.google.com/search?q=captcha+challenge+sorry'));
  assert.ok(!at('https://html.duckduckgo.com/html/?q=x'));
});

test('fetch returns the rendered page with its final URL and status', async () => {
  const controller = fakeController(() => ({
    finalUrl: 'https://docs.rs/x',
    status: 203,
    read: {
      title: 'Docs',
      url: 'https://docs.rs/x',
      text: 'Body',
      elements: [{ kind: 'link', label: 'Next', href: '/y' }],
    },
  }));
  const engine = new WebEngine(controller);
  const result = await engine.fetch({
    url: 'https://search.brave.com/go/v1#t',
  });
  assert.deepEqual(result, {
    url: 'https://docs.rs/x',
    statusCode: 203,
    body: {
      kind: 'text',
      content:
        '# Docs\nhttps://docs.rs/x\n\nBody\n\nLinks:\n- Next → https://docs.rs/y',
    },
    truncated: false,
  });
  await engine.dispose();
});

test('fetch reads PDFs through the page and keeps scanned ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pdf-'));
  try {
    for (const [file, expect] of [
      [TEXT_PDF, /## Page 1\nHello PDF/],
      [EMPTY_PDF, /no text layer[\s\S]*saved at .*web-fetch.*\.pdf/],
    ]) {
      const controller = fakeController(() => ({
        contentType: 'application/pdf',
      }));
      controller.stateDir = dir;
      const run = controller.run;
      controller.run = async (args, session) => {
        if (args.action !== 'download') return run(args, session);
        const path = join(dir, `${Math.random()}.pdf`);
        await writeFile(path, file);
        return { path };
      };
      const engine = new WebEngine(controller);
      const result = await engine.fetch({ url: 'https://x.test/paper.pdf' });
      assert.match(result.body.content, expect);
      await engine.dispose();
    }
    // Only the scanned PDF is kept.
    assert.deepEqual(await readdir(dir), ['downloads']);
    const kept = await readdir(join(dir, 'downloads', 'web-fetch'));
    assert.equal(kept.length, 1);
    assert.match(kept[0], /^paper-.+\.pdf$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reading on in a PDF does not download it again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pdf-'));
  try {
    const controller = fakeController(() => ({
      contentType: 'application/pdf',
    }));
    controller.stateDir = dir;
    const run = controller.run;
    let downloads = 0;
    controller.run = async (args, session, signal) => {
      if (args.action !== 'download') return run(args, session);
      downloads++;
      // The download is given a time limit of its own.
      assert.ok(signal instanceof AbortSignal);
      const path = join(dir, `${downloads}.pdf`);
      await writeFile(path, TEXT_PDF);
      return { path };
    };
    const engine = new WebEngine(controller);
    const url = 'https://x.test/paper.pdf';
    const first = await engine.fetch({ url });
    const again = await engine.fetch({ url: `${url}#page=2` });
    assert.equal(downloads, 1);
    assert.match(first.body.content, /## Page 1\nHello PDF world$/);
    assert.equal(again.url, `${url}#page=2`);
    assert.match(again.body.content, /This PDF has no page 2: it ends at 1/);
    // Another PDF is read afresh.
    await engine.fetch({ url: 'https://x.test/other.pdf' });
    assert.equal(downloads, 2);
    await engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the pool reuses pages and queues work beyond its size', async () => {
  const controller = fakeController(() => ({
    read: { title: 'T', url: 'https://x.test/', text: '', elements: [] },
  }));
  const engine = new WebEngine(controller, { pool: 1 });
  await Promise.all([
    engine.fetch({ url: 'https://a.test/' }),
    engine.fetch({ url: 'https://b.test/' }),
  ]);
  const actions = controller.calls.map(([, action]) => action);
  assert.equal(actions.filter((a) => a === 'open').length, 1);
  assert.equal(actions.filter((a) => a === 'navigate').length, 1);
  await engine.dispose();
  assert.equal(controller.calls.at(-1)[1], 'close');
});

test('page text resolves links and notes truncation', () => {
  const text = pageText({
    title: '',
    url: 'https://x.test/a/',
    text: ' Hello ',
    elements: [
      { kind: 'link', href: 'b' },
      { kind: 'link', href: 'b' },
      { kind: 'link', href: 'mailto:x@y' },
      { kind: 'button', label: 'Go' },
    ],
    next: '10,0',
  });
  assert.match(text, /^# \(untitled\)\nhttps:\/\/x.test\/a\/\n\nHello/);
  assert.equal(text.match(/https:\/\/x.test\/a\/b/g).length, 1);
  assert.doesNotMatch(text, /mailto/);
  assert.match(text, /The page continues/);
});

test('bot-check parameters do not leak into the reported URL', () => {
  const reddit = 'https://www.reddit.com/r/popular/';
  assert.equal(
    reportedUrl(reddit, `${reddit}?solution=ab&js_challenge=1`),
    reddit,
  );
  // Redirects and requested queries keep the final URL.
  assert.equal(
    reportedUrl('https://search.brave.com/go/v1#t', 'https://docs.rs/x'),
    'https://docs.rs/x',
  );
  assert.equal(
    reportedUrl('https://x.test/?a=1', 'https://x.test/?a=1&b=2'),
    'https://x.test/?a=1&b=2',
  );
});

test('a refused .json address is answered with the page it belongs to', async () => {
  const markdown = (url, text) => ({
    url,
    title: 'Popular',
    text,
    sections: [],
  });
  const asked = [];
  const pages = (url) => {
    asked.push(url);
    return url.includes('.json')
      ? { status: 403, markdown: markdown(url, 'Blocked. '.repeat(80)) }
      : url.includes('gone')
        ? { status: 403, markdown: markdown(url, 'Blocked too. '.repeat(80)) }
        : { markdown: markdown(url, 'Post list. '.repeat(80)) };
  };
  const engine = new WebEngine(fakeController(pages));
  const result = await engine.fetch({
    url: 'https://www.example.com/r/popular.json?limit=15',
  });
  assert.equal(result.url, 'https://www.example.com/r/popular');
  assert.equal(result.statusCode, 200);
  assert.match(
    result.body.content,
    /^\[https:\/\/www\.example\.com\/r\/popular\.json\?limit=15 was refused \(HTTP 403\), so this is the regular page it belongs to\.\]\n\n# Popular\nhttps:\/\/www\.example\.com\/r\/popular\n\nPost list\./,
  );
  // The page is refused as well: the first answer stands, with its advice.
  const refused = await engine.fetch({ url: 'https://x.test/gone.json' });
  assert.equal(refused.statusCode, 403);
  assert.match(
    refused.body.content,
    /^\[HTTP 403: the site refused this address\. Try the regular page instead, such as https:\/\/x\.test\/gone\]/,
  );
  // A guess that is not there (404) is no better either.
  const missing = (url) =>
    url.endsWith('.rss')
      ? { status: 429, markdown: markdown(url, 'Slow down. '.repeat(80)) }
      : { status: 404, markdown: markdown(url, 'Not found. '.repeat(80)) };
  const second = new WebEngine(fakeController(missing));
  const limited = await second.fetch({ url: 'https://x.test/r/all/.rss' });
  assert.equal(limited.statusCode, 429);
  assert.match(limited.body.content, /Slow down\./);
  await second.dispose();
  // Any other refused address is not guessed at.
  asked.length = 0;
  const other = await engine.fetch({ url: 'https://x.test/gone' });
  assert.equal(other.statusCode, 403);
  assert.equal(new Set(asked).size, 1);
  await engine.dispose();
});

test('data addresses name the page they belong to', () => {
  const page = (url) => jsonPage(url);
  assert.equal(
    page('https://www.reddit.com/r/popular.json?limit=15'),
    'https://www.reddit.com/r/popular',
  );
  assert.equal(page('https://x.test/r/all/.json'), 'https://x.test/r/all');
  assert.equal(page('https://x.test/r/all/.rss?t=1'), 'https://x.test/r/all');
  assert.equal(page('https://x.test/blog.atom'), 'https://x.test/blog');
  assert.equal(page('https://x.test/.json'), 'https://x.test/');
  // No page can be told from these addresses.
  for (const url of [
    'https://x.test/feed.xml',
    'https://api.x.test/v1/items',
    'https://x.test/data/json',
    'https://x.test/a.jsonl',
    'not a url',
  ])
    assert.equal(page(url), '', url);
});

test('refused API and .json addresses point to the regular page', () => {
  for (const url of [
    'https://www.example.com/r/popular/hot.json?limit=15',
    'https://api.example.com/r/popular/hot?limit=15',
  ])
    assert.match(
      refusalNote(403, url),
      /instead, such as https:\/\/www\.example\.com\/r\/popular\/hot\]/,
    );
  assert.match(
    refusalNote(429, 'https://x.test/a'),
    /page a person would open/,
  );
  assert.equal(refusalNote(200, 'https://x.test/a.json'), '');
  assert.equal(refusalNote(404, 'https://x.test/a.json'), '');
});

test('fetch returns the page as Markdown, with how to read on', async () => {
  const markdown = {
    url: 'https://x.test/guide',
    title: 'Guide',
    text: `## Install\n\n${'Run it. '.repeat(80)}`,
    truncated: true,
    sections: [
      {
        title: 'Install',
        address: 'https://x.test/guide#install',
        partial: true,
      },
      { title: 'Usage', address: 'https://x.test/guide#usage' },
      { title: 'No anchor', address: '' },
    ],
    lean: true,
    frames: 0,
    published: '2024-03-01',
    modified: '2024-03-01',
    author: 'Ada L.',
  };
  const engine = new WebEngine(fakeController(() => ({ markdown })));
  const result = await engine.fetch({ url: 'https://x.test/guide' });
  assert.equal(result.truncated, true);
  assert.equal(
    result.body.content,
    [
      '# Guide',
      'https://x.test/guide',
      'Published: 2024-03-01 · By: Ada L.',
      '',
      markdown.text,
      '',
      '[The page continues past what web_fetch returns. To read on, fetch one of these section addresses:]',
      '- Install (cut off part-way) → https://x.test/guide#install',
      '- Usage → https://x.test/guide#usage',
      '',
      '[Link addresses inside paragraphs were left out to fit more of the page.]',
    ].join('\n'),
  );
  // No section can be fetched: the browser tool reads the rest.
  assert.match(
    documentText({ ...markdown, sections: [], lean: false }),
    /open it with the browser tool and use find, or read\.\]$/,
  );
  await engine.dispose();
});

test('fetch falls back to the plain read when Markdown says little', async () => {
  const read = {
    title: 'App',
    url: 'https://x.test/app',
    text: 'Frame text. '.repeat(300),
    elements: [],
  };
  const thin = { url: read.url, title: 'App', text: 'Loading', sections: [] };
  for (const [markdown, expected] of [
    [thin, /Frame text\. Frame text\./],
    // A page that is simply short stays as it is.
    [
      { ...thin, text: 'x'.repeat(520) },
      /^# App\nhttps:\/\/x\.test\/app\n\nx{520}$/,
    ],
    // Content in a frame from another site: the read covers frames.
    [{ ...thin, text: 'y'.repeat(520), frames: 1 }, /Frame text\./],
    // A short section the address named is the answer, not the whole page.
    [
      { ...thin, text: '## Usage\n\nShort.', fromSection: true },
      /^# App\nhttps:\/\/x\.test\/app\n\n## Usage\n\nShort\.$/,
    ],
  ]) {
    const engine = new WebEngine(fakeController(() => ({ markdown, read })));
    const result = await engine.fetch({ url: read.url });
    assert.match(result.body.content, expected);
    await engine.dispose();
  }
});

// A feed as a browser shows it: a few entries, more after each scroll to its
// end, and (as Reddit does) the early ones dropped once scrolled far past.
function feedPage({ batches, drops = Infinity, loads = true }) {
  let scrolls = 0;
  const entries = (from, to) =>
    Array.from(
      { length: to - from },
      (_, i) => `## Post ${from + i + 1}\n\n${'text '.repeat(60)}`,
    ).join('\n\n');
  const shown = () => Math.min(scrolls, batches);
  return {
    scrolls: () => scrolls,
    page: {
      get markdown() {
        const from = shown() >= drops ? shown() * 10 : 0;
        return {
          url: 'https://feed.test/',
          title: 'Feed',
          feed: true,
          text: entries(from, 5 + shown() * 10),
          sections: [],
        };
      },
      get height() {
        return 2000 + (loads ? shown() * 9000 : 0);
      },
      scroll: () => scrolls++,
      requests: () =>
        loads ? [{ type: 'fetch', url: 'https://feed.test/more' }] : [],
    },
  };
}
const growing = { growStepMs: 2, growWaitMs: 60, growAskMs: 20 };

test('a feed that comes back short is scrolled for more entries', async () => {
  const feed = feedPage({ batches: 9 });
  const engine = new WebEngine(
    fakeController(() => feed.page),
    growing,
  );
  const result = await engine.fetch({ url: 'https://feed.test/' });
  // 5 entries at first and 10 more per scroll: three scrolls at most.
  assert.match(result.body.content, /## Post 1\n/);
  assert.match(result.body.content, /## Post 35\n/);
  assert.doesNotMatch(result.body.content, /## Post 36\n/);
  assert.equal(feed.scrolls(), 3);
  assert.match(
    result.body.content,
    /\[This list loads more entries as the page is scrolled[^\]]+browser tool, scroll and read\.\]$/,
  );
  await engine.dispose();
});

test('a feed keeps its longest reading, and one with no more is left quickly', async () => {
  // The third scroll drops the early entries: the reading before it is kept.
  const dropping = feedPage({ batches: 9, drops: 2 });
  let engine = new WebEngine(
    fakeController(() => dropping.page),
    growing,
  );
  let result = await engine.fetch({ url: 'https://feed.test/' });
  assert.match(result.body.content, /## Post 1\n/);
  assert.match(result.body.content, /## Post 15\n/);
  assert.doesNotMatch(result.body.content, /## Post 16\n/);
  await engine.dispose();
  // Nothing starts loading after the scroll: one try, no note, no long wait.
  const still = feedPage({ batches: 0, loads: false });
  engine = new WebEngine(
    fakeController(() => still.page),
    growing,
  );
  const started = Date.now();
  result = await engine.fetch({ url: 'https://feed.test/' });
  assert.equal(still.scrolls(), 1);
  assert.ok(Date.now() - started < 50 + 1000, 'left after the short wait');
  assert.match(result.body.content, /## Post 5\n/);
  assert.doesNotMatch(result.body.content, /loads more entries/);
  await engine.dispose();
  // An ordinary page, or a long feed, is not scrolled at all.
  for (const markdown of [
    { url: 'https://x.test/', title: 'Page', text: 'x'.repeat(900) },
    {
      url: 'https://x.test/',
      title: 'Long',
      feed: true,
      text: 'x'.repeat(7000),
    },
  ]) {
    let scrolled = 0;
    engine = new WebEngine(
      fakeController(() => ({ markdown, scroll: () => scrolled++ })),
      growing,
    );
    await engine.fetch({ url: 'https://x.test/' });
    assert.equal(scrolled, 0);
    await engine.dispose();
  }
});

test('fetch waits for a bot check that passes by itself', async () => {
  const check = { title: 'Just a moment...', chars: 80, scripts: 3 };
  const markdown = {
    url: 'https://x.test/',
    title: 'Real page',
    text: 'Content. '.repeat(100),
    sections: [],
  };
  // The check answers the first polls, then the page loads. Its address
  // carries what the check added: the page is headed by the one asked for.
  const passing = fakeController(
    () => (n) =>
      n <= 4
        ? { status: 403, look: check, markdown }
        : {
            status: 200,
            finalUrl: 'https://x.test/?solution=ab&js_challenge=1',
            markdown: { ...markdown, url: 'https://x.test/?solution=ab' },
          },
  );
  const engine = new WebEngine(passing, { checkMs: 5000 });
  const result = await engine.fetch({ url: 'https://x.test/' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.url, 'https://x.test/');
  assert.match(result.body.content, /^# Real page\nhttps:\/\/x\.test\/\n/);
  await engine.dispose();
  // One that needs a person is returned with what to do about it.
  const stuck = new WebEngine(
    fakeController(() => ({ status: 403, look: check, markdown })),
    { checkMs: 30 },
  );
  const blocked = await stuck.fetch({ url: 'https://x.test/' });
  assert.equal(blocked.statusCode, 403);
  assert.match(
    blocked.body.content,
    /^\[This site showed a bot check that did not pass by itself[^\]]+background:false[^\]]+\]\n\n# Real page/,
  );
  await stuck.dispose();
});

test('a bot check is a near-empty scripted page, not any refusal', () => {
  const html = (status) => ({ status, contentType: 'text/html' });
  const tiny = { title: '', chars: 120, scripts: 2 };
  assert.ok(botCheck(html(403), tiny));
  assert.ok(botCheck(html(503), tiny));
  assert.ok(botCheck(html(200), { ...tiny, title: 'Just a moment...' }));
  assert.ok(
    botCheck(html(200), { ...tiny, title: "Making sure you're not a bot!" }),
  );
  assert.ok(botCheck(html(200), { ...tiny, chars: 40, refresh: true }));
  // A search engine's redirect that has not led anywhere yet.
  const google = { ...html(200), url: 'https://www.google.com/goto?url=x' };
  assert.ok(botCheck(google, { ...tiny, title: 'Google' }));
  // A plain error page, a real page, an API answer.
  assert.ok(!botCheck(html(403), { ...tiny, scripts: 0 }));
  assert.ok(!botCheck(html(403), { ...tiny, chars: 9000 }));
  assert.ok(!botCheck(html(200), tiny));
  assert.ok(!botCheck({ status: 403, contentType: 'application/json' }, tiny));
  assert.ok(!botCheck(html(403), null));
});

test('a check that passes at the last moment leaves no warning', async () => {
  const link = 'https://www.google.com/goto?url=x';
  const markdown = {
    title: 'Basil',
    url: 'https://r.test/',
    text: 'How to store basil. '.repeat(40),
  };
  // Asked twice before the time for the check is up, and again afterwards.
  const pages = (passes) => () => (n) =>
    passes && n > 2
      ? { finalUrl: 'https://r.test/', markdown }
      : { look: { title: 'Google', chars: 90, scripts: 2 }, markdown };
  for (const passes of [true, false]) {
    const engine = new WebEngine(fakeController(pages(passes)), {
      ...quick,
      checkMs: 0,
    });
    const { url, body } = await engine.fetch({ url: link });
    assert.equal(url, passes ? 'https://r.test/' : link);
    assert.equal(/showed a bot check/.test(body.content), !passes);
    await engine.dispose();
  }
});

test('an address that is a download fails at once, and says what to do', async () => {
  // A new tab stays blank when its first load is a download.
  const controller = fakeController(() => ({
    ready: false,
    finalUrl: 'about:blank',
    loadError: "ERR_ABORTED (-3) loading 'https://x.test/file.zip'",
  }));
  const engine = new WebEngine(controller);
  const started = Date.now();
  await assert.rejects(
    engine.fetch({ url: 'https://x.test/file.zip' }),
    /file\.zip did not open as a page: it is most likely a file download\. To save the file, use the browser tool's download action\./,
  );
  assert.ok(Date.now() - started < 3000, 'not the 15 second load wait');
  await engine.dispose();
});

test('a PDF sent as a download is read through a page of its site', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pdf-'));
  try {
    const aborted = {
      ready: false,
      finalUrl: 'about:blank',
      loadError: 'ERR_ABORTED (-3)',
      // What a page that is already open reports for the same address.
      navigateError: 'net::ERR_ABORTED',
    };
    const controller = fakeController((url) =>
      /\.(pdf|zip)$/.test(url) ? aborted : {},
    );
    controller.stateDir = dir;
    const run = controller.run;
    const downloaded = [];
    controller.run = async (args, session) => {
      if (args.action !== 'download') return run(args, session);
      downloaded.push(args.url);
      const path = join(dir, `${downloaded.length}.pdf`);
      // The second address only looks like a PDF.
      await writeFile(path, downloaded.length === 1 ? TEXT_PDF : 'not a PDF');
      return { path };
    };
    const engine = new WebEngine(controller, { pool: 1 });
    const url = 'https://files.test/docs/report.pdf';
    const result = await engine.fetch({ url });
    assert.deepEqual(downloaded, [url]);
    assert.equal(result.url, url);
    assert.match(
      result.body.content,
      /^# PDF \(1 page\)[\s\S]*Hello PDF world$/,
    );
    // Fetched from a page of the same site, which may read it.
    assert.ok(
      controller.calls.some(
        ([, action, to]) =>
          action === 'navigate' && to === 'https://files.test/',
      ),
    );
    await assert.rejects(
      engine.fetch({ url: 'https://files.test/docs/fake.pdf' }),
      /most likely a file download/,
    );
    // Other downloads are not fetched to find out what they are.
    await assert.rejects(
      engine.fetch({ url: 'https://files.test/big.zip' }),
      /most likely a file download/,
    );
    assert.equal(downloaded.length, 2);
    await engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('load failures name the reason', async () => {
  assert.match(
    loadFailure('https://x.test/', 'net::ERR_NAME_NOT_RESOLVED').message,
    /^Could not load https:\/\/x\.test\/ \(ERR_NAME_NOT_RESOLVED\)$/,
  );
  assert.equal(
    loadFailure('https://x.test/').message,
    'Could not load https://x.test/',
  );
  // A reused page reports a failed navigation itself.
  const controller = fakeController((url) =>
    url.includes('gone')
      ? { navigateError: 'net::ERR_CONNECTION_REFUSED' }
      : { read: { title: 'T', url, text: '', elements: [] } },
  );
  const engine = new WebEngine(controller, { pool: 1 });
  await engine.fetch({ url: 'https://ok.test/' });
  await assert.rejects(
    engine.fetch({ url: 'https://gone.test/' }),
    /^Error: Could not load https:\/\/gone\.test\/ \(ERR_CONNECTION_REFUSED\)$/,
  );
  // Chromium's error page is a failure, not a page with status 200.
  const errorPage = new WebEngine(
    fakeController(() => ({
      finalUrl: 'chrome-error://chromewebdata/',
      loadError: 'ERR_NAME_NOT_RESOLVED (-105)',
    })),
  );
  await assert.rejects(
    errorPage.fetch({ url: 'https://nowhere.test/' }),
    /Could not load https:\/\/nowhere\.test\/ \(ERR_NAME_NOT_RESOLVED\)/,
  );
  await engine.dispose();
  await errorPage.dispose();
});
