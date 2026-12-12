// Minimal PDFs, built with correct cross-reference offsets: one page per
// content stream.
function pdf(...contents) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${contents.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
export const TEXT_PDF = pdf('BT /F1 18 Tf 20 100 Td (Hello PDF world) Tj ET');
export const EMPTY_PDF = pdf('0 0 m 100 100 l S');
// Many pages of text: longer than one web_fetch answer.
export const longPdf = (pages = 120) =>
  pdf(
    ...Array.from(
      { length: pages },
      (_, p) =>
        `BT /F1 10 Tf 40 760 Td\n${Array.from({ length: 30 }, (_, i) => `(Page ${p + 1}, line ${i + 1}: the quick brown fox jumps over the lazy dog.) Tj 0 -14 Td`).join('\n')}\nET`,
    ),
  );
