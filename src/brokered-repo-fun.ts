import { runGitInspection } from "./brokered-git.ts";
import {
  activitySparkline,
  boundedInteger,
  firstCommit,
  histogram,
  historyCommits,
  ranked,
  requireRepositoryRoot,
  rootCommit,
  topLevelArea,
  trackedFiles,
  withTruncationNote,
} from "./brokered-git-common.ts";
import { formatContributorTrivia } from "./brokered-git-insights.ts";
import {
  type BrokeredCommandExecutor,
  executeBrokeredCommand,
  git,
  present,
} from "./brokered-runner.ts";

export const REPO_FUN_ACTIONS = [
  "personality",
  "birthday",
  "ancient_artifacts",
  "hot_zone",
  "team_constellation",
  "commit_weather",
  "fortune",
  "activity_sparkline",
  "milestones",
  "trivia",
] as const;

export type RepoFunAction = (typeof REPO_FUN_ACTIONS)[number];

export interface RepoFunInput {
  action: RepoFunAction;
  repository?: string;
  days?: number;
  limit?: number;
}

const FORTUNES = [
  "The next clean abstraction is probably smaller than the current one.",
  "A well-named test will save a future afternoon.",
  "The oldest file remembers why the shortcut exists.",
  "Today's tiny refactor is tomorrow's missing incident.",
  "A suspiciously hot file is asking for a calmer interface.",
  "The repository favors boring code and exciting lunch breaks.",
  "One more focused commit will reveal the path.",
  "The green build approaches, carrying snacks.",
] as const;

export async function runRepoFun(
  input: RepoFunInput,
  workspace: string,
  signal?: AbortSignal,
  execute: BrokeredCommandExecutor = executeBrokeredCommand,
): Promise<string> {
  const repository = await requireRepositoryRoot(input.repository, workspace, signal, execute);
  const days = boundedInteger(input.days, 84, 7, 3650, "days");
  const limit = boundedInteger(input.limit, 10, 1, 50, "limit");
  switch (input.action) {
    case "birthday": {
      const first = await firstCommit(repository, signal, execute);
      const root = await rootCommit(repository, signal, execute);
      const timestamp = root
        ? Number(
            (await git(repository, ["show", "-s", "--format=%ct", root], signal, execute)).trim(),
          )
        : Math.floor(Date.now() / 1000);
      const ageDays = Math.max(0, Math.floor((Date.now() / 1000 - timestamp) / 86_400));
      return `🎂 Codebase birthday\n${first}\nAge: ${ageDays} days (${(ageDays / 365.25).toFixed(1)} years)`;
    }
    case "ancient_artifacts":
      return `🏺 ${await runGitInspection({ action: "oldest_files", repository: input.repository, limit }, workspace, signal, execute)}`;
    case "hot_zone": {
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: true },
      );
      const areas = ranked(histogram(commits.flatMap((commit) => commit.paths.map(topLevelArea))));
      return present(
        withTruncationNote(
          `🔥 Hot zones over ${days} days:\n${
            areas
              .slice(0, limit)
              .map(([area, count], index) => `${index + 1}. ${area} — ${count} touches`)
              .join("\n") || "No recent activity."
          }`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "team_constellation": {
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: true },
      );
      const areas = new Map<string, Map<string, number>>();
      for (const commit of commits) {
        for (const area of new Set(commit.paths.map(topLevelArea))) {
          const authors = areas.get(area) ?? new Map<string, number>();
          authors.set(commit.author, (authors.get(commit.author) ?? 0) + 1);
          areas.set(area, authors);
        }
      }
      const rows = [...areas.entries()]
        .map(([area, authors]) => ({ area, leaders: ranked(authors).slice(0, 3) }))
        .sort((left, right) => (right.leaders[0]?.[1] ?? 0) - (left.leaders[0]?.[1] ?? 0))
        .slice(0, limit)
        .map(
          ({ area, leaders }) =>
            `✦ ${area}: ${leaders.map(([author, count]) => `${author} (${count})`).join(", ")}`,
        );
      return present(
        withTruncationNote(
          `✨ Team constellation over ${days} days:\n${rows.join("\n") || "No stars yet."}`,
          truncated,
          maxCommits,
        ),
      );
    }
    case "commit_weather": {
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: true },
      );
      const touches = commits.reduce((sum, commit) => sum + commit.paths.length, 0);
      const perWeek = commits.length / Math.max(days / 7, 1);
      const weather =
        perWeek >= 25
          ? "🌋 volcanic"
          : perWeek >= 10
            ? "⛈️ stormy"
            : perWeek >= 3
              ? "🌦️ breezy"
              : perWeek > 0
                ? "☀️ calm"
                : "🌙 dormant";
      return withTruncationNote(
        `Commit weather: ${weather}\n${commits.length} commits and ${touches} file touches over ${days} days (${perWeek.toFixed(1)} commits/week).`,
        truncated,
        maxCommits,
      );
    }
    case "fortune": {
      const head = (await git(repository, ["rev-parse", "HEAD"], signal, execute)).trim();
      const index = Number.parseInt(head.slice(0, 8), 16) % FORTUNES.length;
      return `🥠 Repository fortune\n${FORTUNES[index]}`;
    }
    case "activity_sparkline": {
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: false },
      );
      return withTruncationNote(
        `📈 Activity sparkline (${days} days)\n${activitySparkline(commits.map((commit) => commit.timestamp))}`,
        truncated,
        maxCommits,
      );
    }
    case "milestones": {
      const count = Number(
        (await git(repository, ["rev-list", "--count", "HEAD"], signal, execute)).trim(),
      );
      const next = Math.ceil((count + 1) / 100) * 100;
      const root = await rootCommit(repository, signal, execute);
      const firstTimestamp = root
        ? Number(
            (await git(repository, ["show", "-s", "--format=%ct", root], signal, execute)).trim(),
          )
        : Math.floor(Date.now() / 1000);
      const birthday = new Date(firstTimestamp * 1000);
      const now = new Date();
      const anniversary = new Date(
        Date.UTC(now.getUTCFullYear(), birthday.getUTCMonth(), birthday.getUTCDate()),
      );
      if (anniversary.getTime() < now.getTime())
        anniversary.setUTCFullYear(now.getUTCFullYear() + 1);
      const anniversaryDays = Math.ceil((anniversary.getTime() - now.getTime()) / 86_400_000);
      return `🏁 Milestones\nCommits: ${count}; ${next - count} until ${next}.\nNext codebase anniversary: ${anniversary.toISOString().slice(0, 10)} (${anniversaryDays} days).`;
    }
    case "trivia":
      return `🧠 Repository trivia\n${await formatContributorTrivia(repository, workspace, signal, execute)}`;
    case "personality": {
      const { commits, truncated, maxCommits } = await historyCommits(
        repository,
        workspace,
        days,
        signal,
        execute,
        { includePaths: false },
      );
      const files = await trackedFiles(repository, workspace, signal, execute);
      const authors = new Set(commits.map((commit) => commit.author)).size;
      const areas = new Set(files.map(topLevelArea)).size;
      const extensions = ranked(
        histogram(
          files.map((path) => {
            const name = path.split("/").at(-1) ?? path;
            return name.includes(".")
              ? `.${name.split(".").at(-1)!.toLowerCase()}`
              : "no extension";
          }),
        ),
      );
      const root = await rootCommit(repository, signal, execute);
      const firstTimestamp = root
        ? Number(
            (await git(repository, ["show", "-s", "--format=%ct", root], signal, execute)).trim(),
          )
        : Math.floor(Date.now() / 1000);
      const ageYears = (Date.now() / 1000 - firstTimestamp) / (365.25 * 86_400);
      const tempo = commits.length / Math.max(days / 7, 1);
      const mood = tempo > 15 ? "energetic" : tempo > 5 ? "steady" : "deliberate";
      const shape =
        areas > 10
          ? "a sprawling neighborhood"
          : areas > 4
            ? "a tidy little city"
            : "a focused workshop";
      return withTruncationNote(
        `🎭 Repository personality\nA ${mood} ${shape}, ${ageYears.toFixed(1)} years old: ${files.length} tracked files across ${areas} areas, led by ${
          extensions
            .slice(0, 3)
            .map(([extension, count]) => `${extension} (${count})`)
            .join(", ") || "an eclectic language mix"
        }, with ${authors} recent contributor${authors === 1 ? "" : "s"}. It prefers focused commits, explicit boundaries, and tests before adventures.`,
        truncated,
        maxCommits,
      );
    }
  }
}
