import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import {
  access as fsAccess,
  open as fsOpen,
  readdir as fsReaddir,
  readFile as fsReadFile,
  stat as fsStat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  DEFAULT_MAX_BYTES,
  detectSupportedImageMimeTypeFromFile,
  type FindOperations,
  formatSize,
  type GrepToolDetails,
  getAgentDir,
  type InlineExtension,
  type LsOperations,
  type ReadOperations,
  type ToolDefinition,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import { isSensitiveRelativePath, sensitivePathGlobs } from "./sensitive-paths.ts";

const PATH_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
const DEFAULT_GREP_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;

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

/** Mirror Pi's tool path normalization so the policy judges the path the tool will actually open. */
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

/** Mirror Pi's resolveReadPathAsync macOS fallback variants (AM/PM space, NFD, curly quote, NFD+curly). */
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
  const onPath = Bun.which(name);
  if (onPath) return onPath;
  const managed = join(getAgentDir(), "bin", name);
  if (existsSync(managed)) return managed;
  return name;
}

function searchRelativeToWorkspace(searchPath: string, workspace: string): string {
  try {
    return relative(realpathSync(workspace), realpathSync(searchPath));
  } catch {
    return relative(workspace, searchPath);
  }
}

async function* readLocalFileChunks(path: string): AsyncIterable<Uint8Array> {
  const handle = await fsOpen(path, "r");
  try {
    const stats = await handle.stat();
    const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
    yield* handle.createReadStream({ end, autoClose: false });
  } finally {
    await handle.close();
  }
}

function createWorkspaceReadToolDefinition(workspace: string) {
  const operations: ReadOperations = {
    access: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      await fsAccess(targetPath, constants.R_OK);
    },
    readFile: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return fsReadFile(targetPath);
    },
    createReadStream: (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return readLocalFileChunks(targetPath);
    },
    detectImageMimeType: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return detectSupportedImageMimeTypeFromFile(targetPath);
    },
  };
  return createReadToolDefinition(workspace, { operations });
}

function createWorkspaceLsToolDefinition(workspace: string) {
  const operations: LsOperations = {
    exists: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return pathExists(targetPath);
    },
    stat: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return fsStat(targetPath);
    },
    readdir: async (dirPath) => {
      assertAllowedWorkspacePath(dirPath, workspace);
      const entries = await fsReaddir(dirPath);
      return entries.filter((entry) => isAllowedWorkspacePath(join(dirPath, entry), workspace));
    },
  };
  return createLsToolDefinition(workspace, { operations });
}

function createWorkspaceFindToolDefinition(workspace: string) {
  const operations: FindOperations = {
    exists: async (targetPath) => {
      assertAllowedWorkspacePath(targetPath, workspace);
      return pathExists(targetPath);
    },
    glob: async (pattern, searchPath, { limit }) => {
      assertAllowedWorkspacePath(searchPath, workspace);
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

      return new Promise<string[]>((resolvePromise, rejectPromise) => {
        const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        const rl = createInterface({ input: child.stdout });
        let stderr = "";
        const results: string[] = [];
        let stoppedEarly = false;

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
          results.push(line);
          if (results.length >= limit) {
            stoppedEarly = true;
            if (!child.killed) child.kill();
          }
        });

        child.on("error", (error) => {
          rl.close();
          rejectPromise(new Error(`Failed to run fd: ${error.message}`));
        });

        child.on("close", (code) => {
          rl.close();
          if (!stoppedEarly && code !== 0 && results.length === 0) {
            const errorMsg = stderr.trim() || `fd exited with code ${code}`;
            rejectPromise(new Error(errorMsg));
            return;
          }
          resolvePromise(results);
        });
      });
    },
  };
  return createFindToolDefinition(workspace, { operations });
}

function decodeRgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
  return "";
}

function createWorkspaceGrepToolDefinition(workspace: string) {
  const base = createGrepToolDefinition(workspace);
  const tool: typeof base = {
    ...base,
    async execute(
      _toolCallId,
      { pattern, path: searchDir, glob, ignoreCase, literal, context, limit },
      signal,
      _onUpdate,
      ctx,
    ) {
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
            const effectiveCwd = ctx?.cwd || workspace;
            const rawSearch = searchDir || ".";
            const normalizedSearch = toolPath(rawSearch);
            const searchPath = isAbsolute(normalizedSearch)
              ? normalizedSearch
              : resolve(effectiveCwd, normalizedSearch);
            assertAllowedWorkspacePath(searchPath, workspace, rawSearch);

            let isDirectory: boolean;
            try {
              isDirectory = (await fsStat(searchPath)).isDirectory();
            } catch {
              settle(() => rejectPromise(new Error(`Path not found: ${searchPath}`)));
              return;
            }

            const contextValue =
              context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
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

            // Exclude sensitive paths after any user glob so sensitive files are never opened.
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
                    content: [{ type: "text", text: EMPTY_TOOL_OUTPUT.grep }],
                    details: undefined,
                  }),
                );
                return;
              }
              const rawOutput = outputLines.join("\n");
              const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
              truncation.totalLines = outputLineCount;
              truncation.totalBytes = outputBytes - 1;
              let output = truncation.content;
              const details: GrepToolDetails = {};
              const notices: string[] = [];
              if (matchLimitReached) {
                notices.push(
                  `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
                );
                details.matchLimitReached = effectiveLimit;
              }
              if (truncation.truncated) {
                notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
                details.truncation = truncation;
              }
              if (linesTruncated) {
                notices.push(
                  `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
                );
                details.linesTruncated = true;
              }
              if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
              settle(() =>
                resolvePromise({
                  content: [{ type: "text", text: output }],
                  details: Object.keys(details).length > 0 ? details : undefined,
                }),
              );
            });
          } catch (error) {
            settle(() => rejectPromise(error));
          }
        })();
      });
    },
  };
  return tool;
}

export function createWorkspaceTools(
  workspace: string,
  allowedTools?: readonly string[],
): ToolDefinition<any, any>[] {
  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  const tools: ToolDefinition<any, any>[] = [];
  if (!allowed || allowed.has("read")) {
    tools.push(createWorkspaceReadToolDefinition(workspace) as ToolDefinition<any, any>);
  }
  if (!allowed || allowed.has("grep")) {
    tools.push(createWorkspaceGrepToolDefinition(workspace) as ToolDefinition<any, any>);
  }
  if (!allowed || allowed.has("find")) {
    tools.push(createWorkspaceFindToolDefinition(workspace) as ToolDefinition<any, any>);
  }
  if (!allowed || allowed.has("ls")) {
    tools.push(createWorkspaceLsToolDefinition(workspace) as ToolDefinition<any, any>);
  }
  return tools;
}

export function workspacePolicy(
  workspace: string,
  allowedTools?: readonly string[],
): InlineExtension {
  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  return {
    name: "slack-workspace-policy",
    factory: (pi) => {
      if (typeof pi.registerTool === "function") {
        for (const tool of createWorkspaceTools(workspace, allowedTools)) {
          pi.registerTool(tool);
        }
      }
      pi.on("tool_call", (event) => {
        if (allowed && !allowed.has(event.toolName)) {
          return {
            block: true,
            reason: `Tool is not allowed for the Slack service: ${event.toolName}`,
          };
        }
        if (!PATH_TOOLS.has(event.toolName)) return;
        const input = event.input as { path?: unknown };
        const path = typeof input.path === "string" ? input.path : ".";
        if (!isPathInWorkspace(path, workspace)) {
          return { block: true, reason: `Path is outside the configured workspace: ${path}` };
        }
        if (isSensitiveWorkspacePath(path, workspace)) {
          return { block: true, reason: "Access to sensitive workspace paths is blocked" };
        }
      });
      pi.on("tool_result", (event) => {
        if (!PATH_TOOLS.has(event.toolName)) return;
        const input = event.input as { path?: unknown };
        let blocked = false;
        const content = event.content.map((item) => {
          if (item.type !== "text") return item;
          const filtered = filterSensitiveToolOutput(event.toolName, input, item.text, workspace);
          blocked ||= filtered.blocked;
          return { ...item, text: filtered.text };
        });
        return blocked ? { content } : undefined;
      });
    },
  };
}
