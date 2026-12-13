import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sensitiveSeatbeltRegexes } from "./sensitive-paths.ts";

export interface SeatbeltOptions {
  /** Directory the agent may read, and write when `allowWorkspaceWrite` is set. */
  workspace: string;
  /** Backend-owned state directory the agent process may read and write. */
  home: string;
  /** Agent executable; its validated install root or binary stays readable. */
  executable: string;
  allowWorkspaceWrite?: boolean;
  /** Additional absolute paths the CLI needs for its own runtime state. */
  extraWritePaths?: readonly string[];
  /** Additional specific files the CLI needs read-only access to (e.g. settings.json). */
  extraReadFiles?: readonly string[];
  /** Additional Unix socket directories the CLI may connect to or bind inside. */
  extraUnixSocketPaths?: readonly string[];
  /** Optional ephemeral localhost TCP port (e.g. turn-scoped MCP capability bridge). */
  allowedLoopbackPort?: number;
  /** Override for the host user's home directory (defaults to `os.homedir()`). */
  userHome?: string;
}

export interface GitSeatbeltOptions {
  /** Target Git repository root the git process may read. */
  repository: string;
  /** Override for the host user's home directory (defaults to `os.homedir()`). */
  userHome?: string;
}

interface ReadAllowance {
  kind: "subpath" | "literal";
  path: string;
}

const ALLOWED_MACH_SERVICES = [
  "com.apple.system.logger",
  "com.apple.system.notification_center",
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.SystemConfiguration.configd",
  "com.apple.SystemConfiguration.DNSConfiguration",
  "com.apple.trustd.agent",
  "com.apple.SecurityServer",
  "com.apple.cfprefsd.daemon",
  "com.apple.cfprefsd.agent",
  "com.apple.CoreServices.coreservicesd",
  "com.apple.FSEvents",
  "com.apple.bsd.dirhelper",
] as const;

function literal(value: string): string {
  return JSON.stringify(value);
}

function isSameOrAncestor(candidate: string, target: string): boolean {
  const rel = relative(candidate, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

/**
 * Service-owned directory outside the sandbox-writable backend home, used for
 * policy files (`sandbox.sb`, `settings.json`) and `conversations.json`.
 */
export function backendServiceDir(home: string): string {
  const resolved = resolve(home);
  const parent = dirname(resolved);
  const name = basename(resolved);
  if (parent === resolved || !name) {
    throw new Error("Backend home must not be a filesystem root");
  }
  return join(parent, `${name}.service`);
}

/**
 * Resolves and validates a backend's service-owned directory so it cannot live
 * inside the sandbox-writable backend home or workspace.
 */
export function resolveBackendServiceDir(
  home: string,
  workspace: string,
  configured?: string,
): string {
  const serviceDir = resolve(configured ?? backendServiceDir(home));
  const resolvedHome = resolve(home);
  const resolvedWorkspace = resolve(workspace);
  if (
    isSameOrAncestor(resolvedHome, serviceDir) ||
    isSameOrAncestor(serviceDir, resolvedHome) ||
    isSameOrAncestor(resolvedWorkspace, serviceDir) ||
    isSameOrAncestor(serviceDir, resolvedWorkspace)
  ) {
    throw new Error("Backend service directory must live outside the backend home and workspace");
  }
  return serviceDir;
}

/**
 * Atomically writes a service-owned policy file with `0600` permissions and
 * verifies the final regular file matches the expected content.
 */
export function writeVerifiedPolicyFile(path: string, content: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  const metadata = lstatSync(path);
  if (!metadata.isFile() || readFileSync(path, "utf8") !== content) {
    throw new Error(`Policy file verification failed for ${path}`);
  }
}

function resolveExecutableReadAllowance(
  executable: string,
  workspace: string,
  userHome: string,
): ReadAllowance {
  const resolved = realpathSync(executable);
  if (!statSync(resolved).isFile()) {
    throw new Error(`Seatbelt executable must be a regular file: ${executable}`);
  }
  const parent = dirname(resolved);
  const candidate = basename(parent) === "bin" ? dirname(parent) : parent;
  const protectedAncestors = [
    "/",
    "/usr",
    userHome,
    dirname(userHome),
    dirname(workspace),
    "/private/tmp",
    "/private/var",
    "/private/var/folders",
    "/Volumes",
  ];
  if (protectedAncestors.some((root) => isSameOrAncestor(candidate, root))) {
    return { kind: "literal", path: resolved };
  }
  return { kind: "subpath", path: candidate };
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

/**
 * Seatbelt boundary shared by the external CLI backends.
 *
 * Path metadata stays readable because the CLIs canonicalize their own
 * executable, home, and workspace before starting; only file *contents*
 * outside the workspace, backend home, and validated executable allowance
 * are denied.
 */
export function seatbeltProfile(options: SeatbeltOptions): string {
  const workspace = realpathSync(options.workspace);
  const home = realpathSync(options.home);
  const userHome = canonicalExistingOrParent(options.userHome ?? homedir());
  const executableAllowance = resolveExecutableReadAllowance(
    options.executable,
    workspace,
    userHome,
  );
  const extraWritePaths = (options.extraWritePaths ?? []).map(canonicalExistingOrParent);
  const extraReadFiles = (options.extraReadFiles ?? []).map(canonicalExistingOrParent);
  const extraUnixSocketPaths = (options.extraUnixSocketPaths ?? []).map(canonicalExistingOrParent);
  const allowedLoopbackPort = options.allowedLoopbackPort;
  if (
    allowedLoopbackPort !== undefined &&
    (!Number.isSafeInteger(allowedLoopbackPort) ||
      allowedLoopbackPort < 1 ||
      allowedLoopbackPort > 65_535)
  ) {
    throw new Error(`Invalid Seatbelt loopback port: ${String(allowedLoopbackPort)}`);
  }
  const writable = [home, ...extraWritePaths];
  if (options.allowWorkspaceWrite) writable.push(workspace);

  const readableSubpaths = [
    workspace,
    home,
    ...extraWritePaths,
    ...(executableAllowance.kind === "subpath" ? [executableAllowance.path] : []),
  ];
  const readableLiterals = [
    ...(executableAllowance.kind === "literal" ? [executableAllowance.path] : []),
    ...extraReadFiles,
  ];
  const confidentialRoots = [
    dirname(workspace),
    dirname(userHome),
    "/private/tmp",
    "/private/var/folders",
    "/Volumes",
  ];
  const sensitivePatterns = sensitiveSeatbeltRegexes(workspace);
  const readExemptions = [
    ...[...new Set(readableSubpaths)].map((path) => ` (require-not (subpath ${literal(path)}))`),
    ...[...new Set(readableLiterals)].map((path) => ` (require-not (literal ${literal(path)}))`),
  ].join("");

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow system-socket)",
    "(allow network-outbound (remote tcp))",
    "(allow network-outbound (remote udp))",
    '(deny network-outbound (remote tcp "localhost:*"))',
    ...(allowedLoopbackPort !== undefined
      ? [`(allow network-outbound (remote tcp "localhost:${allowedLoopbackPort}"))`]
      : []),
    '(deny network-outbound (remote udp "localhost:*"))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    ...[...new Set(extraUnixSocketPaths)].flatMap((path) => [
      `(allow network-outbound (subpath ${literal(path)}))`,
      `(allow network-bind (subpath ${literal(path)}))`,
      `(allow network-inbound (subpath ${literal(path)}))`,
    ]),
    "(allow sysctl-read)",
    `(allow mach-lookup ${ALLOWED_MACH_SERVICES.map((name) => `(global-name ${literal(name)})`).join(" ")})`,
    "(allow file-read-metadata)",
    "(allow file-read*)",
    ...[...new Set(writable)].map((path) => `(allow file-write* (subpath ${literal(path)}))`),
    ...[...new Set(confidentialRoots)].map(
      (root) => `(deny file-read-data (require-all (subpath ${literal(root)})${readExemptions}))`,
    ),
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    ...sensitivePatterns.map((pattern) => `(deny file-read* file-write* (regex #"${pattern}"))`),
    "",
  ].join("\n");
}
