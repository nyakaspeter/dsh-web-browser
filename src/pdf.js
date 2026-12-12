// PDF text for web_fetch. Chromium shows PDFs in a viewer whose text pages
// cannot read, so the file is downloaded through the page and parsed here.
const MAX_CHARS = 40_000;
// Below this much text per page, a PDF is taken to be scanned images.
const SCANNED_CHARS_PER_PAGE = 10;
// DSH's embedded browser has no PDF viewer, so scanned pages cannot be
// screenshotted: the file is kept for tools that can read images.
const scannedNote = (path) =>
  `This PDF has little or no text layer: its pages are likely scanned images. The file is saved at ${path} for tools that can read page images (OCR, or a model that can see images).`;

export async function pdfPages(bytes) {
  // Loaded on first use: PDF.js is large and most fetches are pages.
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    return { totalPages, pages: text };
  } finally {
    await pdf.destroy?.();
  }
}

// The page a PDF address asks for: "#page=12", as PDF viewers read it.
export function pdfStart(url) {
  const page = Number(
    /(?:^|&)page=(\d+)/.exec(String(url).split('#')[1] ?? '')?.[1] ?? 1,
  );
  return page > 0 ? page : 1;
}

// web_fetch text: page-marked text from page `from` on, how to read on when
// it does not fit, and where a PDF without a text layer is.
export function pdfText(url, { totalPages, pages }, path, from = 1) {
  const address = String(url).split('#')[0];
  const header = [
    `# PDF (${totalPages} page${totalPages === 1 ? '' : 's'})`,
    url,
    '',
  ];
  const clean = pages.map((page) => page.replace(/[ \t]+\n/g, '\n').trim());
  const chars = clean.reduce(
    (n, page) => n + page.replace(/\s/g, '').length,
    0,
  );
  const scanned = chars < SCANNED_CHARS_PER_PAGE * Math.max(totalPages, 1);
  const lines = [...header];
  let used = 0,
    next = 0;
  for (let index = Math.max(1, from) - 1; index < clean.length; index++) {
    const page = clean[index];
    if (!page) continue;
    const part = `## Page ${index + 1}\n${page}\n`;
    if (used + part.length > MAX_CHARS) {
      // Whole pages only, so reading on starts at a page. A single page
      // longer than the limit is cut, or it would never be passed.
      if (used) next = index + 1;
      else {
        lines.push(`${part.slice(0, MAX_CHARS)}…`);
        next = index + 2;
      }
      break;
    }
    lines.push(part);
    used += part.length;
  }
  if (from > totalPages)
    lines.push(`[This PDF has no page ${from}: it ends at ${totalPages}.]`);
  if (next)
    lines.push(
      next <= totalPages
        ? `[Stopped before page ${next} of ${totalPages}: the text is longer than web_fetch returns. To read on, fetch ${address}#page=${next}]`
        : '[The last page was cut: it is longer than web_fetch returns.]',
    );
  if (scanned) lines.push(scannedNote(path));
  return { content: lines.join('\n').trim(), truncated: next > 0, scanned };
}
