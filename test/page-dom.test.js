import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { domExpression } from '../src/page-dom.js';

// The in-page code against a minimal DOM double: enough to check what it
// asks the page to do, not how a browser lays it out.
function page({ elements = [], refs = {}, body = 'Body text' } = {}) {
  const calls = [];
  const window = {
    scrollBy: (options) => calls.push(['scrollBy', options]),
    getComputedStyle: (e) => ({
      display: 'block',
      visibility: 'visible',
      ...e.style,
    }),
  };
  const document = {
    title: 'T',
    readyState: 'complete',
    body: { innerText: body },
    documentElement: { scrollHeight: 2400 },
    querySelectorAll: (selector) => (selector === '*' ? elements : []),
  };
  const ownerDocument = { defaultView: window };
  const element = (props) => ({
    isConnected: true,
    ownerDocument,
    scrollIntoView: (options) => calls.push(['scrollIntoView', options]),
    getBoundingClientRect: () => ({
      left: 10,
      top: 20,
      width: 100,
      height: 40,
    }),
    ...props,
  });
  const context = {
    window,
    document,
    location: { href: 'https://a.test/' },
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
  };
  return {
    calls,
    element,
    document,
    context,
    ref(name, e) {
      context.__dshBrowserElements ??= {
        epoch: 1,
        next: 1,
        refs: new Map(),
        ids: new Map(),
      };
      context.__dshBrowserElements.refs.set(name, e);
      return e;
    },
    run: (action, args = {}) =>
      JSON.parse(
        JSON.stringify(
          vm.runInNewContext(domExpression(action, args), context),
        ),
      ),
  };
}

test('scrolling is instant, so positions are read after the scroll', () => {
  // With scroll-behavior: smooth a default scroll is animated: the element's
  // position right afterwards is still the old one and the click misses.
  const p = page();
  p.ref('r1.1', p.element());
  assert.deepEqual(p.run('point', { ref: 'r1.1' }), { x: 60, y: 40 });
  p.run('scroll', { ref: 'r1.1', intoView: true });
  p.run('scroll', { deltaX: 0, deltaY: 600 });
  // The options objects come from the vm realm: compare them structurally.
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls)), [
    [
      'scrollIntoView',
      { block: 'center', inline: 'nearest', behavior: 'instant' },
    ],
    [
      'scrollIntoView',
      { block: 'center', inline: 'nearest', behavior: 'instant' },
    ],
    ['scrollBy', { left: 0, top: 600, behavior: 'instant' }],
  ]);
});

test('a scroll says when the page has no further to go', () => {
  const p = page();
  // 600 px of screen at the top of a 2400 px page.
  assert.deepEqual(p.run('scroll', { deltaX: 0, deltaY: 600 }), { x: 0, y: 0 });
  p.context.scrollY = 1800;
  assert.deepEqual(p.run('scroll', { deltaX: 0, deltaY: 600 }), {
    x: 0,
    y: 1800,
    end: true,
  });
});

test('shadow root text is what is rendered, not style sheets or hidden nodes', () => {
  const p = page();
  const shadowRoot = {
    host: {},
    textContent: '.price{color:red}Price: 10 EURinternal-id-42',
    querySelectorAll: () => [],
    children: [
      p.element({ tagName: 'STYLE', innerText: '.price{color:red}' }),
      p.element({ tagName: 'P', innerText: 'Price: 10 EUR' }),
      p.element({
        tagName: 'SPAN',
        innerText: 'internal-id-42',
        style: { display: 'none' },
      }),
    ],
  };
  p.document.querySelectorAll = (selector) =>
    selector === '*' ? [{ tagName: 'X-CARD', shadowRoot }] : [];
  assert.equal(p.run('read').text, 'Body text\nPrice: 10 EUR');
  assert.equal(p.run('wait', { condition: 'text', text: 'Price: 10' }), true);
  assert.equal(p.run('wait', { condition: 'text', text: 'color:red' }), false);
});

test('text past the page cap is not offered as further pages', () => {
  const read = page({ body: 'x'.repeat(400_500) }).run('read');
  assert.equal(read.text.length, 400_000);
  assert.equal(read.textLength, 400_000);
  assert.equal(read.textCut, true);
  assert.equal(page().run('read').textCut, undefined);
});
