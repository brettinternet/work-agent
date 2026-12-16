import type { App } from "@slack/bolt";
import type { AgentAttachment } from "./agent.ts";
import { IMAGE_MEDIA_TYPES, isImageMediaType, validateImageSignature } from "./image-signature.ts";
import { extractPdfContent, PDF_LIMITS, PDF_MEDIA_TYPE, PdfExtractionError } from "./pdf.ts";

export { IMAGE_MEDIA_TYPES, validateImageSignature };

export const SLACK_FILE_LIMITS = {
  maxFiles: 4,
  maxImageAttachments: 4,
  maxTextBytes: 1 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxPdfBytes: PDF_LIMITS.maxBytes,
  maxPdfPages: PDF_LIMITS.maxPages,
  maxPdfChars: PDF_LIMITS.maxChars,
  maxPdfRasterPages: PDF_LIMITS.maxRasterPages,
  maxPdfRasterBytes: PDF_LIMITS.maxRasterBytes,
  pdfTimeoutMs: PDF_LIMITS.timeoutMs,
  maxTotalBytes: 10 * 1024 * 1024,
  maxFilenameLength: 255,
  maxUrlLength: 2_048,
  downloadTimeoutMs: 30_000,
} as const;

const SAFE_TEXT_MEDIA_TYPE_PATTERN = /^text\/[a-z0-9][a-z0-9.+-]{0,63}$/;
const SAFE_STRUCTURED_APPLICATION_PATTERN =
  /^application\/[a-z0-9][a-z0-9.+-]{0,63}\+(?:json|xml)$/;

const TEXT_APPLICATION_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/typescript",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "application/x-ndjson",
]);

export function isTextMediaType(mediaType: string): boolean {
  return (
    SAFE_TEXT_MEDIA_TYPE_PATTERN.test(mediaType) ||
    TEXT_APPLICATION_MEDIA_TYPES.has(mediaType) ||
    SAFE_STRUCTURED_APPLICATION_PATTERN.test(mediaType)
  );
}

interface SlackFileReference {
  id?: string;
}

interface SlackFileInfo {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

export interface SlackFileIngestionResult {
  attachments: AgentAttachment[];
  warnings: string[];
}

export async function ingestSlackFiles(
  client: App["client"],
  botToken: string,
  files: readonly SlackFileReference[],
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SlackFileIngestionResult> {
  const attachments: AgentAttachment[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;
  let usedImages = 0;

  for (const [index, reference] of files.entries()) {
    if (signal?.aborted) throw signal.reason;
    if (index >= SLACK_FILE_LIMITS.maxFiles) {
      warnings.push(
        `Ignored additional file: at most ${SLACK_FILE_LIMITS.maxFiles} files are allowed.`,
      );
      break;
    }
    if (!reference.id) {
      warnings.push("Ignored a file without a Slack file ID.");
      continue;
    }

    try {
      const response = await client.files.info({ file: reference.id });
      if (signal?.aborted) throw signal.reason;
      const file = response.file as SlackFileInfo | undefined;
      if (!file) throw new Error("Slack returned no file metadata");

      const name = validateFilename(file.name);
      const mediaType = normalizeMediaType(file.mimetype);
      const byteLimit = byteLimitFor(mediaType);
      if (!Number.isSafeInteger(file.size) || file.size! < 0) {
        throw new Error("Slack returned an invalid file size");
      }
      if (file.size! > byteLimit) throw new Error(`file exceeds the ${byteLimit}-byte limit`);
      if (totalBytes + file.size! > SLACK_FILE_LIMITS.maxTotalBytes) {
        throw new Error(`files exceed the ${SLACK_FILE_LIMITS.maxTotalBytes}-byte total limit`);
      }

      const url = validateDownloadUrl(file.url_private_download ?? file.url_private);
      const downloadLimit = Math.min(byteLimit, SLACK_FILE_LIMITS.maxTotalBytes - totalBytes);
      const downloaded = await downloadFile(url, botToken, downloadLimit, fetchImpl, signal);
      if (totalBytes + downloaded.byteLength > SLACK_FILE_LIMITS.maxTotalBytes) {
        throw new Error(`files exceed the ${SLACK_FILE_LIMITS.maxTotalBytes}-byte total limit`);
      }

      if (isImageMediaType(mediaType)) {
        if (usedImages >= SLACK_FILE_LIMITS.maxImageAttachments) {
          throw new Error(
            `per-turn image limit (${SLACK_FILE_LIMITS.maxImageAttachments}) exceeded`,
          );
        }
        validateImageSignature(downloaded, mediaType);
        attachments.push({
          kind: "image",
          name,
          mediaType,
          data: Buffer.from(downloaded).toString("base64"),
        });
        usedImages += 1;
      } else if (mediaType === PDF_MEDIA_TYPE) {
        const remainingImages = SLACK_FILE_LIMITS.maxImageAttachments - usedImages;
        let pdf: Awaited<ReturnType<typeof extractPdfContent>>;
        try {
          pdf = await extractPdfContent(downloaded, {
            maxBytes: SLACK_FILE_LIMITS.maxPdfBytes,
            maxPages: SLACK_FILE_LIMITS.maxPdfPages,
            maxChars: SLACK_FILE_LIMITS.maxPdfChars,
            rasterFallback: remainingImages > 0,
            maxRasterPages: Math.min(
              SLACK_FILE_LIMITS.maxPdfRasterPages,
              Math.max(1, remainingImages),
            ),
            maxRasterBytes: SLACK_FILE_LIMITS.maxPdfRasterBytes,
            timeoutMs: SLACK_FILE_LIMITS.pdfTimeoutMs,
            signal,
          });
        } catch (error) {
          if (
            remainingImages <= 0 &&
            error instanceof PdfExtractionError &&
            error.code === "empty"
          ) {
            throw new Error(
              `per-turn image limit (${SLACK_FILE_LIMITS.maxImageAttachments}) reached before rasterizing scanned PDF`,
            );
          }
          throw error;
        }
        if (pdf.kind === "text") {
          attachments.push({ kind: "text", name, mediaType, text: pdf.text });
        } else {
          attachments.push({
            kind: "pdf-images",
            name,
            mediaType: PDF_MEDIA_TYPE,
            ...(pdf.title ? { title: pdf.title } : {}),
            totalPages: pdf.totalPages,
            renderedPages: pdf.renderedPages,
            omittedPages: pdf.omittedPages,
            truncated: pdf.truncated,
            pages: pdf.pages.map((page) => ({
              pageNumber: page.pageNumber,
              mediaType: page.mediaType,
              data: Buffer.from(page.data).toString("base64"),
            })),
          });
          usedImages += pdf.pages.length;
          if (pdf.omittedPages > 0) {
            warnings.push(
              `PDF ${name} had no extractable text; rasterized ${pdf.renderedPages} of ${pdf.totalPages} pages (${pdf.omittedPages} omitted).`,
            );
          }
        }
      } else {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(downloaded);
        if (text.includes("\0")) throw new Error("text file contains a NUL byte");
        attachments.push({ kind: "text", name, mediaType, text });
      }
      totalBytes += downloaded.byteLength;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Ignored Slack file ${reference.id}: ${message}.`);
    }
  }

  return { attachments, warnings };
}

function validateFilename(value: string | undefined): string {
  if (!value) throw new Error("file has no name");
  if (
    value.length > SLACK_FILE_LIMITS.maxFilenameLength ||
    value === "." ||
    value === ".." ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject path separators and ASCII control characters in attachment filenames
    /[\\/\0-\x1f\x7f]/.test(value)
  ) {
    throw new Error("file name is unsafe or too long");
  }
  return value;
}

function normalizeMediaType(value: string | undefined): string {
  const mediaType = value?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    !mediaType ||
    (!isTextMediaType(mediaType) && !isImageMediaType(mediaType) && mediaType !== PDF_MEDIA_TYPE)
  ) {
    throw new Error(`unsupported MIME type ${value ?? "unknown"}`);
  }
  return mediaType;
}

function byteLimitFor(mediaType: string): number {
  if (isImageMediaType(mediaType)) return SLACK_FILE_LIMITS.maxImageBytes;
  if (mediaType === PDF_MEDIA_TYPE) return SLACK_FILE_LIMITS.maxPdfBytes;
  return SLACK_FILE_LIMITS.maxTextBytes;
}

function validateDownloadUrl(value: string | undefined): URL {
  if (!value || value.length > SLACK_FILE_LIMITS.maxUrlLength) {
    throw new Error("file download URL is missing or too long");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "files.slack.com" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443")
  ) {
    throw new Error("file download URL is not an approved Slack URL");
  }
  return url;
}

async function downloadFile(
  url: URL,
  botToken: string,
  limit: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const timeoutSignal = AbortSignal.timeout(SLACK_FILE_LIMITS.downloadTimeoutMs);
  const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${botToken}` },
    redirect: "error",
    signal: requestSignal,
  });
  if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`);

  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new Error("download returned an invalid Content-Length");
    }
    if (declared > limit) throw new Error(`file exceeds the ${limit}-byte limit`);
  }
  if (!response.body) throw new Error("download returned no content");

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error(`file exceeds the ${limit}-byte limit`);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
