import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import {
  access as fsAccess,
  mkdir as fsMkdir,
  readdir as fsReaddir,
  readFile as fsReadFile,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  defineExtension,
  defineTool,
  type Extension,
  hook,
  type ToolExecutionResult,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { redactStructuredSecrets } from "./secret-redaction.ts";
import { isSensitiveRelativePath, sensitivePathGlobs } from "./sensitive-paths.ts";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  detectSupportedImageMimeTypeFromFile,
  formatSize,
  generateUnifiedPatch,
  truncateHead,
  truncateLine,
} from "./text-format.ts";

const PATH_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);
const CONTENT_REDACTION_TOOLS = new Set(["read", "grep", "edit"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 1_000;
const DEFAULT_LS_LIMIT = 500;
const GREP_MAX_LINE_LENGTH = 500;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const EMPTY_TOOL_OUTPUT = {
  grep: "No matches found",
  find: "No files found matching pattern",
  ls: "(empty directory)",
} as const;

const PI_NOTICE_PART =
  /(?:\d+ (?:matches|results|entries) limit reached(?:\.[^\]\n]*)?|\d+(?:\.\d+)?(?:B|KB|MB) limit reached|Some lines truncated to \d+ chars\. Use read tool to see full lines)/;
const TRAILING_PI_NOTICE = new RegExp(
  `\\n\\n(\\[${PI_NOTICE_PART.source}(?:\\. ${PI_NOTICE_PART.source})*\\])$`,
);

/** Normalize tool paths so the policy judges the exact path the tool will open. */
function toolPath(path: string): string {
  let normalized = path.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (normalized === "~") return homedir();
  if (normalized.startsWith("~/")) return join(homedir(), normalized.slice(2));
  if (/^file:\/\//.test(normalized)) {
    try {
      return fileURLToPath(normalized);
    } catch {
      return normalized;
    }
  }
  return normalized;
}

function pathExistsSync(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fsAccess(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Mirror macOS filename fallback variants (AM/PM narrow space, NFD, curly quote, NFD+curly). */
function readFallbackVariants(absolutePath: string): string[] {
  const amPmVariant = absolutePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
  const nfdVariant = absolutePath.normalize("NFD");
  const curlyVariant = absolutePath.replace(/'/g, "\u2019");
  const nfdCurlyVariant = nfdVariant.replace(/'/g, "\u2019");
  const variants = new Set<string>([absolutePath]);
  variants.add(amPmVariant);
  variants.add(nfdVariant);
  variants.add(curlyVariant);
  variants.add(nfdCurlyVariant);
  return [...variants];
}

function candidateAbsolutePaths(normalizedPath: string, workspace: string): string[] {
  const absolutePath = isAbsolute(normalizedPath)
    ? normalizedPath
    : resolve(workspace, normalizedPath);
  if (pathExistsSync(absolutePath)) return [absolutePath];
  const candidates = [absolutePath];
  for (const variant of readFallbackVariants(absolutePath)) {
    if (variant !== absolutePath && lstatSync(variant, { throwIfNoEntry: false })) {
      candidates.push(variant);
    }
  }
  return candidates;
}

function resolveReadTarget(rawPath: string, workspace: string): string {
  const normalized = toolPath(rawPath);
  const absolutePath = isAbsolute(normalized) ? normalized : resolve(workspace, normalized);
  if (pathExistsSync(absolutePath)) return absolutePath;
  for (const variant of readFallbackVariants(absolutePath)) {
    if (variant !== absolutePath && pathExistsSync(variant)) return variant;
  }
  return absolutePath;
}

function canonicalTarget(absolutePath: string): string | undefined {
  let existingPath = absolutePath;
  while (!lstatSync(existingPath, { throwIfNoEntry: false })) {
    const parent = dirname(existingPath);
    if (parent === existingPath) return undefined;
    existingPath = parent;
  }

  try {
    return resolve(realpathSync(existingPath), relative(existingPath, absolutePath));
  } catch {
    return undefined;
  }
}

function isAbsolutePathInWorkspace(absolutePath: string, canonicalWorkspace: string): boolean {
  const canonicalPath = canonicalTarget(absolutePath);
  if (!canonicalPath) return false;
  const relativePath = relative(canonicalWorkspace, canonicalPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function isAbsolutePathSensitive(
  absolutePath: string,
  resolvedWorkspace: string,
  canonicalWorkspace: string,
): boolean {
  for (const base of [resolvedWorkspace, canonicalWorkspace]) {
    const requestedRelativePath = relative(base, absolutePath);
    if (
      !requestedRelativePath.startsWith("..") &&
      !isAbsolute(requestedRelativePath) &&
      isSensitiveRelativePath(requestedRelativePath)
    ) {
      return true;
    }
  }

  const canonicalPath = canonicalTarget(absolutePath);
  if (!canonicalPath) return false;
  const canonicalRelativePath = relative(canonicalWorkspace, canonicalPath);
  return (
    !canonicalRelativePath.startsWith("..") &&
    !isAbsolute(canonicalRelativePath) &&
    isSensitiveRelativePath(canonicalRelativePath)
  );
}

export function isPathInWorkspace(path: string, workspace: string): boolean {
  const canonicalWorkspace = realpathSync(workspace);
  return candidateAbsolutePaths(toolPath(path), workspace).every((candidate) =>
    isAbsolutePathInWorkspace(candidate, canonicalWorkspace),
  );
}

export function isSensitiveWorkspacePath(path: string, workspace: string): boolean {
  const resolvedWorkspace = resolve(workspace);
  const canonicalWorkspace = realpathSync(workspace);
  return candidateAbsolutePaths(toolPath(path), workspace).some((candidate) =>
    isAbsolutePathSensitive(candidate, resolvedWorkspace, canonicalWorkspace),
  );
}

function isAllowedWorkspacePath(path: string, workspace: string): boolean {
  return isPathInWorkspace(path, workspace) && !isSensitiveWorkspacePath(path, workspace);
}

function assertAllowedWorkspacePath(path: string, workspace: string, displayPath = path): void {
  if (!isPathInWorkspace(path, workspace)) {
    throw new Error(`Path is outside the configured workspace: ${displayPath}`);
  }
  if (isSensitiveWorkspacePath(path, workspace)) {
    throw new Error("Access to sensitive workspace paths is blocked");
  }
}

function isDisallowedGrepLine(line: string, resultRoot: string, workspace: string): boolean {
  const delimiter = /(?::\d+: |-\d+- )/g;
  const candidates: string[] = [];
  for (let match = delimiter.exec(line); match; match = delimiter.exec(line)) {
    if (match.index > 0) {
      candidates.push(resolve(resultRoot, line.slice(0, match.index)));
    }
  }
  if (candidates.length === 0) return false;

  const existing = candidates.filter((candidate) =>
    Boolean(lstatSync(candidate, { throwIfNoEntry: false })),
  );
  const toCheck = existing.length > 0 ? existing : candidates;
  return toCheck.some((candidate) => !isAllowedWorkspacePath(candidate, workspace));
}

interface FilteredToolOutput {
  text: string;
  blocked: boolean;
}

export function filterSensitiveToolOutput(
  toolName: string,
  input: { path?: unknown },
  text: string,
  workspace: string,
): FilteredToolOutput {
  if (toolName !== "grep" && toolName !== "find" && toolName !== "ls") {
    return { text, blocked: false };
  }

  const emptyMessage = EMPTY_TOOL_OUTPUT[toolName];
  if (text === emptyMessage) return { text, blocked: false };

  const inputPath = typeof input.path === "string" ? toolPath(input.path) : ".";
  const searchPath = isAbsolute(inputPath) ? inputPath : resolve(workspace, inputPath);
  let resultRoot = searchPath;
  if (toolName === "grep") {
    try {
      if (!statSync(searchPath).isDirectory()) resultRoot = dirname(searchPath);
    } catch {
      // Keep resultRoot as searchPath when input.path does not exist.
    }
  }

  const noticeMatch = TRAILING_PI_NOTICE.exec(text);
  const body = noticeMatch ? text.slice(0, noticeMatch.index) : text;
  const notice = noticeMatch?.[1];

  let blocked = false;
  const lines = body.split("\n").filter((line) => {
    if (!line) return false;
    if (toolName === "grep") {
      if (!isDisallowedGrepLine(line, resultRoot, workspace)) return true;
      blocked = true;
      return false;
    }

    const reportedPath = line.endsWith("/") ? line.slice(0, -1) : line;
    if (isAllowedWorkspacePath(resolve(resultRoot, reportedPath), workspace)) return true;
    blocked = true;
    return false;
  });

  if (lines.length === 0) {
    return { text: blocked ? emptyMessage : text, blocked };
  }

  const filtered = notice ? `${lines.join("\n")}\n\n${notice}` : lines.join("\n");
  return { text: filtered, blocked };
}

function resolveCliTool(name: "rg" | "fd"): string {
  return Bun.which(name) ?? name;
}

function searchRelativeToWorkspace(searchPath: string, workspace: string): string {
  try {
    return relative(realpathSync(workspace), realpathSync(searchPath));
  } catch {
    return relative(workspace, searchPath);
  }
}

function createWorkspaceReadTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "read",
    description:
      "Read the contents of a file inside the workspace. Supports text files and images (png, jpeg, gif, webp). Text output is truncated to 2000 lines or 50KB. Use offset and limit for large files.",
    parameters: Type.Object(
      {
        path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
        offset: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "Line number to start reading from (1-indexed)",
          }),
        ),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Maximum number of lines to read" }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute({ path: rawPath, offset, limit }, _api, context) {
      context.abortSignal?.throwIfAborted();
      assertAllowedWorkspacePath(rawPath, workspace, rawPath);
      const targetPath = resolveReadTarget(rawPath, workspace);
      assertAllowedWorkspacePath(targetPath, workspace, rawPath);

      await fsAccess(targetPath, constants.R_OK);
      const stats = await fsStat(targetPath);
      if (stats.isDirectory()) {
        throw new Error(`Path is a directory, not a file: ${rawPath}`);
      }

      const mimeType = await detectSupportedImageMimeTypeFromFile(targetPath);
      if (mimeType) {
        if (stats.size > MAX_IMAGE_BYTES) {
          throw new Error(`Image exceeds ${formatSize(MAX_IMAGE_BYTES)} limit: ${rawPath}`);
        }
        const buffer = await fsReadFile(targetPath);
        return {
          output: [
            { type: "text", text: `Read image file [${mimeType}]` },
            { type: "image", data: buffer.toString("base64"), mimeType },
          ],
        };
      }

      const rawText = await fsReadFile(targetPath, "utf8");
      const allLines = rawText.split("\n");
      const totalLines = allLines.length;
      const startLine = offset ? Math.max(1, Math.floor(offset)) : 1;
      if (startLine > totalLines) {
        throw new Error(`Offset ${startLine} is beyond end of file (${totalLines} lines total)`);
      }
      const startIndex = startLine - 1;
      const slice = limit
        ? allLines.slice(startIndex, startIndex + Math.floor(limit))
        : allLines.slice(startIndex);
      const truncation = truncateHead(slice.join("\n"), {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let text = truncation.content;
      if (truncation.firstLineExceedsLimit) {
        text = `[Line ${startLine} exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit]`;
      } else if (truncation.truncated) {
        const endLine = startLine + truncation.outputLines - 1;
        text += `\n\n[Showing lines ${startLine}-${endLine} of ${totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${endLine + 1} to continue.]`;
      } else if (limit && startIndex + slice.length < totalLines) {
        const endLine = startLine + slice.length - 1;
        const remaining = totalLines - endLine;
        text += `\n\n[${remaining} more lines in file. Use offset=${endLine + 1} to continue.]`;
      }

      return {
        output: [{ type: "text", text }],
        details: truncation.truncated ? { truncated: true, totalLines } : undefined,
      };
    },
  });
}

function createWorkspaceLsTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "ls",
    description:
      "List directory contents inside the workspace. Entries are sorted alphabetically, with '/' suffix for directories. Includes dotfiles except sensitive paths.",
    parameters: Type.Object(
      {
        path: Type.Optional(
          Type.String({ description: "Directory to list (default: workspace root)" }),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "Maximum number of entries to return (default: 500)",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute({ path: rawPath, limit }, _api, context) {
      context.abortSignal?.throwIfAborted();
      const inputPath = rawPath ?? ".";
      const normalized = toolPath(inputPath);
      const dirPath = isAbsolute(normalized) ? normalized : resolve(workspace, normalized);
      assertAllowedWorkspacePath(dirPath, workspace, inputPath);

      if (!(await pathExists(dirPath))) {
        throw new Error(`Path not found: ${inputPath}`);
      }
      const stats = await fsStat(dirPath);
      if (!stats.isDirectory()) {
        throw new Error(`Not a directory: ${inputPath}`);
      }

      const rawEntries = await fsReaddir(dirPath);
      const allowed = rawEntries
        .filter((entry) => isAllowedWorkspacePath(join(dirPath, entry), workspace))
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

      const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LS_LIMIT));
      const results: string[] = [];
      let entryLimitReached = false;

      for (const entry of allowed) {
        if (results.length >= effectiveLimit) {
          entryLimitReached = true;
          break;
        }
        let suffix = "";
        try {
          if ((await fsStat(join(dirPath, entry))).isDirectory()) suffix = "/";
        } catch {
          continue;
        }
        results.push(`${entry}${suffix}`);
      }

      if (results.length === 0) {
        return { output: [{ type: "text", text: EMPTY_TOOL_OUTPUT.ls }] };
      }

      const truncation = truncateHead(results.join("\n"), {
        maxLines: Number.MAX_SAFE_INTEGER,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      let text = truncation.content;
      const notices: string[] = [];
      if (entryLimitReached) {
        notices.push(
          `${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`,
        );
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
      }
      if (notices.length > 0) text += `\n\n[${notices.join(". ")}]`;

      return { output: [{ type: "text", text }] };
    },
  });
}

function createWorkspaceFindTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "find",
    description:
      "Search for files by glob pattern inside the workspace. Respects .gitignore and excludes sensitive paths.",
    parameters: Type.Object(
      {
        pattern: Type.String({
          description: "Glob pattern to match files, e.g. '*.ts' or 'src/**/*.json'",
        }),
        path: Type.Optional(
          Type.String({ description: "Directory to search in (default: workspace root)" }),
        ),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Maximum number of results (default: 1000)" }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute({ pattern, path: rawPath, limit }, _api, context) {
      const signal = context.abortSignal;
      signal?.throwIfAborted();
      const inputPath = rawPath ?? ".";
      const normalized = toolPath(inputPath);
      const searchPath = isAbsolute(normalized) ? normalized : resolve(workspace, normalized);
      assertAllowedWorkspacePath(searchPath, workspace, inputPath);

      if (!(await pathExists(searchPath))) {
        throw new Error(`Path not found: ${inputPath}`);
      }

      const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_FIND_LIMIT));
      const fdPath = resolveCliTool("fd");
      const args = ["--color=never", "--hidden"];

      let insideGitRepo = false;
      for (let current = searchPath; ; ) {
        if (await pathExists(join(current, ".git"))) {
          insideGitRepo = true;
          break;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      if (!insideGitRepo) args.push("--no-require-git");

      const searchRel = searchRelativeToWorkspace(searchPath, workspace);
      for (const excludeGlob of sensitivePathGlobs(searchRel)) {
        args.push("--exclude", excludeGlob);
      }

      let effectivePattern = pattern.replace(/^(?:\.\/)+/, "");
      const isPathPattern = effectivePattern.includes("/");
      const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
      const isRelativePathPattern = isPathPattern && !isAbsolute(effectivePattern);

      args.push("--glob");
      if (isPathPattern) args.push("--full-path");
      if (isRelativePathPattern) {
        const escapedRoot = searchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
        effectivePattern = `${escapedRoot}/${effectivePattern}`;
        if (ignoreCase) args.push("--ignore-case");
      }
      args.push("--", effectivePattern, searchPath);

      const rawResults = await new Promise<string[]>((resolvePromise, rejectPromise) => {
        const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        const rl = createInterface({ input: child.stdout });
        let stderr = "";
        const results: string[] = [];
        let stoppedEarly = false;
        let aborted = false;

        const onAbort = () => {
          aborted = true;
          if (!child.killed) child.kill();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        child.stderr?.on("data", (chunk) => {
          stderr += chunk.toString();
        });

        rl.on("line", (rawLine) => {
          if (stoppedEarly) return;
          const line = rawLine.replace(/\r$/, "").trim();
          if (!line) return;
          const normalizedCandidate = line.endsWith("/") ? line.slice(0, -1) : line;
          const candidatePath = isAbsolute(normalizedCandidate)
            ? normalizedCandidate
            : resolve(searchPath, normalizedCandidate);
          if (!isAllowedWorkspacePath(candidatePath, workspace)) return;
          const rel = relative(searchPath, candidatePath).replace(/\\/g, "/");
          const formatted = line.endsWith("/") ? `${rel}/` : rel;
          results.push(formatted);
          if (results.length >= effectiveLimit) {
            stoppedEarly = true;
            if (!child.killed) child.kill();
          }
        });

        child.on("error", (error) => {
          signal?.removeEventListener("abort", onAbort);
          rl.close();
          rejectPromise(new Error(`Failed to run fd: ${error.message}`));
        });

        child.on("close", (code) => {
          signal?.removeEventListener("abort", onAbort);
          rl.close();
          if (aborted) {
            rejectPromise(new Error("Operation aborted"));
            return;
          }
          if (!stoppedEarly && code !== 0 && results.length === 0) {
            const errorMsg = stderr.trim() || `fd exited with code ${code}`;
            rejectPromise(new Error(errorMsg));
            return;
          }
          resolvePromise(results);
        });
      });

      if (rawResults.length === 0) {
        return { output: [{ type: "text", text: EMPTY_TOOL_OUTPUT.find }] };
      }

      const truncation = truncateHead(rawResults.join("\n"), {
        maxLines: Number.MAX_SAFE_INTEGER,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      let text = truncation.content;
      const notices: string[] = [];
      if (rawResults.length >= effectiveLimit) {
        notices.push(`${effectiveLimit} results limit reached`);
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
      }
      if (notices.length > 0) text += `\n\n[${notices.join(". ")}]`;

      return { output: [{ type: "text", text }] };
    },
  });
}

function decodeRgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
  return "";
}

function createWorkspaceGrepTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "grep",
    description:
      "Search file contents for a pattern inside the workspace using ripgrep. Returns matching lines with file paths and line numbers. Respects .gitignore and excludes sensitive paths.",
    parameters: Type.Object(
      {
        pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
        path: Type.Optional(
          Type.String({ description: "Directory or file to search (default: workspace root)" }),
        ),
        glob: Type.Optional(
          Type.String({ description: "Filter files by glob pattern, e.g. '*.ts'" }),
        ),
        ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
        literal: Type.Optional(
          Type.Boolean({ description: "Treat pattern as literal string instead of regex" }),
        ),
        context: Type.Optional(
          Type.Integer({ minimum: 0, description: "Lines of context before and after each match" }),
        ),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Maximum number of matches (default: 100)" }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(
      { pattern, path: searchDir, glob, ignoreCase, literal, context: contextLines, limit },
      _api,
      ctx,
    ) {
      const signal = ctx.abortSignal;
      return new Promise((resolvePromise, rejectPromise) => {
        if (signal?.aborted) {
          rejectPromise(new Error("Operation aborted"));
          return;
        }
        let settled = false;
        const settle = (fn: () => void) => {
          if (!settled) {
            settled = true;
            fn();
          }
        };

        (async () => {
          try {
            const rgPath = resolveCliTool("rg");
            const rawSearch = searchDir || ".";
            const normalizedSearch = toolPath(rawSearch);
            const searchPath = isAbsolute(normalizedSearch)
              ? normalizedSearch
              : resolve(workspace, normalizedSearch);
            assertAllowedWorkspacePath(searchPath, workspace, rawSearch);

            let isDirectory: boolean;
            try {
              isDirectory = (await fsStat(searchPath)).isDirectory();
            } catch {
              settle(() => rejectPromise(new Error(`Path not found: ${searchPath}`)));
              return;
            }

            const contextValue =
              contextLines && contextLines > 0
                ? Math.min(Math.floor(contextLines), Number.MAX_SAFE_INTEGER)
                : 0;
            const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_GREP_LIMIT));
            const formatPath = (filePath: string) => {
              if (isDirectory) {
                const rel = relative(searchPath, resolve(searchPath, filePath));
                if (rel && !rel.startsWith("..")) return rel.replace(/\\/g, "/");
              }
              return basename(filePath);
            };

            const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
            if (ignoreCase) args.push("--ignore-case");
            if (literal) args.push("--fixed-strings");
            if (glob) args.push("--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
            if (contextValue > 0) args.push("--context", String(contextValue));

            if (isDirectory) {
              const searchRel = searchRelativeToWorkspace(searchPath, workspace);
              for (const excludeGlob of sensitivePathGlobs(searchRel)) {
                args.push("--glob", `!${excludeGlob}`);
              }
            }

            args.push("--", pattern, isDirectory ? "." : searchPath);

            const child = spawn(rgPath, args, {
              cwd: isDirectory ? searchPath : undefined,
              stdio: ["ignore", "pipe", "pipe"],
            });
            const rl = createInterface({ input: child.stdout });
            let stderr = "";
            let matchCount = 0;
            let matchLimitReached = false;
            let linesTruncated = false;
            let aborted = false;
            let killedDueToLimit = false;
            const outputLines: string[] = [];

            const cleanup = () => {
              rl.close();
              signal?.removeEventListener("abort", onAbort);
            };
            const stopChild = (dueToLimit = false) => {
              if (!child.killed) {
                killedDueToLimit = dueToLimit;
                child.kill();
              }
            };
            const onAbort = () => {
              aborted = true;
              stopChild();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            child.stderr?.on("data", (chunk) => {
              stderr += chunk.toString();
            });

            let outputBytes = 0;
            let outputLineCount = 0;
            let lastFile: string | undefined;
            let limitHit = false;
            let trailingContextEnd = 0;
            let done = false;

            const finish = () => {
              done = true;
              stopChild(true);
            };

            const pushLine = (
              filePath: string,
              lineNumber: number,
              lineText: string,
              isMatch: boolean,
            ) => {
              lastFile = filePath;
              const relativePath = formatPath(filePath);
              const sanitized = lineText.replace(/\r?\n?$/, "");
              const { text: truncatedText, wasTruncated } = truncateLine(
                sanitized,
                GREP_MAX_LINE_LENGTH,
              );
              if (wasTruncated) linesTruncated = true;
              const line = isMatch
                ? `${relativePath}:${lineNumber}: ${truncatedText}`
                : `${relativePath}-${lineNumber}- ${truncatedText}`;
              if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
              outputBytes += Buffer.byteLength(line, "utf-8") + 1;
              outputLineCount++;
            };

            rl.on("line", (line) => {
              if (done || !line.trim()) return;
              let event: {
                type?: string;
                data?: {
                  path?: { text?: unknown; bytes?: unknown };
                  line_number?: unknown;
                  lines?: { text?: unknown; bytes?: unknown };
                };
              };
              try {
                event = JSON.parse(line);
              } catch {
                return;
              }
              const isMatch = event.type === "match";
              if (!isMatch && event.type !== "context") return;
              const filePath = decodeRgText(event.data?.path);
              const lineNumber = event.data?.line_number;
              if (!filePath || typeof lineNumber !== "number") return;

              const resolvedFilePath = isDirectory ? resolve(searchPath, filePath) : searchPath;
              if (!isAllowedWorkspacePath(resolvedFilePath, workspace)) return;

              const lineText = decodeRgText(event.data?.lines);
              if (!limitHit) {
                pushLine(filePath, lineNumber, lineText, isMatch);
                if (!isMatch) return;
                matchCount++;
                if (matchCount >= effectiveLimit) {
                  limitHit = true;
                  trailingContextEnd = lineNumber + contextValue;
                }
                return;
              }
              const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
              if (inWindow) pushLine(filePath, lineNumber, lineText, false);
              if (isMatch) matchLimitReached = true;
              if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) finish();
            });

            child.on("error", (error) => {
              cleanup();
              settle(() => rejectPromise(new Error(`Failed to run ripgrep: ${error.message}`)));
            });

            child.on("close", (code) => {
              cleanup();
              if (aborted) {
                settle(() => rejectPromise(new Error("Operation aborted")));
                return;
              }
              if (!killedDueToLimit && code !== 0 && code !== 1) {
                const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
                settle(() => rejectPromise(new Error(errorMsg)));
                return;
              }
              if (matchCount === 0) {
                settle(() =>
                  resolvePromise({
                    output: [{ type: "text", text: EMPTY_TOOL_OUTPUT.grep }],
                  }),
                );
                return;
              }
              const rawOutput = outputLines.join("\n");
              const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
              truncation.totalLines = outputLineCount;
              truncation.totalBytes = outputBytes - 1;
              let output = truncation.content;
              const notices: string[] = [];
              if (matchLimitReached) {
                notices.push(
                  `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
                );
              }
              if (truncation.truncated) {
                notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
              }
              if (linesTruncated) {
                notices.push(
                  `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
                );
              }
              if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
              settle(() =>
                resolvePromise({
                  output: [{ type: "text", text: output }],
                }),
              );
            });
          } catch (error) {
            settle(() => rejectPromise(error));
          }
        })();
      });
    },
  });
}

function createWorkspaceEditTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "edit",
    description:
      "Edit a single file inside the workspace using exact text replacement. Every oldText must match a unique, non-overlapping region of the original file.",
    parameters: Type.Object(
      {
        path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
        edits: Type.Array(
          Type.Object(
            {
              oldText: Type.String({ description: "Exact text to replace (must be unique)" }),
              newText: Type.String({ description: "Replacement text" }),
            },
            { additionalProperties: false },
          ),
          { minItems: 1, description: "One or more targeted non-overlapping replacements" },
        ),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute({ path: rawPath, edits }, _api, context) {
      context.abortSignal?.throwIfAborted();
      const normalized = toolPath(rawPath);
      const targetPath = isAbsolute(normalized) ? normalized : resolve(workspace, normalized);
      assertAllowedWorkspacePath(targetPath, workspace, rawPath);

      const original = await fsReadFile(targetPath, "utf8");
      const matches: Array<{ start: number; end: number; newText: string }> = [];

      for (const edit of edits) {
        if (!edit.oldText) {
          throw new Error("edit oldText must not be empty");
        }
        const first = original.indexOf(edit.oldText);
        if (first < 0) {
          throw new Error(`Could not find exact oldText in ${rawPath}`);
        }
        if (original.indexOf(edit.oldText, first + 1) >= 0) {
          throw new Error(`oldText matched multiple locations in ${rawPath}; provide more context`);
        }
        matches.push({ start: first, end: first + edit.oldText.length, newText: edit.newText });
      }

      matches.sort((a, b) => a.start - b.start);
      for (let i = 1; i < matches.length; i++) {
        if (matches[i]!.start < matches[i - 1]!.end) {
          throw new Error("Overlapping edits are not allowed");
        }
      }

      let updated = original;
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i]!;
        updated = updated.slice(0, m.start) + m.newText + updated.slice(m.end);
      }

      if (updated === original) {
        throw new Error(`No changes made to ${rawPath}`);
      }

      await fsWriteFile(targetPath, updated, "utf8");
      const rel = relative(realpathSync(workspace), realpathSync(targetPath)).replace(/\\/g, "/");
      const patch = generateUnifiedPatch(rel, original, updated);
      return {
        output: [{ type: "text", text: patch || `Updated ${rawPath}` }],
        details: { path: rel, edits: edits.length },
      };
    },
  });
}

function createWorkspaceWriteTool(workspace: string): ToolRegistration<any, any> {
  return defineTool({
    name: "write",
    description:
      "Write content to a file inside the workspace. Creates the file and parent directories if they do not exist, or overwrites an existing file.",
    parameters: Type.Object(
      {
        path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
        content: Type.String({ description: "Content to write to the file" }),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute({ path: rawPath, content }, _api, context) {
      context.abortSignal?.throwIfAborted();
      const normalized = toolPath(rawPath);
      const targetPath = isAbsolute(normalized) ? normalized : resolve(workspace, normalized);
      assertAllowedWorkspacePath(targetPath, workspace, rawPath);
      const parentDir = dirname(targetPath);
      assertAllowedWorkspacePath(parentDir, workspace, rawPath);

      await fsMkdir(parentDir, { recursive: true });
      // Re-verify after directory creation in case of symlink races.
      assertAllowedWorkspacePath(targetPath, workspace, rawPath);
      await fsWriteFile(targetPath, content, "utf8");

      const bytes = Buffer.byteLength(content, "utf8");
      return {
        output: [{ type: "text", text: `Successfully wrote ${bytes} bytes to ${rawPath}` }],
        details: { bytes },
      };
    },
  });
}

export function createWorkspaceTools(
  workspace: string,
  allowedTools?: readonly string[],
): ToolRegistration<any, any>[] {
  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  const tools: ToolRegistration<any, any>[] = [];
  if (!allowed || allowed.has("read")) {
    tools.push(createWorkspaceReadTool(workspace));
  }
  if (!allowed || allowed.has("grep")) {
    tools.push(createWorkspaceGrepTool(workspace));
  }
  if (!allowed || allowed.has("find")) {
    tools.push(createWorkspaceFindTool(workspace));
  }
  if (!allowed || allowed.has("ls")) {
    tools.push(createWorkspaceLsTool(workspace));
  }
  if (allowed?.has("edit")) {
    tools.push(createWorkspaceEditTool(workspace));
  }
  if (allowed?.has("write")) {
    tools.push(createWorkspaceWriteTool(workspace));
  }
  return tools;
}

export function checkWorkspaceToolCall(
  workspace: string,
  toolName: string,
  input: Record<string, unknown>,
  allowedTools?: ReadonlySet<string>,
): { block: string } | undefined {
  if (allowedTools && !allowedTools.has(toolName)) {
    return { block: `Tool is not allowed for the Slack service: ${toolName}` };
  }
  if (!PATH_TOOLS.has(toolName)) return undefined;
  const path = typeof input.path === "string" ? input.path : ".";
  if (!isPathInWorkspace(path, workspace)) {
    return { block: `Path is outside the configured workspace: ${path}` };
  }
  if (isSensitiveWorkspacePath(path, workspace)) {
    return { block: "Access to sensitive workspace paths is blocked" };
  }
  return undefined;
}

export function workspacePolicy(
  workspace: string,
  allowedTools?: readonly string[],
): Extension<ToolRegistration<any, any>> {
  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  return defineExtension({
    name: "slack-workspace-policy",
    tools: createWorkspaceTools(workspace, allowedTools),
    hooks: [
      hook(ToolTask, {
        beforeTool(call) {
          return checkWorkspaceToolCall(workspace, call.name, call.arguments, allowed);
        },
        afterTool(call, result): ToolExecutionResult | undefined {
          if (!PATH_TOOLS.has(call.name) || !result.output) return undefined;
          let changed = false;
          const shouldRedactContent = CONTENT_REDACTION_TOOLS.has(call.name);
          const output = result.output.map((item) => {
            if (item.type !== "text") return item;
            const filtered = filterSensitiveToolOutput(
              call.name,
              call.arguments as { path?: unknown },
              item.text,
              workspace,
            );
            changed ||= filtered.blocked;
            const text = shouldRedactContent
              ? redactStructuredSecrets(filtered.text)
              : filtered.text;
            if (text !== filtered.text) changed = true;
            return { ...item, text };
          });
          return changed ? { ...result, output } : undefined;
        },
      }),
    ],
  });
}
