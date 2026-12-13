import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface GitSeatbeltOptions {
  /** Target Git repository root the git process may read. */
  repository: string;
  /** Override for the host user's home directory (defaults to `os.homedir()`). */
  userHome?: string;
}

function literal(value: string): string {
  return JSON.stringify(value);
}

function canonicalExistingOrParent(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

function linkedGitDirectories(repository: string): string[] {
  const dotGit = join(repository, ".git");
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(dotGit);
  } catch {
    return [];
  }
  if (!metadata.isFile() || metadata.size > 4096) return [];
  const match = /^gitdir:\s*(.+?)\r?\n?$/.exec(readFileSync(dotGit, "utf8"));
  if (!match?.[1]) return [];
  let gitDir: string;
  try {
    gitDir = realpathSync(resolve(repository, match[1].trim()));
  } catch {
    return [];
  }
  const hasHead = statSync(join(gitDir, "HEAD"), { throwIfNoEntry: false })?.isFile();
  const hasObjects = statSync(join(gitDir, "objects"), { throwIfNoEntry: false })?.isDirectory();
  const commonDirFile = join(gitDir, "commondir");
  const hasCommonDir = statSync(commonDirFile, { throwIfNoEntry: false })?.isFile();
  if (!hasHead || (!hasObjects && !hasCommonDir)) return [];

  const directories = [gitDir];
  if (hasCommonDir) {
    try {
      const rawCommon = readFileSync(commonDirFile, "utf8").trim();
      if (rawCommon) {
        const commonDir = realpathSync(resolve(gitDir, rawCommon));
        if (statSync(join(commonDir, "objects"), { throwIfNoEntry: false })?.isDirectory()) {
          directories.push(commonDir);
        }
      }
    } catch {
      // Ignore unreadable or broken commondir pointers.
    }
  }
  return directories;
}

/**
 * Minimal read-only, no-network Seatbelt profile for brokered `/usr/bin/git`
 * subprocesses. Permits reading only the target repository (and linked `.git`
 * metadata directories for worktrees/submodules) plus system/git runtime
 * binaries, while denying all writes, network/Unix sockets, `$HOME`, and
 * service credentials.
 */
export function gitSeatbeltProfile(options: GitSeatbeltOptions): string {
  const repository = realpathSync(options.repository);
  const userHome = canonicalExistingOrParent(options.userHome ?? homedir());
  const readableSubpaths = [...new Set([repository, ...linkedGitDirectories(repository)])];
  const confidentialRoots = [
    ...new Set([
      dirname(repository),
      userHome,
      dirname(userHome),
      "/private/tmp",
      "/private/var/tmp",
      "/private/var/folders",
      "/Volumes",
    ]),
  ];
  const readExemptions = readableSubpaths
    .map((path) => ` (require-not (subpath ${literal(path)}))`)
    .join("");

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.opendirectoryd.libinfo"))',
    "(allow file-read-metadata)",
    "(allow file-read*)",
    ...confidentialRoots.map(
      (root) => `(deny file-read-data (require-all (subpath ${literal(root)})${readExemptions}))`,
    ),
    '(allow file-read* file-write* (literal "/dev/null"))',
    '(allow file-read* (literal "/dev/urandom") (literal "/dev/random"))',
    "",
  ].join("\n");
}
