import { inflateRawSync } from "node:zlib";

export const OFFICE_MEDIA_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

export type OfficeMediaType = (typeof OFFICE_MEDIA_TYPES)[keyof typeof OFFICE_MEDIA_TYPES];

const OFFICE_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(Object.values(OFFICE_MEDIA_TYPES));

export function isOfficeMediaType(value: string): value is OfficeMediaType {
  return OFFICE_MEDIA_TYPE_SET.has(value);
}

export const OFFICE_LIMITS = {
  maxBytes: 5 * 1024 * 1024,
  maxEntries: 500,
  maxEntryUncompressedBytes: 4 * 1024 * 1024,
  maxTotalUncompressedBytes: 16 * 1024 * 1024,
  maxCompressionRatio: 100,
  ratioMinUncompressedBytes: 16 * 1024,
  maxChars: 32_000,
  maxSheets: 20,
  maxRowsPerSheet: 500,
  maxSlides: 50,
} as const;

export type OfficeExtractionErrorCode =
  | "oversized"
  | "encrypted"
  | "zip_bomb"
  | "unsafe_archive"
  | "corrupt"
  | "empty";

export class OfficeExtractionError extends Error {
  readonly code: OfficeExtractionErrorCode;

  constructor(code: OfficeExtractionErrorCode, message: string) {
    super(message);
    this.name = "OfficeExtractionError";
    this.code = code;
  }
}

export interface OfficeExtractionOptions {
  maxBytes?: number;
  maxEntries?: number;
  maxEntryUncompressedBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxCompressionRatio?: number;
  maxChars?: number;
  maxSheets?: number;
  maxRowsPerSheet?: number;
  maxSlides?: number;
}

export interface OfficeExtractionResult {
  text: string;
  truncated: boolean;
}

interface ZipEntry {
  name: string;
  flags: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface ZipLimits {
  maxEntries: number;
  maxEntryUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  maxCompressionRatio: number;
  ratioMinUncompressedBytes: number;
}

interface DecompressionBudget {
  remainingTotalBytes: number;
}

const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;
const FORBIDDEN_XML_DECLARATION = /<!\s*(?:doctype|entity)\b/i;

function startsWithBytes(data: Uint8Array, prefix: readonly number[]): boolean {
  if (data.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (data[i] !== prefix[i]) return false;
  }
  return true;
}

function validateZipEntryName(name: string): void {
  if (
    !name ||
    name.includes("\0") ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[a-zA-Z]:/.test(name)
  ) {
    throw new OfficeExtractionError(
      "unsafe_archive",
      "Office archive contains an unsafe file path",
    );
  }
  for (const segment of name.split("/")) {
    if (segment === "..") {
      throw new OfficeExtractionError(
        "unsafe_archive",
        "Office archive contains a path traversal entry",
      );
    }
  }
}

function assertCompressionRatio(
  uncompressedBytes: number,
  compressedBytes: number,
  limits: ZipLimits,
): void {
  if (uncompressedBytes <= limits.ratioMinUncompressedBytes) return;
  const ratio = uncompressedBytes / Math.max(compressedBytes, 1);
  if (ratio > limits.maxCompressionRatio) {
    throw new OfficeExtractionError(
      "zip_bomb",
      `Office archive exceeds the ${limits.maxCompressionRatio}:1 decompression ratio limit`,
    );
  }
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let offset = bytes.byteLength - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === bytes.byteLength) {
      return offset;
    }
  }
  throw new OfficeExtractionError(
    "corrupt",
    "Office document is corrupt or missing ZIP end-of-central-directory record",
  );
}

function parseZipCentralDirectory(bytes: Uint8Array, limits: ZipLimits): Map<string, ZipEntry> {
  if (startsWithBytes(bytes, OLE2_SIGNATURE)) {
    throw new OfficeExtractionError(
      "encrypted",
      "Office document is password-protected or encrypted and cannot be read",
    );
  }
  if (bytes.byteLength < 22) {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document is corrupt or not a valid ZIP/OOXML archive",
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== ZIP_LOCAL_HEADER_SIGNATURE) {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document is corrupt or not a valid ZIP/OOXML archive",
    );
  }

  const eocdOffset = findEocdOffset(bytes, view);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new OfficeExtractionError("corrupt", "Multi-disk Office archives are not supported");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new OfficeExtractionError(
      "zip_bomb",
      "ZIP64 Office archives exceed supported limits and are not supported",
    );
  }
  if (totalEntries > limits.maxEntries) {
    throw new OfficeExtractionError(
      "zip_bomb",
      `Office archive exceeds the ${limits.maxEntries}-entry limit`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document has an invalid ZIP central directory",
    );
  }

  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map<string, ZipEntry>();
  let cursor = cdOffset;
  let declaredTotalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new OfficeExtractionError(
        "corrupt",
        "Office document has a truncated ZIP central directory",
      );
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_HEADER_SIGNATURE) {
      throw new OfficeExtractionError(
        "corrupt",
        "Office document has a corrupt ZIP central directory entry",
      );
    }

    const flags = view.getUint16(cursor + 8, true);
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) {
      throw new OfficeExtractionError(
        "corrupt",
        "Office document has a truncated ZIP entry header",
      );
    }

    let name: string;
    try {
      name = utf8.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    } catch {
      throw new OfficeExtractionError(
        "corrupt",
        "Office archive contains an invalid UTF-8 entry name",
      );
    }

    validateZipEntryName(name);

    const unixFileType = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixFileType === UNIX_SYMLINK_TYPE) {
      throw new OfficeExtractionError(
        "unsafe_archive",
        "Office archive contains a symbolic link entry",
      );
    }

    if ((flags & 0x01) !== 0) {
      throw new OfficeExtractionError(
        "encrypted",
        "Office document is password-protected or encrypted and cannot be read",
      );
    }

    if (uncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new OfficeExtractionError(
        "zip_bomb",
        `Office archive entry exceeds the ${limits.maxEntryUncompressedBytes}-byte decompressed limit`,
      );
    }

    declaredTotalUncompressed += uncompressedSize;
    if (declaredTotalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new OfficeExtractionError(
        "zip_bomb",
        `Office archive exceeds the ${limits.maxTotalUncompressedBytes}-byte total decompressed limit`,
      );
    }

    assertCompressionRatio(uncompressedSize, compressedSize, limits);

    if (localHeaderOffset + 30 > bytes.byteLength) {
      throw new OfficeExtractionError(
        "corrupt",
        "Office archive contains an out-of-bounds local file header",
      );
    }

    entries.set(name, {
      name,
      flags,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = entryEnd;
  }

  return entries;
}

function readZipEntryText(
  bytes: Uint8Array,
  entry: ZipEntry,
  limits: ZipLimits,
  budget: DecompressionBudget,
): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(entry.localHeaderOffset, true) !== ZIP_LOCAL_HEADER_SIGNATURE) {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document has a corrupt ZIP local file header",
    );
  }

  const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document has truncated compressed entry data",
    );
  }

  const allowedBytes = Math.min(limits.maxEntryUncompressedBytes, budget.remainingTotalBytes);
  const compressed = bytes.subarray(dataStart, dataEnd);
  let decompressed: Uint8Array;

  if (entry.compressionMethod === 0) {
    if (compressed.byteLength > allowedBytes) {
      throw new OfficeExtractionError(
        "zip_bomb",
        "Office archive exceeds decompressed size limits",
      );
    }
    decompressed = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      decompressed = inflateRawSync(compressed, { maxOutputLength: allowedBytes });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      const message = error instanceof Error ? error.message : String(error);
      if (
        code === "ERR_BUFFER_TOO_LARGE" ||
        /maxOutputLength|cannot create a Buffer larger|exceeded/i.test(message)
      ) {
        throw new OfficeExtractionError(
          "zip_bomb",
          "Office archive exceeds decompressed size limits",
        );
      }
      throw new OfficeExtractionError(
        "corrupt",
        "Office document contains corrupt compressed data",
      );
    }
  } else {
    throw new OfficeExtractionError(
      "corrupt",
      "Office document uses an unsupported ZIP compression method",
    );
  }

  if (
    decompressed.byteLength > limits.maxEntryUncompressedBytes ||
    decompressed.byteLength > budget.remainingTotalBytes
  ) {
    throw new OfficeExtractionError("zip_bomb", "Office archive exceeds decompressed size limits");
  }
  assertCompressionRatio(decompressed.byteLength, entry.compressedSize, limits);
  budget.remainingTotalBytes -= decompressed.byteLength;

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(decompressed);
  } catch {
    throw new OfficeExtractionError("corrupt", "Office XML entry is not valid UTF-8");
  }
  if (FORBIDDEN_XML_DECLARATION.test(text)) {
    throw new OfficeExtractionError(
      "unsafe_archive",
      "Office XML contains forbidden DOCTYPE or ENTITY declarations",
    );
  }
  return text.replaceAll("\0", "");
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    }
    switch (named) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return match;
    }
  });
}

function getXmlAttribute(tag: string, attrName: string): string | undefined {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  const raw = match?.[1] ?? match?.[2];
  return raw !== undefined ? decodeXmlEntities(raw) : undefined;
}

function extractWordParagraphText(paragraphXml: string): string {
  const parts: string[] = [];
  const tokenPattern = /<w:t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/w:t>)|<w:(tab|br|cr)(?:\s[^>]*)?\/>/g;
  for (const match of paragraphXml.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    } else if (match[2] === "tab") {
      parts.push("\t");
    } else if (match[2] !== undefined) {
      parts.push("\n");
    }
  }
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t\r\f\v]+/g, " ").trim())
    .join("\n")
    .trim();
}

function extractDocxText(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  limits: ZipLimits,
  budget: DecompressionBudget,
): string {
  const docEntry = entries.get("word/document.xml");
  if (!docEntry) {
    throw new OfficeExtractionError("corrupt", "DOCX archive is missing word/document.xml");
  }
  const xml = readZipEntryText(bytes, docEntry, limits, budget);
  const blocks: string[] = [];
  const blockPattern =
    /<w:tbl\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tbl>)|<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g;

  for (const match of xml.matchAll(blockPattern)) {
    const block = match[0];
    if (block.endsWith("/>")) continue;
    if (block.startsWith("<w:tbl")) {
      const rowTexts: string[] = [];
      for (const rowMatch of block.matchAll(/<w:tr\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:tr>)/g)) {
        if (!rowMatch[1]) continue;
        const cells: string[] = [];
        for (const cellMatch of rowMatch[1].matchAll(/<w:tc\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:tc>)/g)) {
          if (!cellMatch[1]) {
            cells.push("");
            continue;
          }
          const cellParagraphs: string[] = [];
          for (const pMatch of cellMatch[1].matchAll(/<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g)) {
            if (pMatch[0].endsWith("/>")) continue;
            const pText = extractWordParagraphText(pMatch[0]);
            if (pText) cellParagraphs.push(pText);
          }
          cells.push(cellParagraphs.join(" "));
        }
        const rowLine = cells.join(" | ").trim();
        if (rowLine && rowLine.replace(/[|\s]/g, "").length > 0) {
          rowTexts.push(rowLine);
        }
      }
      if (rowTexts.length > 0) {
        blocks.push(rowTexts.join("\n"));
      }
    } else {
      const pText = extractWordParagraphText(block);
      if (pText) blocks.push(pText);
    }
  }

  return blocks.join("\n\n").trim();
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  for (const siMatch of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const parts: string[] = [];
    for (const tMatch of siMatch[1]!.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
      parts.push(decodeXmlEntities(tMatch[1]!));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function resolveWorkbookTarget(target: string): string {
  const cleaned = target.replace(/^\/+/, "");
  return cleaned.startsWith("xl/") ? cleaned : `xl/${cleaned}`;
}

function discoverXlsxSheets(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  limits: ZipLimits,
  budget: DecompressionBudget,
): Array<{ name: string; path: string }> {
  const workbookEntry = entries.get("xl/workbook.xml");
  const relsEntry = entries.get("xl/_rels/workbook.xml.rels");

  if (workbookEntry && relsEntry) {
    const relMap = new Map<string, string>();
    const relsXml = readZipEntryText(bytes, relsEntry, limits, budget);
    for (const relMatch of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = getXmlAttribute(relMatch[0], "Id");
      const target = getXmlAttribute(relMatch[0], "Target");
      if (id && target) {
        relMap.set(id, resolveWorkbookTarget(target));
      }
    }

    const sheets: Array<{ name: string; path: string }> = [];
    const workbookXml = readZipEntryText(bytes, workbookEntry, limits, budget);
    for (const sheetMatch of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
      const name = getXmlAttribute(sheetMatch[0], "name") ?? `Sheet ${sheets.length + 1}`;
      const relId = getXmlAttribute(sheetMatch[0], "r:id");
      const targetPath = relId ? relMap.get(relId) : undefined;
      if (targetPath && entries.has(targetPath)) {
        sheets.push({ name, path: targetPath });
      }
    }
    if (sheets.length > 0) return sheets;
  }

  return [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const aNum = Number.parseInt(/sheet(\d+)\.xml$/i.exec(a)?.[1] ?? "0", 10);
      const bNum = Number.parseInt(/sheet(\d+)\.xml$/i.exec(b)?.[1] ?? "0", 10);
      return aNum - bNum;
    })
    .map((path, index) => ({ name: `Sheet ${index + 1}`, path }));
}

function extractXlsxText(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  limits: ZipLimits,
  budget: DecompressionBudget,
  maxSheets: number,
  maxRowsPerSheet: number,
): { text: string; truncatedNote?: string } {
  const sheets = discoverXlsxSheets(bytes, entries, limits, budget);
  if (sheets.length === 0) {
    throw new OfficeExtractionError("corrupt", "XLSX archive contains no readable worksheets");
  }

  const sharedStringsEntry = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsEntry
    ? parseSharedStrings(readZipEntryText(bytes, sharedStringsEntry, limits, budget))
    : [];

  const sheetLimit = Math.min(sheets.length, maxSheets);
  const sections: string[] = [];
  let truncatedRows = false;

  for (let i = 0; i < sheetLimit; i++) {
    const sheet = sheets[i]!;
    const sheetEntry = entries.get(sheet.path);
    if (!sheetEntry) continue;

    const xml = readZipEntryText(bytes, sheetEntry, limits, budget);
    const rows: string[] = [];
    let rowCount = 0;

    for (const rowMatch of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (!rowMatch[1]) continue;
      if (rowCount >= maxRowsPerSheet) {
        truncatedRows = true;
        break;
      }
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        if (!cellMatch[2]) continue;
        const attrs = cellMatch[1]!;
        const inner = cellMatch[2];
        const cellType = getXmlAttribute(`<c ${attrs}>`, "t");
        let value = "";

        if (cellType === "inlineStr") {
          const parts: string[] = [];
          for (const tMatch of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
            parts.push(decodeXmlEntities(tMatch[1]!));
          }
          value = parts.join("");
        } else {
          const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
          const rawValue = vMatch ? decodeXmlEntities(vMatch[1]!) : "";
          if (cellType === "s") {
            const idx = Number.parseInt(rawValue, 10);
            value = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? "") : "";
          } else if (cellType === "b") {
            value = rawValue === "1" ? "TRUE" : rawValue === "0" ? "FALSE" : rawValue;
          } else {
            value = rawValue;
          }
        }

        const normalized = value.replace(/\s+/g, " ").trim();
        if (normalized) cells.push(normalized);
      }
      if (cells.length > 0) {
        rows.push(cells.join(" | "));
        rowCount++;
      }
    }

    if (rows.length > 0) {
      sections.push(`## Sheet: ${sheet.name}\n${rows.join("\n")}`);
    }
  }

  const truncatedSheets = sheets.length > maxSheets;
  const notes: string[] = [];
  if (truncatedSheets) notes.push(`extracted ${sheetLimit} of ${sheets.length} sheets`);
  if (truncatedRows) notes.push(`capped at ${maxRowsPerSheet} rows per sheet`);

  return {
    text: sections.join("\n\n").trim(),
    ...(notes.length > 0 ? { truncatedNote: notes.join(", ") } : {}),
  };
}

function extractDrawingParagraphText(paragraphXml: string): string {
  const parts: string[] = [];
  const tokenPattern = /<a:t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/a:t>)|<a:br(?:\s[^>]*)?\/>/g;
  for (const match of paragraphXml.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    } else if (match[0].startsWith("<a:br")) {
      parts.push("\n");
    }
  }
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t\r\f\v]+/g, " ").trim())
    .join("\n")
    .trim();
}

function extractPptxText(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  limits: ZipLimits,
  budget: DecompressionBudget,
  maxSlides: number,
): { text: string; truncatedNote?: string } {
  const slidePaths = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const aNum = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? "0", 10);
      const bNum = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? "0", 10);
      return aNum - bNum;
    });

  if (slidePaths.length === 0) {
    throw new OfficeExtractionError("corrupt", "PPTX archive contains no readable slides");
  }

  const slideLimit = Math.min(slidePaths.length, maxSlides);
  const sections: string[] = [];

  for (let i = 0; i < slideLimit; i++) {
    const slideEntry = entries.get(slidePaths[i]!);
    if (!slideEntry) continue;

    const xml = readZipEntryText(bytes, slideEntry, limits, budget);
    const lines: string[] = [];

    for (const pMatch of xml.matchAll(/<a:p\b[^>]*?(?:\/>|>[\s\S]*?<\/a:p>)/g)) {
      if (pMatch[0].endsWith("/>")) continue;
      const text = extractDrawingParagraphText(pMatch[0]);
      if (text) lines.push(text);
    }

    if (lines.length > 0) {
      sections.push(`## Slide ${i + 1}\n${lines.join("\n")}`);
    }
  }

  return {
    text: sections.join("\n\n").trim(),
    ...(slidePaths.length > maxSlides
      ? { truncatedNote: `extracted ${slideLimit} of ${slidePaths.length} slides` }
      : {}),
  };
}

export function extractOfficeText(
  bytes: Uint8Array,
  mediaType: OfficeMediaType,
  options: OfficeExtractionOptions = {},
): OfficeExtractionResult {
  const maxBytes = options.maxBytes ?? OFFICE_LIMITS.maxBytes;
  const maxChars = Math.max(256, Math.floor(options.maxChars ?? OFFICE_LIMITS.maxChars));
  const maxSheets = Math.max(1, Math.floor(options.maxSheets ?? OFFICE_LIMITS.maxSheets));
  const maxRowsPerSheet = Math.max(
    1,
    Math.floor(options.maxRowsPerSheet ?? OFFICE_LIMITS.maxRowsPerSheet),
  );
  const maxSlides = Math.max(1, Math.floor(options.maxSlides ?? OFFICE_LIMITS.maxSlides));

  if (bytes.byteLength > maxBytes) {
    throw new OfficeExtractionError(
      "oversized",
      `Office document exceeds the ${maxBytes}-byte limit`,
    );
  }

  const zipLimits: ZipLimits = {
    maxEntries: Math.max(1, Math.floor(options.maxEntries ?? OFFICE_LIMITS.maxEntries)),
    maxEntryUncompressedBytes: Math.max(
      1024,
      Math.floor(options.maxEntryUncompressedBytes ?? OFFICE_LIMITS.maxEntryUncompressedBytes),
    ),
    maxTotalUncompressedBytes: Math.max(
      1024,
      Math.floor(options.maxTotalUncompressedBytes ?? OFFICE_LIMITS.maxTotalUncompressedBytes),
    ),
    maxCompressionRatio: Math.max(
      1,
      Math.floor(options.maxCompressionRatio ?? OFFICE_LIMITS.maxCompressionRatio),
    ),
    ratioMinUncompressedBytes: OFFICE_LIMITS.ratioMinUncompressedBytes,
  };

  const entries = parseZipCentralDirectory(bytes, zipLimits);
  const budget: DecompressionBudget = {
    remainingTotalBytes: zipLimits.maxTotalUncompressedBytes,
  };

  let extracted: string;
  let truncatedNote: string | undefined;

  if (mediaType === OFFICE_MEDIA_TYPES.docx) {
    extracted = extractDocxText(bytes, entries, zipLimits, budget);
  } else if (mediaType === OFFICE_MEDIA_TYPES.xlsx) {
    const result = extractXlsxText(bytes, entries, zipLimits, budget, maxSheets, maxRowsPerSheet);
    extracted = result.text;
    truncatedNote = result.truncatedNote;
  } else {
    const result = extractPptxText(bytes, entries, zipLimits, budget, maxSlides);
    extracted = result.text;
    truncatedNote = result.truncatedNote;
  }

  if (!extracted) {
    throw new OfficeExtractionError("empty", "Office document contains no extractable text");
  }

  let truncated = Boolean(truncatedNote);
  let text = extracted;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars).trimEnd();
    truncated = true;
    const charNote = `truncated at ${maxChars} characters`;
    truncatedNote = truncatedNote ? `${truncatedNote}; ${charNote}` : charNote;
  }

  if (truncated && truncatedNote) {
    text = `${text}\n[truncated: ${truncatedNote}]`;
  }

  return { text, truncated };
}
