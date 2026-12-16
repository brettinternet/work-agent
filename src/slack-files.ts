import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";
import { Resvg, renderAsync } from "@resvg/resvg-js";
import type { App } from "@slack/bolt";
import type { AgentAttachment } from "./agent.ts";
import {
  HEIF_MEDIA_TYPES,
  type HeifMediaType,
  IMAGE_MEDIA_TYPES,
  isHeifMediaType,
  isImageMediaType,
  SVG_MEDIA_TYPE,
  validateHeifSignature,
  validateImageSignature,
} from "./image-signature.ts";
import {
  extractOfficeText,
  isOfficeMediaType,
  OFFICE_LIMITS,
  OFFICE_MEDIA_TYPES,
} from "./office-files.ts";
import { extractPdfContent, PDF_LIMITS, PDF_MEDIA_TYPE, PdfExtractionError } from "./pdf.ts";

export {
  HEIF_MEDIA_TYPES,
  IMAGE_MEDIA_TYPES,
  OFFICE_MEDIA_TYPES,
  SVG_MEDIA_TYPE,
  validateHeifSignature,
  validateImageSignature,
};

export const SLACK_FILE_LIMITS = {
  maxFiles: 4,
  maxImageAttachments: 4,
  maxTextBytes: 1 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxSvgBytes: 1 * 1024 * 1024,
  maxSvgDimension: 2048,
  maxSvgPixels: 2048 * 2048,
  svgTimeoutMs: 10_000,
  maxHeifDimension: 8192,
  maxHeifPixels: 50_000_000,
  maxHeifOutputDimension: 2048,
  heifTimeoutMs: 15_000,
  maxPdfBytes: PDF_LIMITS.maxBytes,
  maxPdfPages: PDF_LIMITS.maxPages,
  maxPdfChars: PDF_LIMITS.maxChars,
  maxPdfRasterPages: PDF_LIMITS.maxRasterPages,
  maxPdfRasterBytes: PDF_LIMITS.maxRasterBytes,
  pdfTimeoutMs: PDF_LIMITS.timeoutMs,
  maxOfficeBytes: OFFICE_LIMITS.maxBytes,
  maxOfficeChars: OFFICE_LIMITS.maxChars,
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
      } else if (mediaType === SVG_MEDIA_TYPE) {
        if (usedImages >= SLACK_FILE_LIMITS.maxImageAttachments) {
          throw new Error(
            `per-turn image limit (${SLACK_FILE_LIMITS.maxImageAttachments}) exceeded`,
          );
        }
        const png = await rasterizeSvgToPng(downloaded, {
          maxBytes: SLACK_FILE_LIMITS.maxSvgBytes,
          maxDimension: SLACK_FILE_LIMITS.maxSvgDimension,
          maxPixels: SLACK_FILE_LIMITS.maxSvgPixels,
          maxOutputBytes: SLACK_FILE_LIMITS.maxImageBytes,
          timeoutMs: SLACK_FILE_LIMITS.svgTimeoutMs,
          signal,
        });
        attachments.push({
          kind: "image",
          name,
          mediaType: "image/png",
          data: Buffer.from(png).toString("base64"),
        });
        usedImages += 1;
      } else if (isHeifMediaType(mediaType)) {
        if (usedImages >= SLACK_FILE_LIMITS.maxImageAttachments) {
          throw new Error(
            `per-turn image limit (${SLACK_FILE_LIMITS.maxImageAttachments}) exceeded`,
          );
        }
        const png = await convertHeifToPng(downloaded, mediaType, {
          maxDimension: SLACK_FILE_LIMITS.maxHeifDimension,
          maxPixels: SLACK_FILE_LIMITS.maxHeifPixels,
          maxOutputDimension: SLACK_FILE_LIMITS.maxHeifOutputDimension,
          maxOutputBytes: SLACK_FILE_LIMITS.maxImageBytes,
          timeoutMs: SLACK_FILE_LIMITS.heifTimeoutMs,
          signal,
        });
        attachments.push({
          kind: "image",
          name,
          mediaType: "image/png",
          data: Buffer.from(png).toString("base64"),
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
      } else if (isOfficeMediaType(mediaType)) {
        const office = extractOfficeText(downloaded, mediaType, {
          maxBytes: SLACK_FILE_LIMITS.maxOfficeBytes,
          maxChars: SLACK_FILE_LIMITS.maxOfficeChars,
        });
        attachments.push({ kind: "text", name, mediaType, text: office.text });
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
    (!isTextMediaType(mediaType) &&
      !isImageMediaType(mediaType) &&
      mediaType !== SVG_MEDIA_TYPE &&
      !isHeifMediaType(mediaType) &&
      mediaType !== PDF_MEDIA_TYPE &&
      !isOfficeMediaType(mediaType))
  ) {
    throw new Error(`unsupported MIME type ${value ?? "unknown"}`);
  }
  return mediaType;
}

function byteLimitFor(mediaType: string): number {
  if (isImageMediaType(mediaType) || isHeifMediaType(mediaType)) {
    return SLACK_FILE_LIMITS.maxImageBytes;
  }
  if (mediaType === SVG_MEDIA_TYPE) return SLACK_FILE_LIMITS.maxSvgBytes;
  if (mediaType === PDF_MEDIA_TYPE) return SLACK_FILE_LIMITS.maxPdfBytes;
  if (isOfficeMediaType(mediaType)) return SLACK_FILE_LIMITS.maxOfficeBytes;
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

const SVG_FORBIDDEN_DECLARATION = /<!\s*(?:doctype|entity)\b/i;
const SVG_ROOT_PREFIX = /^(?:\uFEFF)?(?:\s|<!--[\s\S]*?-->|<\?[\s\S]*?\?>)*<svg\b/i;

export function sanitizeSvg(rawSvg: string): string {
  if (rawSvg.includes("\0")) {
    throw new Error("SVG contains a NUL byte");
  }
  if (SVG_FORBIDDEN_DECLARATION.test(rawSvg)) {
    throw new Error("SVG contains forbidden DOCTYPE or ENTITY declarations");
  }
  if (!SVG_ROOT_PREFIX.test(rawSvg)) {
    throw new Error("content does not match image/svg+xml");
  }

  return rawSvg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject\s*>/gi, "")
    .replace(/<foreignObject\b[^>]*\/>/gi, "")
    .replace(/<image\b[^>]*>[\s\S]*?<\/image\s*>/gi, "")
    .replace(/<image\b[^>]*\/>/gi, "")
    .replace(/<feImage\b[^>]*>[\s\S]*?<\/feImage\s*>/gi, "")
    .replace(/<feImage\b[^>]*\/>/gi, "")
    .replace(/@import\b[^;{}]*(?:;|$)/gi, "")
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (match, d, s, u) => {
      const target = String(d ?? s ?? u ?? "").trim();
      return target.startsWith("#") ? match : "none";
    })
    .replace(/\s(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (match, d, s) => {
      const target = String(d ?? s ?? "").trim();
      return target.startsWith("#") ? match : "";
    });
}

export interface SvgRasterizeOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
  maxOutputBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function rasterizeSvgToPng(
  bytes: Uint8Array,
  options: SvgRasterizeOptions = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? SLACK_FILE_LIMITS.maxSvgBytes;
  const maxDimension = Math.max(
    1,
    Math.floor(options.maxDimension ?? SLACK_FILE_LIMITS.maxSvgDimension),
  );
  const maxPixels = Math.max(1, Math.floor(options.maxPixels ?? SLACK_FILE_LIMITS.maxSvgPixels));
  const maxOutputBytes = options.maxOutputBytes ?? SLACK_FILE_LIMITS.maxImageBytes;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? SLACK_FILE_LIMITS.svgTimeoutMs));

  if (bytes.byteLength > maxBytes) {
    throw new Error(`SVG exceeds the ${maxBytes}-byte limit`);
  }

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("SVG is not valid UTF-8");
  }

  const sanitized = sanitizeSvg(decoded);

  const baseOptions = {
    font: {
      loadSystemFonts: false,
      fontFiles: [] as string[],
      fontDirs: [] as string[],
    },
    logLevel: "off" as const,
  };

  let probe: Resvg;
  try {
    probe = new Resvg(sanitized, baseOptions);
  } catch {
    throw new Error("SVG is malformed or could not be parsed");
  }

  const width = probe.width;
  const height = probe.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("SVG has invalid or zero dimensions");
  }

  let fitTo:
    | { mode: "original" }
    | { mode: "width"; value: number }
    | { mode: "height"; value: number } = { mode: "original" };

  if (width > maxDimension || height > maxDimension) {
    if (width >= height) {
      const scaledHeight = Math.round(height * (maxDimension / width));
      if (scaledHeight < 1) {
        throw new Error("SVG aspect ratio exceeds supported dimension limits");
      }
      fitTo = { mode: "width", value: maxDimension };
    } else {
      const scaledWidth = Math.round(width * (maxDimension / height));
      if (scaledWidth < 1) {
        throw new Error("SVG aspect ratio exceeds supported dimension limits");
      }
      fitTo = { mode: "height", value: maxDimension };
    }
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  let rendered: Awaited<ReturnType<typeof renderAsync>>;
  try {
    rendered = await renderAsync(sanitized, { ...baseOptions, fitTo }, requestSignal);
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    if (timeoutSignal.aborted) {
      throw new Error("SVG rasterization timed out");
    }
    throw new Error("SVG is malformed or failed to rasterize");
  }

  if (
    rendered.width <= 0 ||
    rendered.height <= 0 ||
    rendered.width > maxDimension ||
    rendered.height > maxDimension ||
    rendered.width * rendered.height > maxPixels
  ) {
    throw new Error("rasterized SVG exceeds dimension limits");
  }

  const png = new Uint8Array(rendered.asPng());
  if (png.byteLength > maxOutputBytes) {
    throw new Error(`rasterized SVG exceeds the ${maxOutputBytes}-byte limit`);
  }
  validateImageSignature(png, "image/png");
  return png;
}

interface LibheifImage {
  get_width(): number;
  get_height(): number;
  display(
    displayData: { data: Uint8ClampedArray; width: number; height: number },
    callback: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void,
  ): void;
  free(): void;
}

interface LibheifModule {
  HeifDecoder: new () => {
    decode(data: Uint8Array): LibheifImage[];
  };
}

const require = createRequire(import.meta.url);
let cachedLibheif: LibheifModule | undefined;

function loadLibheif(): LibheifModule {
  if (!cachedLibheif) {
    cachedLibheif = require("libheif-js/wasm-bundle") as LibheifModule;
  }
  return cachedLibheif;
}

export interface HeifConvertOptions {
  maxDimension?: number;
  maxPixels?: number;
  maxOutputDimension?: number;
  maxOutputBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function convertHeifToPng(
  bytes: Uint8Array,
  mediaType: HeifMediaType,
  options: HeifConvertOptions = {},
): Promise<Uint8Array> {
  validateHeifSignature(bytes, mediaType);

  const maxDimension = Math.max(
    1,
    Math.floor(options.maxDimension ?? SLACK_FILE_LIMITS.maxHeifDimension),
  );
  const maxPixels = Math.max(1, Math.floor(options.maxPixels ?? SLACK_FILE_LIMITS.maxHeifPixels));
  const maxOutputDimension = Math.max(
    1,
    Math.floor(options.maxOutputDimension ?? SLACK_FILE_LIMITS.maxHeifOutputDimension),
  );
  const maxOutputBytes = options.maxOutputBytes ?? SLACK_FILE_LIMITS.maxImageBytes;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? SLACK_FILE_LIMITS.heifTimeoutMs));

  if (options.signal?.aborted) throw options.signal.reason;

  const libheif = loadLibheif();
  const decoder = new libheif.HeifDecoder();
  let images: LibheifImage[];
  try {
    images = decoder.decode(bytes);
  } catch {
    throw new Error(`failed to decode ${mediaType} image`);
  }
  if (!images || images.length === 0) {
    throw new Error(`${mediaType} image is corrupt or contains no decodable frames`);
  }

  const primary = images[0]!;
  try {
    const width = primary.get_width();
    const height = primary.get_height();
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error(`${mediaType} image has invalid dimensions`);
    }
    if (width > maxDimension || height > maxDimension || width * height > maxPixels) {
      throw new Error(`${mediaType} image exceeds maximum dimension limits`);
    }

    const rgba = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${mediaType} image decoding timed out`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(options.signal?.reason ?? new Error("aborted"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      primary.display({ data: rgba, width, height }, (displayData) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (!displayData) {
          reject(new Error(`${mediaType} image is corrupt or unreadable`));
          return;
        }
        resolve();
      });
    });

    const fitted =
      width > maxOutputDimension || height > maxOutputDimension
        ? downsampleRgba(rgba, width, height, maxOutputDimension)
        : { data: rgba, width, height };

    const png = encodeRgbaToPng(fitted.data, fitted.width, fitted.height);
    if (png.byteLength > maxOutputBytes) {
      throw new Error(`converted ${mediaType} image exceeds the ${maxOutputBytes}-byte limit`);
    }
    validateImageSignature(png, "image/png");
    return png;
  } finally {
    for (const image of images) {
      try {
        image.free();
      } catch {
        // Ignore cleanup errors for already-freed handles.
      }
    }
  }
}

function downsampleRgba(
  src: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  maxDimension: number,
): { data: Uint8ClampedArray; width: number; height: number } {
  const scale = Math.min(maxDimension / srcWidth, maxDimension / srcHeight);
  const dstWidth = Math.max(1, Math.round(srcWidth * scale));
  const dstHeight = Math.max(1, Math.round(srcHeight * scale));
  const dst = new Uint8ClampedArray(dstWidth * dstHeight * 4);

  for (let y = 0; y < dstHeight; y++) {
    const srcY = Math.min(srcHeight - 1, Math.floor((y * srcHeight) / dstHeight));
    for (let x = 0; x < dstWidth; x++) {
      const srcX = Math.min(srcWidth - 1, Math.floor((x * srcWidth) / dstWidth));
      const srcIdx = (srcY * srcWidth + srcX) * 4;
      const dstIdx = (y * dstWidth + x) * 4;
      dst[dstIdx] = src[srcIdx]!;
      dst[dstIdx + 1] = src[srcIdx + 1]!;
      dst[dstIdx + 2] = src[srcIdx + 2]!;
      dst[dstIdx + 3] = src[srcIdx + 3]!;
    }
  }
  return { data: dst, width: dstWidth, height: dstHeight };
}

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Uint8Array, data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of type) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  for (const byte of data) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(typeName: string, data: Uint8Array): Uint8Array {
  const type = Buffer.from(typeName, "ascii");
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  view.setUint32(0, data.byteLength, false);
  chunk.set(type, 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(type, data), false);
  return chunk;
}

function encodeRgbaToPng(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = new Uint8Array(deflateSync(raw));
  const chunks = [
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ];

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
