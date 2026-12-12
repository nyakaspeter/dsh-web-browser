import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENGINE,
  WebEngine,
  pageText,
  refusalNote,
  reportedUrl,
} from '../src/engine.js';
import { EMPTY_PDF, TEXT_PDF } from './pdf-fixtures.js';

// A controller that serves scripted pages by URL.
function fakeController(pages) {
  const calls = [];
  let tabs = 0;
  const location = new Map();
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
        case 'navigate':
          location.set(key, args.url);
          return { navigated: true };
        case 'extract': {
          const page = pages(location.get(key));
          if (args.expression.includes('performance'))
            return {
              ready: true,
              url: page.finalUrl ?? location.get(key),
              contentType: page.contentType ?? 'text/html',
              status: page.status ?? 200,
            };
          if (page.throws) throw new Error(page.throws);
          return { results: page.results ?? [], loading: false };
        }
        case 'read':
          return pages(location.get(key)).read;
        case 'wait':
          return { matched: true };
        case 'close':
          return { closed: args.tabId };
      }
    },
  };
}

test('search falls through engines until one has results', async () => {
  const controller = fakeController((url) =>
    url.includes('bing.com')
      ? { throws: 'blocked' }
      : url.includes('brave.com')
        ? { results: [] }
        : { results: [{ url: 'https://r.test/', title: 'R' }] },
  );
  const engine = new WebEngine(controller, { idleMs: 10 });
  const result = await engine.search({ query: 'x', maxResults: 5 });
  assert.deepEqual(result, {
    sources: [{ url: 'https://r.test/', title: 'R' }],
    truncated: false,
  });
  // Pages belong to the engine, never to a chat.
  assert.ok(controller.calls.every(([session]) => session.startsWith(ENGINE)));
  await engine.dispose();
});

test('search reports every engine when none has results', async () => {
  const engine = new WebEngine(fakeController(() => ({ results: [] })));
  await assert.rejects(
    engine.search({ query: 'x' }),
    /bing: no results; brave: no results; startpage: no results; duckduckgo: no results/,
  );
  await engine.dispose();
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
