import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type BrokeredCommandExecutor, git } from "./brokered-runner.ts";
import type { GitSlackIdentityResolver } from "./git-slack-identities.ts";
import { isPathInWorkspace, isSensitiveWorkspacePath } from "./workspace-policy.ts";

export const MAX_ANALYSIS_FILES = 20_000;
export const MAX_HISTORY_COMMITS = 2_000;
export const MAX_HISTORY_COMMITS_WITH_PATHS = 500;
export const MAX_COUPLING_COMMITS = 500;
export const MAX_COUPLING_FILES_PER_COMMIT = 50;

export interface HistoryCommit {
  hash: string;
  timestamp: number;
  author: string;
  email: string;
  paths: string[];
}

export interface HistoryScanResult {
  commits: HistoryCommit[];
  truncated: boolean;
  maxCommits: number;
}

export interface ShortlogContributor {
  author: string;
  email: string;
  commits: number;
}

export async function requireRepositoryRoot(
  repositoryPath: string | undefined,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const selected = repositoryPath?.trim() || ".";
  if (isAbsolute(selected)) {
    throw new Error("repository must be relative to the configured workspace");
  }
  const candidate = resolve(realpathSync(workspace), selected);
  if (!isPathInWorkspace(candidate, workspace)) {
    throw new Error("repository must identify a directory inside the configured workspace");
  }
  if (isSensitiveWorkspacePath(candidate, workspace)) {
    throw new Error("access to sensitive workspace paths is blocked");
  }
  if (!statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("repository must identify an existing directory");
  }

  const repository = realpathSync(candidate);
  if (!statSync(join(repository, ".git"), { throwIfNoEntry: false })) {
    throw new Error(
      "repository must identify a Git repository root; refusing to inspect an enclosing repository",
    );
  }
  const root = (await git(repository, ["rev-parse", "--show-toplevel"], signal, execute)).trim();
  if (!root || realpathSync(root) !== repository) {
    throw new Error(
      "repository must identify a Git repository root; refusing to inspect an enclosing repository",
    );
  }
  return repository;
}

export function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return selected;
}

export function repositoryPath(
  path: string | undefined,
  repository: string,
  workspace: string,
): string {
  if (!path?.trim()) throw new Error("path is required for this git action");
  let normalized = path.trim().replace(/^@/, "");
  if (isAbsolute(normalized)) throw new Error("path must be relative to the selected repository");
  normalized = relative(repository, resolve(repository, normalized));
  if (!normalized || normalized.startsWith("..") || isAbsolute(normalized)) {
    throw new Error("path must identify a file inside the selected repository");
  }
  const absolute = resolve(repository, normalized);
  if (!isPathInWorkspace(absolute, repository)) {
    throw new Error("path resolves outside the selected repository");
  }
  if (isSensitiveWorkspacePath(absolute, workspace)) {
    throw new Error("access to sensitive workspace paths is blocked");
  }
  return normalized.replaceAll("\\", "/");
}

export function literalPathspec(path: string): string {
  return `:(top,literal)${path}`;
}

export function revision(value: string | undefined): string {
  const selected = value?.trim() || "HEAD";
  if (!/^[A-Za-z0-9][A-Za-z0-9._/@{}^~/-]{0,127}$/.test(selected) || selected.includes("..")) {
    throw new Error("revision must be a simple commit ID or ref name");
  }
  return selected;
}

export function fixedText(value: string | undefined, name: string, maximum = 200): string {
  const selected = value?.trim();
  if (!selected) throw new Error(`${name} is required for this action`);
  if (selected.length > maximum || /[\0\r\n]/.test(selected)) {
    throw new Error(`${name} must be a single line of at most ${maximum} characters`);
  }
  return selected;
}

export function isSensitiveGitPath(path: string, repository: string, workspace: string): boolean {
  return isSensitiveWorkspacePath(resolve(repository, path), workspace);
}

export function formatStatus(output: string, repository: string, workspace: string): string {
  const records = output.split("\0").filter(Boolean);
  const visible: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.startsWith("## ")) {
      visible.push(record);
      continue;
    }
    const status = record.slice(0, 2);
    const path = record.slice(3);
    const renamed = status.includes("R") || status.includes("C") ? records[++index] : undefined;
    if (
      isSensitiveGitPath(path, repository, workspace) ||
      (renamed && isSensitiveGitPath(renamed, repository, workspace))
    ) {
      continue;
    }
    visible.push(`${status} ${renamed ? `${renamed} -> ${path}` : path}`);
  }
  return visible.join("\n") || "Working tree clean (sensitive paths, if any, are omitted).";
}

export function formatStats(output: string, repository: string, workspace: string): string {
  const files = output
    .split("\0")
    .filter((path) => path && !isSensitiveGitPath(path, repository, workspace));
  const extensions = new Map<string, number>();
  for (const path of files) {
    const name = path.split("/").at(-1) ?? path;
    const match = /(?:^|\.)([^.]+)$/.exec(name);
    const extension =
      name.includes(".") && match ? `.${match[1]!.toLowerCase()}` : "(no extension)";
    extensions.set(extension, (extensions.get(extension) ?? 0) + 1);
  }
  const top = [...extensions.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 12)
    .map(([extension, count]) => `- ${extension}: ${count}`);
  return [`Tracked files: ${files.length}`, "Top file types:", ...top].join("\n");
}

export async function trackedFiles(
  repository: string,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string[]> {
  const output = await git(repository, ["ls-files", "-z"], signal, execute);
  const files = output
    .split("\0")
    .filter(
      (path) =>
        path &&
        !isSensitiveGitPath(path, repository, workspace) &&
        isPathInWorkspace(resolve(repository, path), repository),
    );
  if (files.length > MAX_ANALYSIS_FILES) {
    throw new Error(`Repository exceeds the ${MAX_ANALYSIS_FILES}-file insight analysis limit`);
  }
  return files;
}

export function withTruncationNote(output: string, truncated: boolean, maxCommits: number): string {
  return truncated
    ? `${output}\nNote: history scan truncated to the latest ${maxCommits} commits.`
    : output;
}

export async function shortlogContributors(
  repository: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<ShortlogContributor[]> {
  const output = await git(
    repository,
    ["shortlog", "--summary", "--numbered", "--email", "HEAD"],
    signal,
    execute,
  );
  const byEmail = new Map<string, ShortlogContributor>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\t(.*?)\s*<([^>]*)>\s*$/.exec(line);
    if (!match) continue;
    const commits = Number(match[1]);
    const author = match[2]!.trim() || "Unknown";
    const email = match[3]!.trim();
    const existing = byEmail.get(email);
    if (existing) {
      existing.commits += commits;
    } else {
      byEmail.set(email, { author, email, commits });
    }
  }
  return [...byEmail.values()].sort(
    (left, right) => right.commits - left.commits || left.email.localeCompare(right.email),
  );
}

export async function historyCommits(
  repository: string,
  workspace: string,
  days: number | undefined,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
  options: { includePaths?: boolean; maxCommits?: number } = {},
): Promise<HistoryScanResult> {
  const includePaths = options.includePaths ?? true;
  const maxCommits =
    options.maxCommits ?? (includePaths ? MAX_HISTORY_COMMITS_WITH_PATHS : MAX_HISTORY_COMMITS);
  const output = await git(
    repository,
    [
      "log",
      `--max-count=${maxCommits + 1}`,
      ...(days === undefined ? [] : [`--since=${days}.days`]),
      "--format=@@@%H%x09%ct%x09%aN%x09%aE",
      ...(includePaths ? ["--name-only", "--no-renames"] : []),
    ],
    signal,
    execute,
  );
  const commits: HistoryCommit[] = [];
  let current: HistoryCommit | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("@@@")) {
      const [hash = "", timestamp = "0", author = "Unknown", email = ""] = line
        .slice(3)
        .split("\t");
      current = { hash, timestamp: Number(timestamp), author, email, paths: [] };
      commits.push(current);
    } else if (
      includePaths &&
      line &&
      current &&
      !isSensitiveGitPath(line, repository, workspace)
    ) {
      current.paths.push(line);
    }
  }
  const truncated = commits.length > maxCommits;
  return {
    commits: truncated ? commits.slice(0, maxCommits) : commits,
    truncated,
    maxCommits,
  };
}

export async function contributorLabels(
  repository: string,
  entries: ReadonlyArray<{ author: string; email: string }>,
  identityResolver?: GitSlackIdentityResolver,
): Promise<Map<string, string>> {
  const authors = new Map<string, { name: string; email: string }>();
  for (const entry of entries) authors.set(entry.email, { name: entry.author, email: entry.email });
  const labels = new Map<string, string>();
  await Promise.all(
    [...authors.values()].map(async ({ name, email }) => {
      const identity = identityResolver
        ? await identityResolver.resolve(repository, email)
        : undefined;
      labels.set(
        email,
        identity
          ? `${name} (Slack: ${identity.slackName ?? identity.slackUserId}, ${identity.slackUserId})`
          : name,
      );
    }),
  );
  return labels;
}

export function dateKey(timestamp: number): string {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

export function histogram<T>(values: readonly T[]): Map<T, number> {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function ranked<T>(counts: Map<T, number>): Array<[T, number]> {
  return [...counts.entries()].sort(
    (left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])),
  );
}

export function topLevelArea(path: string): string {
  const [first] = path.split("/");
  return path.includes("/") ? `${first}/` : "(repository root)";
}

export function activitySparkline(timestamps: readonly number[], weeks = 12): string {
  const now = Date.now();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const counts = Array.from({ length: weeks }, () => 0);
  for (const timestamp of timestamps) {
    const age = now - timestamp * 1000;
    const index = weeks - 1 - Math.floor(age / weekMs);
    if (index >= 0 && index < weeks) counts[index]++;
  }
  const bars = "▁▂▃▄▅▆▇█";
  const maximum = Math.max(...counts, 1);
  const sparkline = counts
    .map((count) => bars[Math.round((count / maximum) * (bars.length - 1))])
    .join("");
  return `${sparkline}  ${counts.join(" · ")} commits/week`;
}

export async function rootCommit(
  repository: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string | undefined> {
  const roots = (await git(repository, ["rev-list", "--max-parents=0", "HEAD"], signal, execute))
    .trim()
    .split("\n");
  return roots.at(-1) || undefined;
}

export async function firstCommit(
  repository: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const root = await rootCommit(repository, signal, execute);
  if (!root) return "(no commits)";
  return (
    await git(
      repository,
      ["show", "-s", "--date=short", "--format=%h %ad %an — %s", root],
      signal,
      execute,
    )
  ).trim();
}

export async function fileAges(
  repository: string,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<{
  files: Array<{ path: string; timestamp: number }>;
  truncated: boolean;
  maxCommits: number;
}> {
  const files = new Set(await trackedFiles(repository, workspace, signal, execute));
  const ages = new Map<string, number>();
  const { commits, truncated, maxCommits } = await historyCommits(
    repository,
    workspace,
    undefined,
    signal,
    execute,
    { includePaths: true },
  );
  for (const commit of commits) {
    for (const path of commit.paths) {
      if (files.has(path) && !ages.has(path)) ages.set(path, commit.timestamp);
    }
  }
  return {
    files: [...files].map((path) => ({ path, timestamp: ages.get(path) ?? 0 })),
    truncated,
    maxCommits,
  };
}
