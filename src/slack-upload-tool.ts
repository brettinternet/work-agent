import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  type ConversationId,
  defineExtension,
  defineTool,
  type Extension,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Resvg } from "@resvg/resvg-js";
import { Type } from "typebox";
import type { ImageMediaType, OutboundFileUpload, OutboundFileUploadReceipt } from "./agent.ts";
import { validateImageSignature } from "./image-signature.ts";
import { redactSecrets } from "./secret-redaction.ts";
import { isSensitiveRelativePath } from "./sensitive-paths.ts";
import { sanitizeOutboundFilename } from "./slack-delivery.ts";
import { isPathInWorkspace, isSensitiveWorkspacePath } from "./workspace-policy.ts";

export const SLACK_UPLOAD_TOOL = "slack_upload_file";

export const MAX_WORKSPACE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_GENERATED_TEXT_BYTES = 512 * 1024;
export const MAX_DIAGRAM_SVG_BYTES = 256 * 1024;
export const MAX_DIAGRAM_SVG_DIMENSION = 2400;
export const MAX_DIAGRAM_RENDER_WIDTH = 1800;

export type GeneratedTextFormat = "markdown" | "csv" | "json" | "plain";

export type GeneratedTextMediaType =
  | "text/markdown"
  | "text/csv"
  | "application/json"
  | "text/plain";

const TEXT_FORMAT_MEDIA_TYPES: Record<GeneratedTextFormat, GeneratedTextMediaType> = {
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  plain: "text/plain",
};

export type OutboundFileSender = (
  file: OutboundFileUpload,
  signal?: AbortSignal,
  conversationId?: ConversationId,
) => Promise<OutboundFileUploadReceipt>;

export function detectImageMediaTypeFromBytes(data: Uint8Array): ImageMediaType | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function normalizeRelativeWorkspacePath(rawPath: string): {
  normalizedRelative: string;
  parts: string[];
} {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("Workspace image path must be a non-empty relative path");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and null bytes in paths
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new Error("Workspace image path contains invalid control characters");
  }
  const trimmed = rawPath.trim();
  if (
    trimmed.startsWith("@") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    /^file:\/\//i.test(trimmed) ||
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new Error("Workspace image path must be relative to the workspace root");
  }

  const rawParts = trimmed
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (rawParts.length === 0) {
    throw new Error("Workspace image path must point to a file inside the workspace");
  }
  if (rawParts.some((segment) => segment === "..")) {
    throw new Error("Workspace image path must not contain parent directory traversal");
  }
  return {
    normalizedRelative: rawParts.join("/"),
    parts: rawParts,
  };
}

async function readHandleBounded(handle: FileHandle, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  while (true) {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await handle.read(buffer, 0, chunkSize, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new Error(`Workspace image exceeds maximum size of ${maxBytes} bytes`);
    }
    chunks.push(bytesRead === chunkSize ? buffer : buffer.subarray(0, bytesRead));
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

/**
 * Reads an existing workspace image fail-closed after enforcing relative-path confinement,
 * workspace-policy.ts, sensitive-paths.ts, symlink/O_NOFOLLOW checks, byte cap, and magic bytes.
 */
export async function readWorkspaceImageForUpload(
  workspace: string,
  rawPath: string,
  overrideFilename?: string,
): Promise<{ data: Uint8Array; mediaType: ImageMediaType; filename: string }> {
  const { normalizedRelative, parts } = normalizeRelativeWorkspacePath(rawPath);

  if (isSensitiveRelativePath(normalizedRelative)) {
    throw new Error("Access to sensitive workspace paths is blocked");
  }
  if (!isPathInWorkspace(normalizedRelative, workspace)) {
    throw new Error(`Path is outside the configured workspace: ${normalizedRelative}`);
  }
  if (isSensitiveWorkspacePath(normalizedRelative, workspace)) {
    throw new Error("Access to sensitive workspace paths is blocked");
  }

  const canonicalWorkspace = await realpath(workspace);

  // Reject symlinks along intermediate directories before opening with O_NOFOLLOW.
  let current = canonicalWorkspace;
  for (const segment of parts.slice(0, -1)) {
    current = join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Workspace image not found: ${normalizedRelative}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error("Symlinks cannot be uploaded from the workspace");
    }
    if (!info.isDirectory()) {
      throw new Error(`Workspace path is not a regular file: ${normalizedRelative}`);
    }
  }

  const candidatePath = join(canonicalWorkspace, ...parts);
  let handle: FileHandle;
  try {
    handle = await open(candidatePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error("Symlinks cannot be uploaded from the workspace");
    }
    if (code === "ENOENT") {
      throw new Error(`Workspace image not found: ${normalizedRelative}`);
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Workspace path is not a regular file: ${normalizedRelative}`);
    }
    if (stat.size <= 0) {
      throw new Error(`Workspace image is empty: ${normalizedRelative}`);
    }
    if (stat.size > MAX_WORKSPACE_IMAGE_BYTES) {
      throw new Error(`Workspace image exceeds maximum size of ${MAX_WORKSPACE_IMAGE_BYTES} bytes`);
    }

    const canonicalFile = await realpath(candidatePath);
    const canonicalRelative = relative(canonicalWorkspace, canonicalFile);
    if (!canonicalRelative || canonicalRelative.startsWith("..") || isAbsolute(canonicalRelative)) {
      throw new Error(`Path is outside the configured workspace: ${normalizedRelative}`);
    }
    if (isSensitiveRelativePath(canonicalRelative)) {
      throw new Error("Access to sensitive workspace paths is blocked");
    }

    const data = await readHandleBounded(handle, MAX_WORKSPACE_IMAGE_BYTES);
    if (data.byteLength === 0) {
      throw new Error(`Workspace image is empty: ${normalizedRelative}`);
    }

    const mediaType = detectImageMediaTypeFromBytes(data);
    if (!mediaType) {
      throw new Error(
        `Workspace file does not match a supported image signature (PNG, JPEG, GIF, WebP): ${normalizedRelative}`,
      );
    }
    validateImageSignature(data, mediaType);

    const filename = sanitizeOutboundFilename(
      overrideFilename?.trim() || parts.at(-1) || "image",
      mediaType,
    );
    return { data, mediaType, filename };
  } finally {
    await handle.close();
  }
}

/**
 * Validates size, redacts secrets, and sanitizes filename for generated text artifacts.
 */
export function prepareGeneratedTextUpload(input: {
  content: string;
  format: GeneratedTextFormat;
  filename: string;
}): {
  data: Uint8Array;
  mediaType: GeneratedTextMediaType;
  filename: string;
  redacted: boolean;
} {
  if (typeof input.content !== "string" || input.content.trim().length === 0) {
    throw new Error("Generated text content must be non-empty");
  }
  const rawBytes = Buffer.byteLength(input.content, "utf8");
  if (rawBytes > MAX_GENERATED_TEXT_BYTES) {
    throw new Error(
      `Generated text artifact exceeds maximum size of ${MAX_GENERATED_TEXT_BYTES} bytes`,
    );
  }
  const mediaType = TEXT_FORMAT_MEDIA_TYPES[input.format];
  if (!mediaType) {
    throw new Error(`Unsupported text format: ${String(input.format)}`);
  }

  const redactedContent = redactSecrets(input.content);
  const data = new TextEncoder().encode(redactedContent);
  if (data.byteLength > MAX_GENERATED_TEXT_BYTES) {
    throw new Error(
      `Generated text artifact exceeds maximum size of ${MAX_GENERATED_TEXT_BYTES} bytes`,
    );
  }
  const filename = sanitizeOutboundFilename(input.filename, mediaType);
  return {
    data,
    mediaType,
    filename,
    redacted: redactedContent !== input.content,
  };
}

function assertSafeDiagramSvg(svg: string): void {
  if (typeof svg !== "string" || !svg.trim()) {
    throw new Error("SVG diagram must be a non-empty string");
  }
  if (Buffer.byteLength(svg, "utf8") > MAX_DIAGRAM_SVG_BYTES) {
    throw new Error(`SVG diagram exceeds maximum size of ${MAX_DIAGRAM_SVG_BYTES} bytes`);
  }
  if (!/<\s*svg\b/i.test(svg)) {
    throw new Error("SVG diagram must contain an <svg> root element");
  }
  if (/<!\s*(?:doctype|entity)\b/i.test(svg)) {
    throw new Error("SVG diagrams must not contain DOCTYPE or ENTITY declarations");
  }
  if (/<\s*(?:script|foreignobject|iframe|object|embed|audio|video|link|image)\b/i.test(svg)) {
    throw new Error(
      "SVG diagrams must not contain script, foreignObject, or external image elements",
    );
  }
  if (/\son[a-z]+\s*=/i.test(svg)) {
    throw new Error("SVG diagrams must not contain inline event handlers");
  }
  if (/@import\b/i.test(svg)) {
    throw new Error("SVG diagrams must not contain CSS @import rules");
  }

  const hrefPattern = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (let match = hrefPattern.exec(svg); match; match = hrefPattern.exec(svg)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!value.startsWith("#")) {
      throw new Error("SVG diagrams must not reference external URLs or local files");
    }
  }

  const urlPattern = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
  for (let match = urlPattern.exec(svg); match; match = urlPattern.exec(svg)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!value.startsWith("#")) {
      throw new Error("SVG diagrams must not reference external URLs or local files");
    }
  }
}

/**
 * Renders a self-contained SVG diagram to PNG via @resvg/resvg-js with external network/file
 * resource loading disabled fail-closed.
 */
export function renderDiagramSvgToPng(svg: string): Uint8Array {
  assertSafeDiagramSvg(svg);

  const probe = new Resvg(svg, {
    font: {
      loadSystemFonts: true,
      defaultFontFamily: "Helvetica",
    },
    logLevel: "off",
  });
  if (probe.imagesToResolve().length > 0) {
    throw new Error("SVG diagrams must not reference external image resources");
  }
  const { width, height } = probe;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_DIAGRAM_SVG_DIMENSION ||
    height > MAX_DIAGRAM_SVG_DIMENSION
  ) {
    throw new Error(
      `SVG diagram dimensions ${width}x${height} exceed limits (${MAX_DIAGRAM_SVG_DIMENSION}x${MAX_DIAGRAM_SVG_DIMENSION})`,
    );
  }

  const targetWidth = Math.min(Math.max(Math.round(width * 2), 800), MAX_DIAGRAM_RENDER_WIDTH);
  const rendered = new Resvg(svg, {
    fitTo: { mode: "width", value: targetWidth },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: "Helvetica",
    },
    logLevel: "off",
  })
    .render()
    .asPng();
  const png = new Uint8Array(rendered);
  if (png.byteLength > MAX_WORKSPACE_IMAGE_BYTES) {
    throw new Error(`Rendered diagram exceeds maximum size of ${MAX_WORKSPACE_IMAGE_BYTES} bytes`);
  }
  validateImageSignature(png, "image/png");
  return png;
}

const TextFormatSchema = Type.Union([
  Type.Literal("markdown"),
  Type.Literal("csv"),
  Type.Literal("json"),
  Type.Literal("plain"),
]);

/** Uploads workspace images, rendered SVG diagrams, or generated text files to the active Slack thread or DM. */
export function slackUploadTool(
  workspace: string,
  send: OutboundFileSender,
): Extension<ToolRegistration<any, any>> {
  return defineExtension({
    name: "slack-upload-tool",
    sections: [
      section("slack_file_uploads", () =>
        [
          `Use ${SLACK_UPLOAD_TOOL} to upload an existing workspace image (kind="workspace_image"), a generated text report/export (kind="text" in markdown, csv, json, or plain), or a self-contained SVG diagram rendered to PNG (kind="diagram") directly to the active Slack thread or DM.`,
          "Workspace images must be relative paths inside the workspace; sensitive paths and symlinks are blocked.",
          "If an upload fails, continue with a concise text reply summarizing the result.",
        ].join("\n"),
      ),
    ],
    tools: [
      defineTool({
        name: SLACK_UPLOAD_TOOL,
        description:
          "Upload a workspace image (PNG/JPEG/GIF/WebP), a generated text artifact (Markdown, CSV, JSON, plain text), or a rendered self-contained SVG diagram PNG to the active Slack thread or DM.",
        parameters: Type.Object(
          {
            kind: Type.Union([
              Type.Literal("workspace_image"),
              Type.Literal("text"),
              Type.Literal("diagram"),
            ]),
            path: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 512,
                description:
                  "Relative workspace path to an existing image (for kind='workspace_image')",
              }),
            ),
            content: Type.Optional(
              Type.String({
                minLength: 1,
                description: "Generated text content to upload (for kind='text')",
              }),
            ),
            format: Type.Optional(TextFormatSchema),
            svg: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  "Self-contained SVG markup without external references (for kind='diagram')",
              }),
            ),
            filename: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 160,
                description: "Desired filename (sanitized; required for kind='text')",
              }),
            ),
            title: Type.Optional(Type.String({ maxLength: 120 })),
            caption: Type.Optional(Type.String({ maxLength: 900 })),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(params, api, context) {
          context.abortSignal?.throwIfAborted();
          const args = params as {
            kind: "workspace_image" | "text" | "diagram";
            path?: string;
            content?: string;
            format?: GeneratedTextFormat;
            svg?: string;
            filename?: string;
            title?: string;
            caption?: string;
          };

          const cleanTitle = args.title?.trim() ? redactSecrets(args.title.trim()) : undefined;
          const cleanCaption = args.caption?.trim()
            ? redactSecrets(args.caption.trim())
            : undefined;

          let upload: OutboundFileUpload;
          let redacted = false;

          switch (args.kind) {
            case "workspace_image": {
              if (!args.path) {
                throw new Error("workspace_image upload requires path");
              }
              const prepared = await readWorkspaceImageForUpload(
                workspace,
                args.path,
                args.filename,
              );
              upload = {
                data: prepared.data,
                filename: prepared.filename,
                mediaType: prepared.mediaType,
                ...(cleanTitle ? { title: cleanTitle } : {}),
                ...(cleanCaption ? { caption: cleanCaption } : {}),
                altText: cleanTitle ?? prepared.filename,
              };
              break;
            }
            case "text": {
              if (!args.content) {
                throw new Error("text upload requires content");
              }
              if (!args.format) {
                throw new Error("text upload requires format (markdown, csv, json, or plain)");
              }
              if (!args.filename) {
                throw new Error("text upload requires filename");
              }
              const prepared = prepareGeneratedTextUpload({
                content: args.content,
                format: args.format,
                filename: args.filename,
              });
              redacted = prepared.redacted;
              upload = {
                data: prepared.data,
                filename: prepared.filename,
                mediaType: prepared.mediaType,
                ...(cleanTitle ? { title: cleanTitle } : {}),
                ...(cleanCaption ? { caption: cleanCaption } : {}),
              };
              break;
            }
            case "diagram": {
              if (!args.svg) {
                throw new Error("diagram upload requires svg");
              }
              const png = renderDiagramSvgToPng(args.svg);
              const filename = sanitizeOutboundFilename(
                args.filename?.trim() || "diagram.png",
                "image/png",
              );
              upload = {
                data: png,
                filename,
                mediaType: "image/png",
                title: cleanTitle ?? "Diagram",
                altText: cleanTitle ?? "Diagram",
                ...(cleanCaption ? { caption: cleanCaption } : {}),
              };
              break;
            }
            default:
              throw new Error(
                "Unsupported upload kind; expected workspace_image, text, or diagram",
              );
          }

          const receipt = await send(upload, context.abortSignal, api.conversationId);
          if (!receipt.uploaded) {
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify({
                    sent: false,
                    kind: args.kind,
                    filename: receipt.filename,
                    mediaType: upload.mediaType,
                    bytes: upload.data.byteLength,
                    ...(redacted ? { redacted: true } : {}),
                    error: receipt.error ?? "UploadError",
                    fallback: "File upload failed; include the key information in your text reply.",
                  }),
                },
              ],
              details: {
                sent: false,
                kind: args.kind,
                filename: receipt.filename,
                mediaType: upload.mediaType,
                bytes: upload.data.byteLength,
                ...(redacted ? { redacted: true } : {}),
                error: receipt.error,
              },
            };
          }

          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  sent: true,
                  kind: args.kind,
                  filename: receipt.filename,
                  mediaType: upload.mediaType,
                  bytes: upload.data.byteLength,
                  ...(redacted ? { redacted: true } : {}),
                }),
              },
            ],
            details: {
              sent: true,
              kind: args.kind,
              filename: receipt.filename,
              mediaType: upload.mediaType,
              bytes: upload.data.byteLength,
              ...(redacted ? { redacted: true } : {}),
            },
          };
        },
      }),
    ],
  });
}
