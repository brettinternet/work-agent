import { getDocumentProxy } from "unpdf";

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

export const PDF_MEDIA_TYPE = "application/pdf";

export const PDF_LIMITS = {
  maxBytes: 5 * 1024 * 1024,
  maxPages: 50,
  maxChars: 32_000,
  timeoutMs: 15_000,
} as const;

export type PdfExtractionErrorCode = "oversized" | "encrypted" | "corrupt" | "empty" | "timeout";

export class PdfExtractionError extends Error {
  readonly code: PdfExtractionErrorCode;

  constructor(code: PdfExtractionErrorCode, message: string) {
    super(message);
    this.name = "PdfExtractionError";
    this.code = code;
  }
}

export interface PdfExtractionOptions {
  maxBytes?: number;
  maxPages?: number;
  maxChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PdfExtractionResult {
  text: string;
  title?: string;
  totalPages: number;
  extractedPages: number;
  truncated: boolean;
}

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"

function hasPdfSignature(bytes: Uint8Array): boolean {
  const searchLimit = Math.min(bytes.byteLength, 1024) - PDF_HEADER.length;
  for (let offset = 0; offset <= searchLimit; offset++) {
    if (
      bytes[offset] === PDF_HEADER[0] &&
      bytes[offset + 1] === PDF_HEADER[1] &&
      bytes[offset + 2] === PDF_HEADER[2] &&
      bytes[offset + 3] === PDF_HEADER[3] &&
      bytes[offset + 4] === PDF_HEADER[4]
    ) {
      return true;
    }
  }
  return false;
}

function classifyPdfError(error: unknown, timedOut: boolean): PdfExtractionError {
  if (error instanceof PdfExtractionError) return error;
  if (timedOut) {
    return new PdfExtractionError("timeout", "PDF text extraction timed out");
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "PasswordException" || /\b(?:password|encrypted)\b/i.test(message)) {
    return new PdfExtractionError(
      "encrypted",
      "PDF is password-protected or encrypted and cannot be read",
    );
  }
  return new PdfExtractionError("corrupt", "PDF is corrupt or unreadable");
}

function extractPageText(items: readonly unknown[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("str" in item)) continue;
    const raw = (item as { str?: unknown }).str;
    if (typeof raw !== "string") continue;
    const cleaned = raw.replaceAll("\0", "");
    if (cleaned) {
      parts.push(cleaned);
    }
    const hasEOL = "hasEOL" in item && Boolean((item as { hasEOL?: unknown }).hasEOL);
    if (hasEOL) {
      parts.push("\n");
    } else if (cleaned && !cleaned.endsWith(" ")) {
      parts.push(" ");
    }
  }
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t\r\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new PdfExtractionError("timeout", "PDF text extraction timed out"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new PdfExtractionError("timeout", "PDF text extraction timed out"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function extractPdfText(
  bytes: Uint8Array,
  options: PdfExtractionOptions = {},
): Promise<PdfExtractionResult> {
  const maxBytes = options.maxBytes ?? PDF_LIMITS.maxBytes;
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? PDF_LIMITS.maxPages));
  const maxChars = Math.max(256, Math.floor(options.maxChars ?? PDF_LIMITS.maxChars));
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? PDF_LIMITS.timeoutMs));

  if (bytes.byteLength > maxBytes) {
    throw new PdfExtractionError("oversized", `PDF exceeds the ${maxBytes}-byte limit`);
  }
  if (!hasPdfSignature(bytes)) {
    throw new PdfExtractionError("corrupt", "PDF is corrupt or not a valid PDF file");
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new PdfExtractionError("timeout", "PDF text extraction timed out"));
  }, timeoutMs);
  const onCallerAbort = () => {
    timedOut = true;
    controller.abort(
      options.signal?.reason ?? new PdfExtractionError("timeout", "PDF text extraction timed out"),
    );
  };
  if (options.signal?.aborted) {
    clearTimeout(timer);
    throw new PdfExtractionError("timeout", "PDF text extraction timed out");
  }
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  let doc: PdfDocument | undefined;
  try {
    const copy = new Uint8Array(bytes);
    doc = await raceWithSignal(getDocumentProxy(copy, { verbosity: 0 }), controller.signal);

    const totalPages = doc.numPages;
    if (!Number.isSafeInteger(totalPages) || totalPages <= 0) {
      throw new PdfExtractionError("corrupt", "PDF is corrupt or contains no pages");
    }

    let title: string | undefined;
    try {
      const meta = await raceWithSignal(doc.getMetadata(), controller.signal);
      const rawTitle = (meta.info as { Title?: unknown } | undefined)?.Title;
      if (typeof rawTitle === "string") {
        const normalizedTitle = rawTitle.replaceAll("\0", "").replace(/\s+/g, " ").trim();
        if (normalizedTitle) title = normalizedTitle;
      }
    } catch {
      // Metadata is optional; ignore malformed info dictionaries.
    }

    const pageLimit = Math.min(totalPages, maxPages);
    const pageTexts: string[] = [];
    let extractedPages = 0;
    let totalChars = 0;
    let truncatedByChars = false;

    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber++) {
      if (controller.signal.aborted) {
        throw new PdfExtractionError("timeout", "PDF text extraction timed out");
      }
      const page = await raceWithSignal(doc.getPage(pageNumber), controller.signal);
      try {
        const content = await raceWithSignal(page.getTextContent(), controller.signal);
        const pageText = extractPageText(content.items);
        extractedPages = pageNumber;
        if (!pageText) continue;

        const separatorLength = pageTexts.length > 0 ? 2 : 0;
        const remaining = maxChars - totalChars - separatorLength;
        if (remaining <= 0) {
          truncatedByChars = true;
          break;
        }
        if (pageText.length > remaining) {
          pageTexts.push(pageText.slice(0, remaining).trimEnd());
          totalChars = maxChars;
          truncatedByChars = true;
          break;
        }
        pageTexts.push(pageText);
        totalChars += separatorLength + pageText.length;
      } finally {
        page.cleanup();
      }
    }

    const combined = pageTexts.join("\n\n").trim();
    if (!combined) {
      throw new PdfExtractionError(
        "empty",
        "PDF contains no extractable text (it may be scanned or image-only)",
      );
    }

    const truncatedByPages = totalPages > maxPages;
    const truncated = truncatedByChars || truncatedByPages;
    const text = truncated
      ? `${combined}\n[truncated: extracted ${extractedPages} of ${totalPages} pages]`
      : combined;

    return {
      text,
      ...(title ? { title } : {}),
      totalPages,
      extractedPages,
      truncated,
    };
  } catch (error) {
    throw classifyPdfError(error, timedOut || controller.signal.aborted);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
    if (doc) {
      try {
        if ("destroy" in doc && typeof doc.destroy === "function") {
          await doc.destroy();
        } else {
          await doc.cleanup();
        }
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
