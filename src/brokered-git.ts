import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { formatSize, generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import {
  boundedInteger,
  contributorLabels,
  fixedText,
  formatStats,
  formatStatus,
  isSensitiveGitPath,
  literalPathspec,
  MAX_HISTORY_COMMITS_WITH_PATHS,
  repositoryPath,
  requireRepositoryRoot,
  revision,
  shortlogContributors,
} from "./brokered-git-common.ts";
import { runGitInsightAction } from "./brokered-git-insights.ts";
import {
  type BrokeredCommandExecutor,
  executeBrokeredCommand,
  git,
  MAX_CAPTURE_BYTES,
  present,
  rawGit,
} from "./brokered-runner.ts";
import type { GitSlackIdentityResolver } from "./git-slack-identities.ts";

export const GIT_ACTIONS = [
  "overview",
  "status",
  "branches",
  "tags",
  "log",
  "diff",
  "show_file",
  "blame",
  "file_history",
  "contributors",
  "identities",
  "hotspots",
  "stats",
  "commit_details",
  "search_commits",
  "branch_divergence",
  "release_notes",
  "activity_calendar",
  "code_age",
  "file_ownership",
  "bus_factor",
  "stale_branches",
  "largest_files",
  "oldest_files",
  "change_coupling",
  "commit_streaks",
  "repo_health",
  "contributor_trivia",
] as const;

export type GitAction = (typeof GIT_ACTIONS)[number];

export interface GitInspectInput {
  action: GitAction;
  repository?: string;
  path?: string;
  revision?: string;
  baseRevision?: string;
  headRevision?: string;
  query?: string;
  startLine?: number;
  endLine?: number;
  limit?: number;
  days?: number;
  staged?: boolean;
}

function formatChangedFiles(output: string, repository: string, workspace: string): string {
  const records = output.split("\0").filter(Boolean);
  const visible: string[] = [];
  for (let index = 0; index < records.length; ) {
    const status = records[index++] ?? "?";
    const first = records[index++];
    const second = status.startsWith("R") || status.startsWith("C") ? records[index++] : undefined;
    if (
      !first ||
      isSensitiveGitPath(first, repository, workspace) ||
      (second && isSensitiveGitPath(second, repository, workspace))
    ) {
      continue;
    }
    visible.push(`${status}\t${second ? `${first} -> ${second}` : first}`);
  }
  return visible.join("\n") || "(none visible)";
}

async function gitObjectContents(
  object: string,
  repository: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const exists = await rawGit(repository, ["cat-file", "-e", object], signal, execute);
  if (exists.code !== 0) return "";
  return git(repository, ["show", "--no-ext-diff", "--no-textconv", object], signal, execute);
}

function workingTreeContents(path: string, repository: string): string {
  const absolute = resolve(repository, path);
  const stat = statSync(absolute, { throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isFile()) throw new Error("diff path must identify a regular file");
  if (stat.size > MAX_CAPTURE_BYTES) {
    throw new Error(`diff input exceeds the ${formatSize(MAX_CAPTURE_BYTES)} limit`);
  }
  const contents = readFileSync(absolute);
  if (contents.includes(0)) throw new Error("binary file diffs are not supported");
  return contents.toString("utf8");
}

function formatHotspots(
  output: string,
  repository: string,
  workspace: string,
  limit: number,
  days: number,
): string {
  const counts = new Map<string, number>();
  for (const path of output.split("\n")) {
    if (!path || isSensitiveGitPath(path, repository, workspace)) continue;
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  const rows = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(
      ([path, count], index) => `${index + 1}. ${path} — ${count} commit${count === 1 ? "" : "s"}`,
    );
  return rows.length
    ? `Most frequently changed files in the last ${days} days:\n${rows.join("\n")}`
    : `No file changes found in the last ${days} days.`;
}

export async function runGitInspection(
  input: GitInspectInput,
  workspace: string,
  signal?: AbortSignal,
  execute: BrokeredCommandExecutor = executeBrokeredCommand,
  identityResolver?: GitSlackIdentityResolver,
): Promise<string> {
  const repository = await requireRepositoryRoot(input.repository, workspace, signal, execute);
  const limit = boundedInteger(input.limit, 20, 1, 100, "limit");
  switch (input.action) {
    case "overview": {
      const [branch, commitCount, latest, status] = await Promise.all([
        git(repository, ["branch", "--show-current"], signal, execute),
        git(repository, ["rev-list", "--count", "HEAD"], signal, execute),
        git(repository, ["log", "-1", "--date=short", "--format=%h %ad %an — %s"], signal, execute),
        git(
          repository,
          ["status", "--porcelain=v1", "--branch", "--ignore-submodules=all", "-z"],
          signal,
          execute,
        ),
      ]);
      return present(
        [
          `Branch: ${branch.trim() || "(detached)"}`,
          `Commits: ${commitCount.trim()}`,
          `Latest: ${latest.trim()}`,
          "Status:",
          formatStatus(status, repository, workspace),
        ].join("\n"),
      );
    }
    case "status":
      return present(
        formatStatus(
          await git(
            repository,
            ["status", "--porcelain=v1", "--branch", "--ignore-submodules=all", "-z"],
            signal,
            execute,
          ),
          repository,
          workspace,
        ),
      );
    case "branches":
      return present(
        await git(
          repository,
          [
            "branch",
            "--sort=-committerdate",
            "--format=%(if)%(HEAD)%(then)* %(else)  %(end)%(refname:short)  %(objectname:short)  %(subject)",
          ],
          signal,
          execute,
        ),
      );
    case "tags":
      return present(
        await git(
          repository,
          [
            "tag",
            "--sort=-creatordate",
            "--format=%(refname:short)  %(creatordate:short)  %(subject)",
          ],
          signal,
          execute,
        ),
      );
    case "log":
      return present(
        await git(
          repository,
          ["log", `-${limit}`, "--date=short", "--format=%h %ad %an — %s"],
          signal,
          execute,
        ),
      );
    case "diff": {
      const path = repositoryPath(input.path, repository, workspace);
      const current = input.staged
        ? await gitObjectContents(`:${path}`, repository, signal, execute)
        : workingTreeContents(path, repository);
      const base = await gitObjectContents(
        input.staged ? `HEAD:${path}` : `:${path}`,
        repository,
        signal,
        execute,
      );
      if (base === current) return "(no differences)";
      return present(generateUnifiedPatch(path, base, current));
    }
    case "show_file": {
      const path = repositoryPath(input.path, repository, workspace);
      return present(
        await git(
          repository,
          ["show", "--no-ext-diff", "--no-textconv", `${revision(input.revision)}:${path}`],
          signal,
          execute,
        ),
      );
    }
    case "blame": {
      const path = repositoryPath(input.path, repository, workspace);
      const start = input.startLine;
      const end = input.endLine;
      if ((start === undefined) !== (end === undefined)) {
        throw new Error("startLine and endLine must be provided together");
      }
      const range =
        start === undefined
          ? []
          : [
              "-L",
              `${boundedInteger(start, 1, 1, 1_000_000, "startLine")},${boundedInteger(end, start, start, 1_000_000, "endLine")}`,
            ];
      return present(
        await git(
          repository,
          ["blame", "--no-textconv", ...range, revision(input.revision), "--", path],
          signal,
          execute,
        ),
      );
    }
    case "file_history": {
      const path = repositoryPath(input.path, repository, workspace);
      return present(
        await git(
          repository,
          [
            "log",
            `-${limit}`,
            "--follow",
            "--date=short",
            "--format=%h %ad %an — %s",
            "--",
            literalPathspec(path),
          ],
          signal,
          execute,
        ),
      );
    }
    case "contributors": {
      const authors = await shortlogContributors(repository, signal, execute);
      const labels = await contributorLabels(repository, authors, identityResolver);
      return present(
        authors
          .slice(0, limit)
          .map(
            ({ email, commits }) =>
              `${commits.toString().padStart(6)}\t${labels.get(email) ?? email}`,
          )
          .join("\n"),
      );
    }
    case "identities": {
      const authors = (await shortlogContributors(repository, signal, execute)).sort(
        (left, right) => left.email.localeCompare(right.email),
      );
      const rows = await Promise.all(
        authors.map(async ({ email, author }) => {
          const identity = identityResolver
            ? await identityResolver.resolve(repository, email)
            : undefined;
          return identity
            ? `${author} <${email}> → ${identity.slackName ?? identity.slackUserId} (${identity.slackUserId}, ${identity.source})`
            : `${author} <${email}> → unresolved`;
        }),
      );
      return present(rows.join("\n") || "No commit authors found.");
    }
    case "hotspots": {
      const days = boundedInteger(input.days, 30, 1, 365, "days");
      const output = await git(
        repository,
        [
          "log",
          `--max-count=${MAX_HISTORY_COMMITS_WITH_PATHS}`,
          `--since=${days}.days`,
          "--format=",
          "--name-only",
          "--no-renames",
        ],
        signal,
        execute,
      );
      return present(formatHotspots(output, repository, workspace, limit, days));
    }
    case "stats":
      return present(
        formatStats(
          await git(repository, ["ls-files", "-z"], signal, execute),
          repository,
          workspace,
        ),
      );
    case "commit_details": {
      const selected = revision(input.revision);
      const [metadata, names] = await Promise.all([
        git(
          repository,
          [
            "show",
            "-s",
            "--date=iso-strict",
            "--format=Commit: %H%nAuthor: %an%nDate: %ad%nSubject: %s%n%n%b",
            selected,
          ],
          signal,
          execute,
        ),
        git(
          repository,
          ["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-z", selected],
          signal,
          execute,
        ),
      ]);
      return present(
        `${metadata.trimEnd()}\n\nChanged files:\n${formatChangedFiles(names, repository, workspace)}`,
      );
    }
    case "search_commits": {
      const query = fixedText(input.query, "query");
      return present(
        await git(
          repository,
          [
            "log",
            `-${limit}`,
            "--fixed-strings",
            "--regexp-ignore-case",
            `--grep=${query}`,
            "--date=short",
            "--format=%h %ad %an — %s",
          ],
          signal,
          execute,
        ),
      );
    }
    case "branch_divergence": {
      const base = revision(input.baseRevision ?? "main");
      const head = revision(input.headRevision ?? "HEAD");
      const counts = (
        await git(
          repository,
          ["rev-list", "--left-right", "--count", `${base}...${head}`],
          signal,
          execute,
        )
      )
        .trim()
        .split(/\s+/);
      const mergeBase = (await git(repository, ["merge-base", base, head], signal, execute)).trim();
      return `Base ${base}: ${counts[0] ?? "0"} unique commit(s)\nHead ${head}: ${counts[1] ?? "0"} unique commit(s)\nMerge base: ${mergeBase}`;
    }
    case "release_notes": {
      const base = revision(fixedText(input.baseRevision, "baseRevision", 128));
      const head = revision(input.headRevision ?? "HEAD");
      return present(
        await git(
          repository,
          ["log", `-${limit}`, "--date=short", "--format=- %s (%h, %an, %ad)", `${base}..${head}`],
          signal,
          execute,
        ),
      );
    }
    default:
      return runGitInsightAction(
        input.action,
        input,
        repository,
        workspace,
        limit,
        signal,
        execute,
        identityResolver,
      );
  }
}
