import { open } from "node:fs/promises";

export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 2_000;

export interface TruncationOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function truncateLine(
  line: string,
  maxChars: number,
): { text: string; wasTruncated: boolean } {
  if (line.length <= maxChars) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = content.split("\n");
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf-8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  let lastLinePartial = false;

  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i]!;
    const separatorBytes = i > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf-8") + separatorBytes;
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      const availableBytes = maxBytes - outputBytesCount - separatorBytes;
      if (availableBytes > 0) {
        let partial = "";
        for (const character of line) {
          const candidate = partial + character;
          if (Buffer.byteLength(candidate, "utf-8") > availableBytes) break;
          partial = candidate;
        }
        if (partial.length > 0) {
          outputLinesArr.push(partial);
          lastLinePartial = true;
        }
      }
      break;
    }
    outputLinesArr.push(line);
    outputBytesCount += lineBytes;
  }

  if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
    truncatedBy = "lines";
  }

  const outputContent = outputLinesArr.join("\n");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLinesArr.length,
    outputBytes: Buffer.byteLength(outputContent, "utf-8"),
    lastLinePartial,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

/** Generate a standard unified diff between two text strings. */
export function generateUnifiedPatch(
  filePath: string,
  oldText: string,
  newText: string,
  contextLines = 3,
): string {
  if (oldText === newText) return "";

  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");

  // Compute LCS-based edit script with Myers/DP fallback bounded for large files.
  const ops = computeLineDiff(oldLines, newLines);
  const hunks: string[] = [];
  let i = 0;

  while (i < ops.length) {
    if (ops[i]!.kind === "equal") {
      i++;
      continue;
    }
    const start = Math.max(0, i - contextLines);
    let end = i;
    while (end < ops.length) {
      if (ops[end]!.kind !== "equal") {
        end++;
        continue;
      }
      let eqRun = 0;
      while (end + eqRun < ops.length && ops[end + eqRun]!.kind === "equal") eqRun++;
      if (end + eqRun < ops.length && eqRun <= contextLines * 2) {
        end += eqRun;
      } else {
        end = Math.min(ops.length, end + contextLines);
        break;
      }
    }

    const slice = ops.slice(start, end);
    const oldStart =
      slice.find((op) => op.oldLine !== undefined)?.oldLine ?? (oldLines.length === 0 ? 0 : 1);
    const newStart =
      slice.find((op) => op.newLine !== undefined)?.newLine ?? (newLines.length === 0 ? 0 : 1);
    const oldCount = slice.filter((op) => op.kind !== "insert").length;
    const newCount = slice.filter((op) => op.kind !== "delete").length;

    const lines = [
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...slice.map((op) =>
        op.kind === "equal" ? ` ${op.text}` : op.kind === "delete" ? `-${op.text}` : `+${op.text}`,
      ),
    ];
    hunks.push(lines.join("\n"));
    i = end;
  }

  if (hunks.length === 0) return "";
  return [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunks].join("\n");
}

interface DiffOp {
  kind: "equal" | "delete" | "insert";
  text: string;
  oldLine?: number;
  newLine?: number;
}

function computeLineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Trim common prefix and suffix to keep DP small.
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "equal", text: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);

  if (a.length * b.length <= 2_000_000) {
    const m = a.length;
    const n = b.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
        } else {
          dp[i * width + j] = Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({
          kind: "equal",
          text: a[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "delete", text: a[i]!, oldLine: prefix + i + 1 });
        i++;
      } else {
        ops.push({ kind: "insert", text: b[j]!, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "delete", text: a[i]!, oldLine: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ kind: "insert", text: b[j]!, newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < a.length; i++) {
      ops.push({ kind: "delete", text: a[i]!, oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < b.length; j++) {
      ops.push({ kind: "insert", text: b[j]!, newLine: prefix + j + 1 });
    }
  }

  for (let i = 0; i < suffix; i++) {
    const oldIdx = oldLines.length - suffix + i;
    const newIdx = newLines.length - suffix + i;
    ops.push({
      kind: "equal",
      text: oldLines[oldIdx]!,
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  return ops;
}

export type SupportedImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export async function detectSupportedImageMimeTypeFromFile(
  filePath: string,
): Promise<SupportedImageMimeType | null> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < 3) return null;
    if (
      bytesRead >= 8 &&
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47 &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    ) {
      return "image/png";
    }
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      bytesRead >= 6 &&
      header[0] === 0x47 &&
      header[1] === 0x49 &&
      header[2] === 0x46 &&
      header[3] === 0x38 &&
      (header[4] === 0x37 || header[4] === 0x39) &&
      header[5] === 0x61
    ) {
      return "image/gif";
    }
    if (
      bytesRead >= 12 &&
      header.subarray(0, 4).toString("ascii") === "RIFF" &&
      header.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    return null;
  } finally {
    await handle.close();
  }
}
