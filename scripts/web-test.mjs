// Live check of web_search and web_fetch as DSH runs them: the plugin's own
// engine, in DSH's hidden tabs. Needs the plugin enabled in a running DSH and
// a network connection. No chat is needed and no model is called.
//
// Local fixtures prove the reading (Markdown, sections, PDFs, downloads,
// failures); the live part proves real pages and real search engines, which
// change and may block, so each of those is reported rather than assumed.
import assert from 'node:assert/strict';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { SidebarController } from '../src/controller.js';
import { WebEngine } from '../src/engine.js';
import { isRedirect } from '../src/search.js';
import { TEXT_PDF, longPdf } from '../test/pdf-fixtures.js';

const ARTICLE = `<!doctype html><title>Web test article</title>
<nav><a href="/elsewhere">Navigation only</a></nav>
<main><h1>Web test article</h1>
<p>Opening paragraph with a <a href="/linked">linked page</a>. ${'Readable article text. '.repeat(30)}</p>
<h2 id="setup">Setup</h2><p>${'Setup text. '.repeat(20)}</p>
<pre><code class="language-js">const answer = 42;</code></pre>
<h2 id="usage">Usage</h2><p>${'Usage text. '.repeat(20)}</p>
<table><tr><th>Name</th><th>Value</th></tr><tr><td>alpha</td><td>1</td></tr><tr><td>beta</td><td>2</td></tr></table>
</main><footer>Footer only</footer>`;
// A feed as sites build them: five entries, and ten more each time its end is
// scrolled into view, fetched from the server.
const FEED = `<!doctype html><title>Web test feed</title>
<main><h1>Web test feed</h1><div role="feed" id="feed"></div><div id="end">Loading</div></main>
<script>
const feed = document.querySelector('#feed');
let count = 0;
const add = (n) => { for (let i = 0; i < n; i++) { const a = document.createElement('article'); a.style.minHeight = '300px'; a.innerHTML = '<h2>Feed entry ' + ++count + '</h2><p>' + 'Entry text. '.repeat(20) + '</p>'; feed.append(a); } };
add(5);
new IntersectionObserver(async ([entry]) => {
  if (!entry.isIntersecting || count >= 95) return;
  const { n } = await (await fetch('/feed-more')).json();
  add(n);
}).observe(document.querySelector('#end'));
</script>`;
const attachment = (res, type, name, body) => {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.end(body);
};
// The controller and engine options can be replaced to try the checks
// themselves in another browser.
export async function webTest({
  controller = new SidebarController(),
  ...options
} = {}) {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://fixture');
    if (pathname === '/paper.pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      return res.end(longPdf(120));
    }
    if (pathname === '/files/report.pdf')
      return attachment(res, 'application/pdf', 'report.pdf', TEXT_PDF);
    if (pathname === '/files/data.zip')
      return attachment(res, 'application/zip', 'data.zip', Buffer.alloc(2048));
    if (pathname === '/feed-more') {
      res.setHeader('Content-Type', 'application/json');
      return setTimeout(() => res.end('{"n":10}'), 200);
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(
      pathname === '/'
        ? '<title>Fixture home</title>Home'
        : pathname === '/feed'
          ? FEED
          : ARTICLE,
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const engine = new WebEngine(controller, options);
  const failures = [];
  // One line per check: what was proven, and how long the user would wait.
  async function check(label, run) {
    const started = Date.now();
    try {
      const note = await run();
      console.log(
        `✓ ${label} (${Date.now() - started} ms)${note ? `: ${note}` : ''}`,
      );
    } catch (error) {
      failures.push(label);
      console.log(
        `✗ ${label} (${Date.now() - started} ms)\n    ${String(error.message).split('\n').slice(0, 6).join('\n    ')}`,
      );
    }
  }
  const text = async (url) => {
    const result = await engine.fetch({ url });
    assert.equal(result.body.kind, 'text');
    return { ...result, text: result.body.content };
  };

  try {
    const status = await controller.run({ action: 'status' }, 'web-test');
    if (status.ok === false) throw new Error(status.message);
    console.log(`DSH plugin client: build ${status.client?.build ?? '?'}\n`);

    await check(
      'fetch: a page becomes Markdown without its chrome',
      async () => {
        const page = await text(`${base}/article`);
        assert.match(page.text, /^# Web test article/m);
        assert.match(page.text, /^## Setup$/m);
        assert.match(page.text, /```js\nconst answer = 42;\n```/);
        assert.match(page.text, /\| alpha \| 1 \|/);
        assert.ok(page.text.includes(`[linked page](${base}/linked)`));
        assert.doesNotMatch(page.text, /Navigation only|Footer only/);
        assert.equal(page.statusCode, 200);
        return `${page.text.length} characters`;
      },
    );
    await check(
      'fetch: a #section address starts at that section',
      async () => {
        const page = await text(`${base}/article#usage`);
        assert.match(page.text, /## Usage/);
        assert.doesNotMatch(page.text, /Setup text/);
      },
    );
    await check('fetch: three pages at once', async () => {
      const pages = await Promise.all(
        [1, 2, 3].map((n) => text(`${base}/article?copy=${n}`)),
      );
      for (const page of pages) assert.match(page.text, /^## Usage$/m);
    });
    await check('fetch: a feed is scrolled for more entries', async () => {
      const page = await text(`${base}/feed`);
      const entries = (page.text.match(/^## Feed entry/gm) ?? []).length;
      assert.ok(entries >= 15, `only ${entries} entries`);
      assert.match(page.text, /^## Feed entry 1$/m);
      assert.match(page.text, /loads more entries as the page is scrolled/);
      return `${entries} entries instead of 5`;
    });
    let next;
    await check('PDF: a long one stops at a whole page', async () => {
      const pdf = await text(`${base}/paper.pdf`);
      assert.match(pdf.text, /^# PDF \(120 pages\)/);
      assert.match(pdf.text, /## Page 1\nPage 1, line 1:/);
      assert.equal(pdf.truncated, true);
      next = /To read on, fetch (\S+#page=(\d+))\]$/.exec(pdf.text);
      assert.ok(next, 'names the address to read on from');
      return `pages 1 to ${next[2] - 1}`;
    });
    await check('PDF: reading on does not download it again', async () => {
      assert.ok(next, 'needs the check before this one');
      const started = Date.now();
      const pdf = await text(next[1]);
      assert.match(
        pdf.text,
        new RegExp(`## Page ${next[2]}\\nPage ${next[2]},`),
      );
      assert.ok(Date.now() - started < 200, 'answered from memory');
    });
    await check('PDF: one the site sends as a download is read', async () => {
      const pdf = await text(`${base}/files/report.pdf`);
      assert.match(pdf.text, /^# PDF \(1 page\)[\s\S]*Hello PDF world$/);
    });
    await check('fetch: another download fails fast, saying what to do', () =>
      assert.rejects(
        engine.fetch({ url: `${base}/files/data.zip` }),
        /most likely a file download.*download action/,
      ),
    );
    await check('fetch: a site that is not there fails fast', async () => {
      const started = Date.now();
      await assert.rejects(
        engine.fetch({ url: 'http://127.0.0.1:1/' }),
        /Could not load .*ERR_/,
      );
      assert.ok(Date.now() - started < 5000);
    });

    console.log('\nLive pages and search engines:');
    await check('fetch: a real article', async () => {
      const page = await text('https://en.wikipedia.org/wiki/Markdown');
      assert.match(page.text, /^## /m);
      assert.ok(page.text.length > 5000);
      return `${page.text.length} characters${page.truncated ? ', with section addresses to read on' : ''}`;
    });
    // Links that name the search engine and not the page: only Brave and
    // Google, asked last, may leave the model any.
    let redirects = 0;
    const hits = (result, query) => {
      assert.ok(
        result.sources.length >= 3,
        result.content ??
          `only ${result.sources.length} results for "${query}"`,
      );
      for (const source of result.sources) {
        assert.match(source.url, /^https?:\/\//);
        redirects += isRedirect(source.url);
        assert.ok(source.title);
      }
      return `${result.sources.length} results, first from ${new URL(result.sources[0].url).hostname}`;
    };
    let first;
    await check('search: one query', async () => {
      const query = 'node.js release schedule';
      const result = await engine.search({ query });
      first = result.sources[0]?.url;
      return hits(result, query);
    });
    // What the model does next. When only Brave or Google had results, the
    // link can be a redirect: the page reached must be reported, not that.
    await check(
      'fetch: a search result opens and reports its real address',
      async () => {
        assert.ok(first, 'needs the check before this one');
        const page = await text(first);
        assert.doesNotMatch(
          new URL(page.url).hostname,
          /(^|\.)(google|bing|brave|startpage|duckduckgo)\.com$/,
        );
        assert.ok(page.text.length > 500, page.text.slice(0, 200));
        return `${new URL(first).hostname} link led to ${page.url}`;
      },
    );
    await check(
      'search: three queries at once, as one call makes them',
      async () => {
        const queries = [
          'markdown table syntax',
          'http status 418 meaning',
          'css grid template areas',
        ];
        const results = await Promise.all(
          queries.map((query) => engine.search({ query })),
        );
        return results.map((result, i) => hits(result, queries[i])).join('; ');
      },
    );
    await check(
      'search: a query with no results answers instead of failing',
      async () => {
        const query = 'zqxjkvw-9f3a7c1e-qpwoeiruty-no-such-page';
        const result = await engine.search({ query });
        if (result.sources.length) return `${result.sources.length} results`;
        assert.match(result.content, /No results for/);
        return result.content.slice(0, 160);
      },
    );
    await check('search: results carry the real addresses', async () => {
      assert.equal(redirects, 0, `${redirects} links were redirects`);
    });
    const resting = [...engine.resting.keys()];
    if (resting.length)
      console.log(
        `\nSearch engines that blocked this browser and are now tried last: ${resting.join(', ')}.`,
      );
  } catch (error) {
    failures.push('setup');
    console.error(
      `Not ready: ${error.message}\nInstall and enable the plugin, fully quit and reopen DSH, then run npm run doctor.`,
    );
  } finally {
    await engine.dispose();
    controller.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (failures.length)
    console.log(`\nFAIL: ${failures.length} check(s): ${failures.join('; ')}`);
  else console.log('\nPASS: web_search and web_fetch work in this DSH.');
  return failures;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = (await webTest()).length ? 1 : 0;
