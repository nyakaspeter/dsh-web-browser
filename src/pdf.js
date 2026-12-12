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

// web_fetch text: page-marked text, and where a PDF without a text layer is.
export function pdfText(url, { totalPages, pages }, path) {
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
    truncated = false;
  for (const [index, page] of clean.entries()) {
    if (!page) continue;
    const part = `## Page ${index + 1}\n${page}\n`;
    if (used + part.length > MAX_CHARS) {
      const room = MAX_CHARS - used;
      if (room > 200) lines.push(`${part.slice(0, room)}…`);
      lines.push(
        `[Stopped at page ${index + 1} of ${totalPages}: the text is longer than web_fetch returns.]`,
      );
      truncated = true;
      break;
    }
    lines.push(part);
    used += part.length;
  }
  if (scanned) lines.push(scannedNote(path));
  return { content: lines.join('\n').trim(), truncated, scanned };
}
