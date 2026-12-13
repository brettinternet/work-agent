import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { GitInspectInput } from "./brokered-git.ts";
import {
  activitySparkline,
  boundedInteger,
  contributorLabels,
  dateKey,
  fileAges,
  firstCommit,
  formatStats,
  formatStatus,
  histogram,
  historyCommits,
  MAX_COUPLING_COMMITS,
  MAX_COUPLING_FILES_PER_COMMIT,
  ranked,
  repositoryPath,
  revision,
  trackedFiles,
  withTruncationNote,
} from "./brokered-git-common.ts";
import {
  type BrokeredCommandExecutor,
  formatByteCount,
  git,
  present,
  rawGit,
} from "./brokered-runner.ts";
import type { GitSlackIdentityResolver } from "./git-slack-identities.ts";

export type GitInsightAction =
  | "activity_calendar"
  | "code_age"
  | "file_ownership"
  | "bus_factor"
  | "stale_branches"
  | "largest_files"
  | "oldest_files"
  | "change_coupling"
  | "commit_streaks"
  | "repo_health"
  | "contributor_trivia";

async function formatLargestFiles(
  repository: string,
  workspace: string,
  limit: number,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const rows = (await trackedFiles(repository, workspace, signal, execute))
    .map((path) => {
      const stat = statSync(resolve(repository, path), { throwIfNoEntry: false });
      return stat?.isFile() ? { path, bytes: stat.size } : undefined;
    })
    .filter((row): row is { path: string; bytes: number } => Boolean(row))
    .sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path))
    .slice(0, limit)
    .map((row, index) => `${index + 1}. ${row.path} — ${formatByteCount(row.bytes)}`);
  return rows.length ? `Largest tracked files:\n${rows.join("\n")}` : "No tracked files.";
}

export async function formatContributorTrivia(
  repository: string,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const { commits, truncated, maxCommits } = await historyCommits(
    repository,
    workspace,
    undefined,
    signal,
    execute,
    { includePaths: true },
  );
  const authors = ranked(histogram(commits.map((commit) => commit.author)));
  const weekdays = ranked(
    histogram(
      commits.map((commit) =>
        new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(
          new Date(commit.timestamp * 1000),
        ),
      ),
    ),
  );
  const biggest = [...commits].sort(
    (left, right) => right.paths.length - left.paths.length || left.hash.localeCompare(right.hash),
  )[0];
  const longest = (
    await git(repository, ["log", `--max-count=${maxCommits}`, "--format=%s"], signal, execute)
  )
    .split("\n")
    .sort((left, right) => right.length - left.length)[0];
  const fileTypes = formatStats(
    await git(repository, ["ls-files", "-z"], signal, execute),
    repository,
    workspace,
  )
    .split("\n")
    .slice(1, 3)
    .join(" ");
  return withTruncationNote(
    [
      `First commit: ${await firstCommit(repository, signal, execute)}`,
      `Most prolific contributor: ${authors[0]?.[0] ?? "unknown"} (${authors[0]?.[1] ?? 0} commits)`,
      `Busiest weekday: ${weekdays[0]?.[0] ?? "unknown"} (${weekdays[0]?.[1] ?? 0} commits)`,
      `Biggest commit: ${biggest ? `${biggest.hash.slice(0, 8)} (${biggest.paths.length} file touches)` : "unknown"}`,
      `Longest commit subject: ${longest || "(none)"}`,
      `Most common file type: ${fileTypes || "unknown"}`,
    ].join("\n"),
    truncated,
    maxCommits,
  );
}

export async function runGitInsightAction(
  action: GitInsightAction,
  input: GitInspectInput,
  repository: string,
  workspace: string,
  limit: number,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
  identityResolver?: GitSlackIdentityResolver,
): Promise<string> {
  switch (action) {
    case "activity_calendar": {
      const days = boundedInteger(input.days, 84, 7, 365, "days");
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: false },
      );
      const dates = ranked(histogram(commits.map((commit) => dateKey(commit.timestamp))));
      const daily = dates
        .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
        .map(([date, count]) => `${date} ${"#".repeat(Math.min(count, 20))} ${count}`);
      return present(
        withTruncationNote(
          `Activity over ${days} days (${commits.length} commits)\n${activitySparkline(commits.map((commit) => commit.timestamp))}\n\n${daily.join("\n") || "No activity."}`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "code_age": {
      const {
        files: ages,
        truncated,
        maxCommits,
      } = await fileAges(repository, workspace, signal, execute);
      const now = Date.now() / 1000;
      const buckets = { "<30 days": 0, "30–179 days": 0, "180–364 days": 0, "1+ years": 0 };
      for (const file of ages) {
        const days = (now - file.timestamp) / 86_400;
        if (days < 30) buckets["<30 days"]++;
        else if (days < 180) buckets["30–179 days"]++;
        else if (days < 365) buckets["180–364 days"]++;
        else buckets["1+ years"]++;
      }
      return withTruncationNote(
        [
          `Tracked files aged: ${ages.length}`,
          ...Object.entries(buckets).map(([name, count]) => `- ${name}: ${count}`),
        ].join("\n"),
        truncated,
        maxCommits,
      );
    }
    case "file_ownership": {
      const path = repositoryPath(input.path, repository, workspace);
      const output = await git(
        repository,
        ["blame", "--line-porcelain", "--no-textconv", revision(input.revision), "--", path],
        signal,
        execute,
      );
      const authors = ranked(
        histogram(
          output
            .split("\n")
            .filter((line) => line.startsWith("author "))
            .map((line) => line.slice(7)),
        ),
      );
      const total = authors.reduce((sum, [, count]) => sum + count, 0);
      return present(
        `Ownership for ${path} (${total} lines):\n${authors
          .slice(0, limit)
          .map(
            ([author, count]) =>
              `- ${author}: ${count} lines (${((count / total) * 100).toFixed(1)}%)`,
          )
          .join("\n")}`,
      );
    }
    case "bus_factor": {
      const days = boundedInteger(input.days, 180, 7, 3650, "days");
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: false },
      );
      const labels = await contributorLabels(repository, commits, identityResolver);
      const authors = ranked(histogram(commits.map((commit) => commit.email)));
      const total = commits.length || 1;
      let cumulative = 0;
      let busFactor = 0;
      for (const [, count] of authors) {
        cumulative += count;
        busFactor++;
        if (cumulative / total >= 0.5) break;
      }
      return present(
        withTruncationNote(
          `Approximate bus factor over ${days} days: ${busFactor}\nContributors needed for 50% of commits: ${
            authors
              .slice(0, limit)
              .map(
                ([email, count]) =>
                  `${labels.get(email) ?? email} (${((count / total) * 100).toFixed(1)}%)`,
              )
              .join(", ") || "none"
          }`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "stale_branches": {
      const output = await git(
        repository,
        [
          "for-each-ref",
          "--sort=committerdate",
          "--format=%(refname:short)%09%(committerdate:unix)%09%(committerdate:short)%09%(subject)",
          "refs/heads",
        ],
        signal,
        execute,
      );
      const rows = output
        .trim()
        .split("\n")
        .filter(Boolean)
        .slice(0, limit)
        .map((line) => {
          const [branch = "unknown", timestamp = "0", date = "unknown", ...subject] =
            line.split("\t");
          const age = Math.max(0, Math.floor((Date.now() / 1000 - Number(timestamp)) / 86_400));
          return `${branch} — ${age} days (${date}) — ${subject.join("\t")}`;
        });
      return present(`Local branches, stalest first:\n${rows.join("\n") || "(none)"}`);
    }
    case "largest_files":
      return present(await formatLargestFiles(repository, workspace, limit, signal, execute));
    case "oldest_files": {
      const {
        files: ages,
        truncated,
        maxCommits,
      } = await fileAges(repository, workspace, signal, execute);
      const rows = ages
        .sort(
          (left, right) => left.timestamp - right.timestamp || left.path.localeCompare(right.path),
        )
        .slice(0, limit)
        .map((file, index) => `${index + 1}. ${file.path} — ${dateKey(file.timestamp)}`);
      return present(
        withTruncationNote(
          `Oldest unchanged tracked files:\n${rows.join("\n") || "(none)"}`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "change_coupling": {
      const days = boundedInteger(input.days, 180, 7, 3650, "days");
      const pairs = new Map<string, number>();
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: true, maxCommits: MAX_COUPLING_COMMITS },
      );
      for (const commit of commits) {
        const paths = [...new Set(commit.paths)].sort().slice(0, MAX_COUPLING_FILES_PER_COMMIT);
        for (let left = 0; left < paths.length; left++) {
          for (let right = left + 1; right < paths.length; right++) {
            const key = `${paths[left]}\0${paths[right]}`;
            pairs.set(key, (pairs.get(key) ?? 0) + 1);
          }
        }
      }
      const rows = ranked(pairs)
        .slice(0, limit)
        .map(
          ([pair, count], index) => `${index + 1}. ${pair.replace("\0", " ↔ ")} — ${count} commits`,
        );
      return present(
        withTruncationNote(
          `Files that change together over ${days} days (latest ${commits.length} commits analyzed):\n${rows.join("\n") || "(none)"}`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "commit_streaks": {
      const days = boundedInteger(input.days, 3650, 30, 3650, "days");
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: false },
      );
      const dates = [...new Set(commits.map((commit) => dateKey(commit.timestamp)))].sort();
      let longest = 0;
      let current = 0;
      let previous: number | undefined;
      for (const date of dates) {
        const day = Date.parse(`${date}T00:00:00Z`) / 86_400_000;
        current = previous !== undefined && day === previous + 1 ? current + 1 : 1;
        longest = Math.max(longest, current);
        previous = day;
      }
      const latest = dates.at(-1);
      let active = 0;
      if (latest) {
        const latestDay = Date.parse(`${latest}T00:00:00Z`) / 86_400_000;
        const today = Math.floor(Date.now() / 86_400_000);
        if (today - latestDay <= 1) {
          active = 1;
          for (let index = dates.length - 2; index >= 0; index--) {
            const next = Date.parse(`${dates[index + 1]}T00:00:00Z`) / 86_400_000;
            const day = Date.parse(`${dates[index]}T00:00:00Z`) / 86_400_000;
            if (next - day !== 1) break;
            active++;
          }
        }
      }
      return withTruncationNote(
        `Longest daily commit streak: ${longest} day(s)\nCurrent streak: ${active} day(s)\nLatest active day: ${latest ?? "none"}\nActive days measured: ${dates.length}`,
        truncated,
        maxCommits,
      );
    }
    case "repo_health": {
      const [branch, status, latest] = await Promise.all([
        git(repository, ["branch", "--show-current"], signal, execute),
        git(
          repository,
          ["status", "--porcelain=v1", "--ignore-submodules=all", "-z"],
          signal,
          execute,
        ),
        git(repository, ["log", "-1", "--format=%ct"], signal, execute),
      ]);
      const upstream = await rawGit(
        repository,
        ["rev-parse", "--abbrev-ref", "@{upstream}"],
        signal,
        execute,
      );
      let divergence = "No local upstream configured.";
      if (upstream.code === 0) {
        const name = revision(upstream.stdout.trim());
        const counts = (
          await git(
            repository,
            ["rev-list", "--left-right", "--count", `${name}...HEAD`, "--"],
            signal,
            execute,
          )
        )
          .trim()
          .split(/\s+/);
        divergence = `Upstream ${name}: ${counts[0] ?? 0} behind, ${counts[1] ?? 0} ahead`;
      }
      const visibleStatus = formatStatus(status, repository, workspace);
      const latestAge = Math.max(
        0,
        Math.floor((Date.now() / 1000 - Number(latest.trim())) / 86_400),
      );
      return `Branch: ${branch.trim() || "(detached)"}\nLatest commit: ${latestAge} day(s) ago (${latestAge > 90 ? "stale" : "fresh"})\n${divergence}\nWorking tree: ${visibleStatus.includes("Working tree clean") ? "clean" : "has visible changes"}`;
    }
    case "contributor_trivia":
      return present(await formatContributorTrivia(repository, workspace, signal, execute));
  }
}
