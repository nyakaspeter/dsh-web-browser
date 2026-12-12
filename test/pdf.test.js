import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfPages, pdfText } from '../src/pdf.js';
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

test('long PDFs stop at a page boundary with a note', () => {
  const pages = Array.from({ length: 30 }, (_, i) => `page ${i} `.repeat(400));
  const { content, truncated } = pdfText('u', { totalPages: 30, pages }, '/k');
  assert.equal(truncated, true);
  assert.ok(content.length < 41_000);
  assert.match(content, /Stopped at page \d+ of 30/);
});
