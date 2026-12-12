import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfPages, pdfStart, pdfText } from '../src/pdf.js';
import { EMPTY_PDF, TEXT_PDF } from './pdf-fixtures.js';

test('reads the text layer of a PDF', async () => {
  const parsed = await pdfPages(TEXT_PDF);
  assert.equal(parsed.totalPages, 1);
  assert.match(parsed.pages[0], /Hello PDF world/);
  const { content, scanned } = pdfText('https://x.test/a.pdf', parsed, '/k');
  assert.equal(scanned, false);
  assert.equal(
    content,
    '# PDF (1 page)\nhttps://x.test/a.pdf\n\n## Page 1\nHello PDF world',
  );
});

test('a PDF without text points to the kept file', async () => {
  const { content, scanned } = pdfText(
    'https://x.test/scan.pdf',
    await pdfPages(EMPTY_PDF),
    '/kept/scan.pdf',
  );
  assert.equal(scanned, true);
  assert.match(content, /no text layer.*saved at \/kept\/scan\.pdf/);
});

test('long PDFs stop at a whole page and say where to read on', () => {
  const pages = Array.from({ length: 30 }, (_, i) => `page ${i} `.repeat(400));
  const pdf = { totalPages: 30, pages };
  const url = 'https://x.test/long.pdf';
  const first = pdfText(url, pdf, '/k');
  assert.equal(first.truncated, true);
  assert.ok(first.content.length < 41_000);
  const next =
    /To read on, fetch (https:\/\/x\.test\/long\.pdf#page=(\d+))\]$/.exec(
      first.content,
    );
  assert.ok(next, 'names the address of the next page');
  // No page is cut in half: the last one shown is complete.
  const last = Number(next[2]) - 1;
  assert.ok(
    first.content.includes(`## Page ${last}\n${pages[last - 1].trim()}`),
  );
  // Reading on starts exactly there, and ends without a note.
  assert.equal(pdfStart(next[1]), last + 1);
  let from = last + 1,
    rounds = 0,
    part;
  do {
    part = pdfText(`${url}#page=${from}`, pdf, '/k', from);
    assert.match(part.content, new RegExp(`\\n\\n## Page ${from}\\n`));
    from = Number(/#page=(\d+)\]$/.exec(part.content)?.[1]);
  } while (part.truncated && ++rounds < 10);
  assert.match(part.content, /page 29 page 29$/);
  assert.equal(part.truncated, false);
});

test('page addresses are read as PDF viewers read them', () => {
  assert.equal(pdfStart('https://x.test/a.pdf'), 1);
  assert.equal(pdfStart('https://x.test/a.pdf#page=12'), 12);
  assert.equal(pdfStart('https://x.test/a.pdf#zoom=80&page=3'), 3);
  assert.equal(pdfStart('https://x.test/a.pdf?page=9'), 1);
  assert.equal(pdfStart('https://x.test/a.pdf#page=0'), 1);
  const short = { totalPages: 2, pages: ['one '.repeat(9), 'two '.repeat(9)] };
  assert.match(
    pdfText('u#page=7', short, '/k', 7).content,
    /\[This PDF has no page 7: it ends at 2\.\]$/,
  );
  // One page longer than the limit is cut, so reading on gets past it.
  const huge = { totalPages: 2, pages: ['x'.repeat(50_000), 'after'] };
  const cut = pdfText('u', huge, '/k');
  assert.match(cut.content, /…\n\[Stopped before page 2 of 2[^\]]+u#page=2\]$/);
});
