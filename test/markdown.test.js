import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { markdownExpression } from '../src/markdown.js';

// A DOM double with what the reader uses, so the serialized page code runs
// under node: structure, computed styles, boxes and simple selectors.
function matcher(selector) {
  const tests = selector.split(',').map((part) => {
    const m = /^([a-z0-9-]*)(?:\[([\w-]+)(?:(\^?=)"([^"]*)")?\])?$/.exec(
      part.trim(),
    );
    if (!m) throw new Error(`Unsupported selector: ${part}`);
    const [, tag, attr, op, value] = m;
    return (e) => {
      if (tag && e.localName !== tag) return false;
      if (!attr) return true;
      const actual = e.attrs[attr];
      if (actual === undefined) return false;
      return !op || (op === '=' ? actual === value : actual.startsWith(value));
    };
  });
  return (e) => tests.some((matches) => matches(e));
}
const INLINE = new Set(
  'a b i s em strong del code kbd span img br sup sub time math annotation slot'.split(
    ' ',
  ),
);
const proto = {
  ownerDocument: { defaultView: { getComputedStyle: (e) => e.style } },
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  },
  get firstElementChild() {
    return this.children[0] ?? null;
  },
  get textContent() {
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? n.data : n.textContent))
      .join('');
  },
  get id() {
    return this.attrs.id ?? '';
  },
  get href() {
    return new URL(this.attrs.href, 'https://site.test/docs/page').href;
  },
  get classList() {
    return {
      contains: (name) => (this.attrs.class ?? '').split(/\s+/).includes(name),
    };
  },
  get offsetWidth() {
    return this.box[0];
  },
  get offsetHeight() {
    return this.box[1];
  },
  get rows() {
    return this.querySelectorAll('tr');
  },
  get cells() {
    return this.children.filter((c) => /^t[dh]$/.test(c.localName));
  },
  get caption() {
    return this.children.find((c) => c.localName === 'caption') ?? null;
  },
  getAttribute(name) {
    return this.attrs[name] ?? null;
  },
  getBoundingClientRect() {
    return { width: this.box[0], height: this.box[1] };
  },
  *descendants() {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  },
  querySelectorAll(selector) {
    return [...this.descendants()].filter(matcher(selector));
  },
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  },
  closest(selector) {
    const matches = matcher(selector);
    for (let e = this; e; e = e.parentElement) if (matches(e)) return e;
    return null;
  },
  contains(other) {
    for (let e = other; e; e = e.parentElement) if (e === this) return true;
    return false;
  },
};
// h('p', { style: {…}, box: [w, h], …attributes }, ...children)
function h(tag, attrs = {}, ...children) {
  if (typeof attrs === 'string' || attrs.nodeType) {
    children.unshift(attrs);
    attrs = {};
  }
  const { style = {}, box = [600, 20], ...rest } = attrs;
  const e = Object.assign(Object.create(proto), {
    nodeType: 1,
    localName: tag,
    attrs: rest,
    box,
    childNodes: [],
    parentElement: null,
    style: {
      display: INLINE.has(tag) ? 'inline' : 'block',
      visibility: 'visible',
      position: 'static',
      overflow: 'visible',
      whiteSpace: tag === 'pre' ? 'pre' : 'normal',
      ...style,
    },
  });
  for (const child of children.flat()) {
    const node =
      typeof child === 'string' ? { nodeType: 3, data: child } : child;
    node.parentElement = e;
    e.childNodes.push(node);
  }
  return e;
}
function read(body, { url = 'https://site.test/docs/page', ...rest } = {}) {
  const { head = [], max = 50_000, contentType = 'text/html' } = rest;
  const html = h('html', h('head', ...head), body);
  const document = {
    contentType,
    title: 'Title',
    body,
    documentElement: html,
    querySelectorAll: (s) => html.querySelectorAll(s),
    querySelector: (s) => html.querySelector(s),
    getElementById: (id) =>
      html.querySelectorAll('[id]').find((e) => e.id === id) ?? null,
    getElementsByName: (name) =>
      html.querySelectorAll('[name]').filter((e) => e.attrs.name === name),
  };
  const result = vm.runInNewContext(markdownExpression({ max }), {
    document,
    location: new URL(url),
    URL,
    innerWidth: 1000,
    innerHeight: 800,
  });
  return JSON.parse(JSON.stringify(result));
}
const filler = (n) => 'word '.repeat(n).trim();

test('structure survives: headings, lists, code, tables, quotes', () => {
  const { text, truncated, scope } = read(
    h(
      'body',
      h('h1', 'Guide ', h('em', 'now')),
      h(
        'p',
        'Use ',
        h('code', 'npm test'),
        ' and ',
        h('b', 'check'),
        ' the ',
        h('a', { href: '/log' }, 'log'),
        '.',
      ),
      h('div', 'Loose text', h('br'), 'next line'),
      h(
        'ul',
        h('li', 'One'),
        h('li', 'Two', h('ul', h('li', 'Nested ', h('strong', 'deep')))),
      ),
      h('ol', { start: '3' }, h('li', 'Third'), h('li', 'Fourth')),
      h(
        'div',
        { class: 'highlight-python3' },
        h('div', h('pre', 'x = 1\n  y = 2\n')),
      ),
      h(
        'table',
        h('caption', 'Prices'),
        h('tr', h('th', 'Item'), h('th', 'Price')),
        h('tr', h('td', 'A | B'), h('td', '10 EUR')),
        h('tr', { style: { display: 'none' } }, h('td', 'x'), h('td', 'y')),
        h('tr', h('td', 'C')),
      ),
      h('blockquote', h('p', 'Quoted'), h('p', 'Again')),
      h('dl', h('dt', 'Term'), h('dd', 'Meaning')),
    ),
  );
  assert.equal(
    text,
    [
      '# Guide *now*',
      'Use `npm test` and **check** the [log](https://site.test/log).',
      'Loose text\nnext line',
      '- One\n- Two\n  - Nested **deep**',
      '3. Third\n4. Fourth',
      '```python3\nx = 1\n  y = 2\n```',
      '**Prices**\n\n| Item | Price |\n| --- | --- |\n| A \\| B | 10 EUR |\n| C |  |',
      '> Quoted\n> \n> Again',
      '**Term**',
      'Meaning',
    ].join('\n\n'),
  );
  assert.equal(truncated, false);
  assert.equal(scope, 'page');
});

test('navigation, page chrome and hidden text are left out', () => {
  const { text } = read(
    h(
      'body',
      h('header', 'Site header'),
      h('nav', h('a', { href: '/a' }, 'Nav')),
      h('div', { role: 'search' }, 'Search box'),
      h('div', { 'aria-modal': 'true' }, 'Cookie dialog'),
      h(
        'div',
        { style: { position: 'fixed' }, box: [1000, 60] },
        'Pinned banner',
      ),
      // An app shell is pinned too, but it is the page.
      h(
        'div',
        { style: { position: 'fixed' }, box: [1000, 800] },
        h('p', 'Shell content'),
      ),
      h('p', { style: { display: 'none' } }, 'Not displayed'),
      h('p', { style: { visibility: 'hidden' } }, 'Invisible'),
      h(
        'p',
        'Shown',
        h(
          'span',
          {
            style: { position: 'absolute', overflow: 'hidden' },
            box: [1, 1],
          },
          'for screen readers',
        ),
      ),
      h('button', 'Subscribe'),
      h('script', 'var x = 1'),
      h('article', h('header', 'By the author'), h('aside', 'A note')),
      h('aside', 'Sidebar'),
      h('footer', 'Site footer'),
    ),
  );
  assert.equal(text, 'Shell content\n\nShown\n\nBy the author\n\nA note');
});

test('the main region is read alone, also one without a box of its own', () => {
  for (const main of [
    h('main', h('p', filler(60))),
    // display: contents (MDN): shown, yet zero by zero.
    h('main', { style: { display: 'contents' }, box: [0, 0] }, filler(60)),
    h('div', { role: 'main' }, h('p', filler(60))),
  ]) {
    const { text, scope } = read(
      h('body', h('div', 'Promo above'), main, h('div', 'Related below')),
    );
    assert.equal(scope, 'main');
    assert.equal(text, filler(60));
  }
  // Too little in it to be the content: the whole page is read.
  const small = read(h('body', h('div', 'Above'), h('main', 'Tiny')));
  assert.equal(small.scope, 'page');
  assert.equal(small.text, 'Above\n\nTiny');
});

test('links: jumps, repeats and image links carry no address', () => {
  const big = { box: [300, 200] };
  const { text } = read(
    h(
      'body',
      h('p', h('a', { href: '#top' }, 'Jump'), ' ', h('a', {}, 'No href')),
      h('p', h('a', { href: 'page#part' }, 'Same page')),
      h('p', h('a', { href: 'mailto:a@b.test' }, 'Mail')),
      h(
        'p',
        h('a', { href: '/x' }, 'First'),
        ' then ',
        h('a', { href: '/x' }, 'again'),
      ),
      h(
        'p',
        h('a', { href: '/pic' }, h('img', { alt: 'Chart of sales', ...big })),
      ),
      h(
        'p',
        h('a', { href: '/me' }, h('img', { alt: 'avatar', box: [32, 32] })),
        'Icon gone',
      ),
      h('p', h('a', { href: `/s?q=${'x'.repeat(300)}` }, 'Share')),
      // A card that is one link: its heading carries the address.
      h(
        'a',
        { href: '/post/1', style: { display: 'block' } },
        h('h3', 'Card title'),
        h('p', 'Card text'),
      ),
    ),
  );
  assert.equal(
    text,
    [
      'Jump No href',
      'Same page',
      'Mail',
      '[First](https://site.test/x) then again',
      '[Image: Chart of sales]',
      'Icon gone',
      'Share',
      '### [Card title](https://site.test/post/1)',
      'Card text',
    ].join('\n\n'),
  );
});

test('layout tables read as lines, and giving up on one keeps its links', () => {
  const { text } = read(
    h(
      'body',
      h(
        'table',
        h(
          'tr',
          h('td', '1.'),
          h('td'),
          h('td', h('a', { href: '/s1' }, 'Story')),
        ),
        h('tr', h('td'), h('td', '10 points'), h('td')),
      ),
      // One column: not a table. Its link must still come out as a link.
      h('table', h('tr', h('td', h('a', { href: '/only' }, 'Only cell')))),
      // A table holding tables is layout: its inner table is read by itself.
      h(
        'table',
        h(
          'tr',
          h(
            'td',
            h(
              'table',
              h('tr', h('th', 'K'), h('th', 'V')),
              h('tr', h('td', 'a'), h('td', 'b')),
            ),
          ),
        ),
      ),
    ),
  );
  assert.equal(
    text,
    [
      '1. [Story](https://site.test/s1)\n10 points',
      '[Only cell](https://site.test/only)',
      '| K | V |\n| --- | --- |\n| a | b |',
    ].join('\n\n'),
  );
});

test('a long page stops at a block and names the sections left', () => {
  const body = h(
    'body',
    h('h2', { id: 'one' }, 'One'),
    h('p', filler(40)),
    h('section', { id: 'two' }, h('h2', 'Two'), h('p', filler(40))),
    h('h2', h('a', { href: '#thr%C3%A9e' }, 'Three')),
    h('p', filler(40)),
    h('h4', { id: 'deep' }, 'Too deep to list'),
    h('h2', 'No anchor'),
  );
  const { text, truncated, sections } = read(body, { max: 300 });
  assert.equal(truncated, true);
  assert.equal(text, `## One\n\n${filler(40)}\n\n## Two`);
  assert.deepEqual(sections, [
    // Where it stopped comes first: fetching it leaves no gap.
    {
      title: 'Two',
      address: 'https://site.test/docs/page#two',
      partial: true,
    },
    { title: 'Three', address: 'https://site.test/docs/page#thr%C3%A9e' },
    { title: 'No anchor', address: '' },
  ]);
  // One block longer than the room is cut at a line, and code stays closed.
  const code = read(h('body', h('pre', 'line\n'.repeat(200))), { max: 120 });
  assert.match(code.text, /^```\n(line\n)+```$/);
  assert.ok(code.text.length <= 120);
  assert.equal(code.truncated, true);
});

test('a page too long with every link drops the ones inside sentences', () => {
  const prose = (n) =>
    h('p', `${filler(30)} `, h('a', { href: `/ref${n}` }, 'ref'), ' end.');
  const body = h(
    'body',
    h('ul', h('li', h('a', { href: '/entry' }, 'An entry of its own'))),
    ...Array.from({ length: 6 }, (_, n) => prose(n)),
  );
  const all = read(body);
  assert.equal(all.lean, false);
  assert.match(all.text, /\[ref\]\(https:\/\/site\.test\/ref5\)/);
  const { text, lean, truncated } = read(body, { max: 1150 });
  assert.equal(lean, true);
  assert.equal(truncated, false, 'the whole text fits without them');
  assert.doesNotMatch(text, /\/ref\d/);
  assert.match(text, /ref end\.$/);
  assert.match(
    text,
    /^- \[An entry of its own\]\(https:\/\/site\.test\/entry\)/,
  );
});

test('a fragment starts the reading at that section', () => {
  const body = () =>
    h(
      'body',
      h('p', 'Intro'),
      h('h2', { id: 'first' }, 'First'),
      h('p', 'One'),
      // GitHub: the anchor sits beside the heading in a small wrapper.
      h(
        'div',
        h('h2', 'Second'),
        h('a', { id: 'user-content-second', href: '#second' }),
      ),
      h('p', 'Two'),
    );
  const whole = (hash) =>
    read(body(), { url: `https://site.test/docs/page${hash}` });
  const at = (hash) => whole(hash).text;
  // Told apart from a page that is simply short.
  assert.equal(whole('#second').fromSection, true);
  assert.equal(whole('#missing').fromSection, false);
  assert.equal(whole('').fromSection, false);
  assert.equal(at('#first'), '## First\n\nOne\n\n## Second\n\nTwo');
  assert.equal(at('#second'), '## Second\n\nTwo');
  // Nothing by that name, or a route and not an anchor: the whole page.
  assert.match(at('#missing'), /^Intro/);
  assert.match(at('#/route'), /^Intro/);
});

test('math keeps its source, and details keep their answer', () => {
  const { text } = read(
    h(
      'body',
      h(
        'p',
        'Let ',
        h(
          'span',
          { class: 'katex' },
          h('span', h('math', h('annotation', 'x^2'))),
          h('span', { 'aria-hidden': 'true' }, 'x2'),
        ),
        ' and ',
        h('img', { alt: '{\\displaystyle E=mc^{2}}' }),
      ),
      h('details', h('summary', 'Why?'), h('p', 'Because.')),
    ),
  );
  assert.equal(text, 'Let $x^2$ and $E=mc^{2}$\n\n**Why?**\n\nBecause.');
});

test('dates and author come from the page, structured data only for one article', () => {
  const meta = (attrs) => h('meta', attrs);
  const ld = (data) =>
    h('script', { type: 'application/ld+json' }, JSON.stringify(data));
  const article = (date) => ({
    '@type': 'NewsArticle',
    datePublished: date,
    dateModified: '2024-05-02T08:00:00Z',
    author: [{ name: 'Ada L.' }],
  });
  const one = read(h('body', 'x'), {
    head: [ld({ '@graph': [{ '@type': 'WebSite' }, article('2024-03-01')] })],
  });
  assert.deepEqual(
    [one.published, one.modified, one.author],
    ['2024-03-01', '2024-05-02', 'Ada L.'],
  );
  // A listing describes many articles: none of their dates is the page's.
  const many = read(h('body', 'x'), {
    head: [ld([article('2024-03-01'), article('2023-01-01')])],
  });
  assert.deepEqual([many.published, many.author], ['', '']);
  const tagged = read(h('body', 'x'), {
    head: [
      meta({ property: 'article:published_time', content: '2022-07-09T10:00' }),
      meta({ name: 'author', content: 'Grace H.' }),
      ld(article('2024-03-01')),
    ],
  });
  assert.deepEqual(
    [tagged.published, tagged.author],
    ['2022-07-09', 'Grace H.'],
  );
});

test('documents that are not pages come back as they are', () => {
  const body = h('body', h('pre', '{"a": 1}'));
  body.innerText = '{"a": 1}';
  const json = read(body, { contentType: 'application/json' });
  assert.equal(json.text, '{"a": 1}');
  assert.equal(json.truncated, false);
  const cut = read(body, { contentType: 'text/plain', max: 4 });
  assert.deepEqual([cut.text, cut.truncated], ['{"a"', true]);
});
