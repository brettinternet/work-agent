function escapePdfLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/**
 * Builds a minimal valid PDF 1.4 document in memory for testing PDF text extraction.
 * Pass `[""]` to build a valid image-only / empty-text PDF, or `encrypted: true` to
 * include a Standard `/Encrypt` dictionary that triggers PDF.js PasswordException.
 */
export function buildTestPdf(
  pages: readonly string[],
  options: {
    title?: string;
    encrypted?: boolean;
    pageSize?: readonly [number, number];
    fillRgb?: readonly [number, number, number];
  } = {},
): Buffer<ArrayBuffer> {
  const [pageWidth, pageHeight] = options.pageSize ?? [612, 792];
  const objects: string[] = [];
  const addObject = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObject(""); // placeholder
  const pagesId = addObject(""); // placeholder
  const fontId = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  const pageIds: number[] = [];
  for (const pageText of pages) {
    let stream = "q\nQ";
    if (options.fillRgb) {
      const [r, g, b] = options.fillRgb;
      stream = `q\n${r} ${g} ${b} rg\n0 0 ${pageWidth} ${pageHeight} re f\nQ`;
    }
    if (pageText) {
      const lines = pageText.split("\n");
      const ops = ["BT", "/F1 12 Tf", "14 TL", `72 ${Math.max(40, pageHeight - 42)} Td`];
      for (const [index, line] of lines.entries()) {
        if (index > 0) ops.push("T*");
        ops.push(`(${escapePdfLiteral(line)}) Tj`);
      }
      ops.push("ET");
      stream = options.fillRgb ? `${stream}\n${ops.join("\n")}` : ops.join("\n");
    }
    const contentId = addObject(
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    );
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let infoId: number | undefined;
  if (options.title) {
    infoId = addObject(`<< /Title (${escapePdfLiteral(options.title)}) >>`);
  }

  let encryptId: number | undefined;
  if (options.encrypted) {
    // Standard security handler dictionary with non-matching O/U hashes so PDF.js requires a password.
    const hex32 = "00".repeat(32);
    encryptId = addObject(`<< /Filter /Standard /V 1 /R 2 /O <${hex32}> /U <${hex32}> /P -44 >>`);
  }

  const chunks: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(chunks[0]!, "latin1");

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    byteOffset += Buffer.byteLength(entry, "latin1");
  }

  const xrefOffset = byteOffset;
  chunks.push(`xref\n0 ${objects.length + 1}\n`);
  chunks.push("0000000000 65535 f \n");
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }

  const trailerParts = [
    `/Size ${objects.length + 1}`,
    `/Root ${catalogId} 0 R`,
    ...(infoId ? [`/Info ${infoId} 0 R`] : []),
    ...(encryptId
      ? [`/Encrypt ${encryptId} 0 R`, "/ID [<0123456789abcdef> <0123456789abcdef>]"]
      : []),
  ];
  chunks.push(`trailer\n<< ${trailerParts.join(" ")} >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.from(chunks.join(""), "latin1");
}
