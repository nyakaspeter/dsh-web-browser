import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENGINES,
  cleanSnippet,
  destination,
  isRedirect,
  pageKey,
  extractExpression,
} from '../src/search.js';

test('engines that give real addresses run before those that give redirects', () => {
  assert.deepEqual(
    ENGINES.map((e) => e.id),
    ['startpage', 'bing', 'duckduckgo', 'brave', 'google'],
  );
  assert.equal(
    ENGINES.find((e) => e.id === 'bing').url('a b&c'),
    'https://www.bing.com/search?q=a%20b%26c',
  );
  assert.equal(
    ENGINES.find((e) => e.id === 'google').url('a b&c'),
    'https://www.google.com/search?q=a%20b%26c',
  );
});

test('unwraps tracking links to their destination', () => {
  const target = 'https://docs.rs/async-trait/latest/';
  const a1 = `a1${Buffer.from(target).toString('base64url')}`;
  assert.equal(
    destination(`https://www.bing.com/ck/a?!&&p=x&u=${a1}&ntb=1`),
    target,
  );
  // Bing links to its own pages decode to a path: not a result.
  const local = `a1${Buffer.from('/search?q=x').toString('base64url')}`;
  assert.equal(destination(`https://www.bing.com/ck/a?u=${local}`), null);
  assert.equal(
    destination(
      `//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&rut=1`,
      'https://html.duckduckgo.com/html/',
    ),
    target,
  );
  // Startpage's invisible copies of results lead nowhere: not a result. Its
  // own pages can be one.
  const startpage = 'https://www.startpage.com/do/search?q=x';
  assert.equal(destination('/clev?event=Sp_x9&sc=t', startpage), null);
  assert.equal(destination(target, startpage), target);
  assert.equal(
    destination('https://www.startpage.com/en/privacy-policy', startpage),
    'https://www.startpage.com/en/privacy-policy',
  );
  // Brave redirects stay as they are: the engine follows them in the browser.
  assert.equal(
    destination('/go/v1#token', 'https://search.brave.com/search?q=x'),
    'https://search.brave.com/go/v1#token',
  );
  // Google's opaque /goto tokens stay as they are too.
  assert.equal(
    destination(
      '/goto?url=CAESx&gsessionid=y',
      'https://www.google.com/search?q=x',
    ),
    'https://www.google.com/goto?url=CAESx&gsessionid=y',
  );
  assert.equal(destination('javascript:alert(1)', 'https://x.test/'), null);
});

test('knows the redirects that hide where they lead', () => {
  assert.ok(isRedirect('https://www.google.com/goto?url=CAESx'));
  assert.ok(isRedirect('https://search.brave.com/go/v1#token'));
  // Pages of the same companies are results like any other.
  assert.ok(!isRedirect('https://www.google.com/maps'));
  assert.ok(!isRedirect('https://brave.com/go/'));
  assert.ok(!isRedirect('https://a.test/goto?url=x'));
  assert.ok(!isRedirect('about:blank'));
});

test('snippets lose whitespace and a trailing read-more label', () => {
  assert.equal(
    cleanSnippet(
      '  The async working group  goal for 2023 is to stabilize …További információ ',
    ),
    'The async working group goal for 2023 is to stabilize …',
  );
  assert.equal(cleanSnippet(undefined), '');
  assert.equal(cleanSnippet('x'.repeat(500)).length, 400);
});

test('extraction reads results from a result page', () => {
  const href = (url) => ({ getAttribute: () => url, innerText: 'Link' });
  const item = (url, title, snippet) => ({
    querySelector: (selector) =>
      selector === ENGINES[0].link
        ? href(url)
        : selector === ENGINES[0].title
          ? { innerText: title }
          : selector === ENGINES[0].snippet
            ? { innerText: snippet }
            : null,
  });
  const document = {
    readyState: 'complete',
    querySelectorAll: () => [
      item('https://a.test/', ' First  result ', 'About a'),
      item('https://a.test/', 'Duplicate', ''),
      item('https://b.test/', 'Second', ''),
      item('https://c.test/', 'Third', ''),
    ],
  };
  const location = { href: 'https://www.bing.com/search?q=x' };
  const run = new Function(
    'document',
    'location',
    `return ${extractExpression(ENGINES[0], 2)}`,
  );
  assert.deepEqual(run(document, location), {
    results: [
      { url: 'https://a.test/', title: 'First result', snippet: 'About a' },
      { url: 'https://b.test/', title: 'Second' },
    ],
    loading: false,
  });
});

test('the same page has one key, however an engine writes its address', () => {
  const key = pageKey('https://sqlite.org/wal.html');
  for (const same of [
    'https://www.sqlite.org/wal.html',
    'http://sqlite.org/wal.html/',
    'https://sqlite.org/wal.html#:~:text=WAL',
  ])
    assert.equal(pageKey(same), key, same);
  for (const other of [
    'https://sqlite.org/wal.html?v=2',
    'https://sqlite.org/',
    'https://sqlite.org/wal.html#/checkpoints',
  ])
    assert.notEqual(pageKey(other), key, other);
});
