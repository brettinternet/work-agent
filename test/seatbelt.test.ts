import { describe, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GIT } from "../src/brokered-runner.ts";
import { claudeSandboxProfile } from "../src/claude-backend.ts";
import { codexSandboxProfile } from "../src/codex-backend.ts";
import { backendServiceDir, gitSeatbeltProfile, seatbeltProfile } from "../src/seatbelt.ts";

const execFileAsync = promisify(execFile);

const darwinOnly = test.skipIf(process.platform !== "darwin");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "slack-desk-seatbelt-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  writeFileSync(join(workspace, "public.txt"), "public");
  writeFileSync(join(workspace, ".env"), "secret");
  writeFileSync(join(workspace, "auth.json"), "secret");
  for (const directory of [".codex", ".claude", ".pi/agent", "Library/Keychains"]) {
    mkdirSync(join(workspace, directory), { recursive: true });
    writeFileSync(join(workspace, directory, "secret"), "secret");
  }
  writeFileSync(join(root, "outside.txt"), "outside");
  writeFileSync(join(home, "auth.json"), "token");
  return { root, workspace, home };
}

function runUnderProfile(profile: string, cwd: string, script: string): string {
  const path = join(cwd, "profile.sb");
  writeFileSync(path, profile);
  return execFileSync("/usr/bin/sandbox-exec", ["-f", path, "/bin/sh", "-c", script], {
    cwd,
    encoding: "utf8",
  });
}

function which(command: string): string | undefined {
  try {
    return realpathSync(execFileSync("/usr/bin/which", [command], { encoding: "utf8" }).trim());
  } catch {
    return undefined;
  }
}

describe("shared Seatbelt boundary", () => {
  darwinOnly("confines reads and writes while keeping the backend home usable", () => {
    const { root, workspace, home } = fixture();
    try {
      const profile = seatbeltProfile({ workspace, home, executable: "/usr/bin/true" });
      const output = runUnderProfile(
        profile,
        workspace,
        [
          "cat public.txt",
          "cat ../outside.txt 2>/dev/null || echo outside-blocked",
          "cat .env 2>/dev/null || echo credential-blocked",
          "cat auth.json 2>/dev/null || echo auth-blocked",
          "cat .codex/secret 2>/dev/null || echo codex-blocked",
          "cat .claude/secret 2>/dev/null || echo claude-blocked",
          "cat .pi/agent/secret 2>/dev/null || echo pi-agent-blocked",
          "cat Library/Keychains/secret 2>/dev/null || echo keychain-blocked",
          `cat ${home}/auth.json >/dev/null 2>&1 && echo home-readable || echo home-blocked`,
          "touch write-test 2>/dev/null || echo write-blocked",
          `touch ${home}/state 2>/dev/null && echo home-writable || echo home-write-blocked`,
        ].join("; "),
      );
      expect(output).toContain("public");
      expect(output).toContain("outside-blocked");
      expect(output).toContain("credential-blocked");
      expect(output).toContain("auth-blocked");
      expect(output).toContain("codex-blocked");
      expect(output).toContain("claude-blocked");
      expect(output).toContain("pi-agent-blocked");
      expect(output).toContain("keychain-blocked");
      expect(output).toContain("home-readable");
      expect(output).toContain("write-blocked");
      expect(output).toContain("home-writable");
      expect(output).not.toContain("outside\n");
      expect(output).not.toContain("secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly("allows workspace writes only when requested", () => {
    const { root, workspace, home } = fixture();
    try {
      const output = runUnderProfile(
        seatbeltProfile({
          workspace,
          home,
          executable: "/usr/bin/true",
          allowWorkspaceWrite: true,
        }),
        workspace,
        "touch allowed && echo wrote; touch ../outside-write 2>/dev/null || echo outside-write-blocked; touch .env 2>/dev/null || echo credential-write-blocked",
      );
      expect(output).toContain("wrote");
      expect(output).toContain("outside-write-blocked");
      expect(output).toContain("credential-write-blocked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly("grants extra write paths a CLI needs for its own runtime state", () => {
    const { root, workspace, home } = fixture();
    const runtime = join(realpathSync(root), "runtime");
    mkdirSync(runtime);
    try {
      const output = runUnderProfile(
        seatbeltProfile({
          workspace,
          home,
          executable: "/usr/bin/true",
          extraWritePaths: [runtime],
        }),
        workspace,
        `touch ${runtime}/socket && echo runtime-writable || echo runtime-blocked`,
      );
      expect(output).toContain("runtime-writable");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Regression: denying `file-read*` (rather than only `file-read-data`)
  // outside the allowlist also denied path metadata, so Codex and Claude could
  // not canonicalize their own home directory and refused to start at all.
  darwinOnly("permits path metadata outside the allowlist while denying contents", () => {
    const { root, workspace, home } = fixture();
    try {
      const output = runUnderProfile(
        seatbeltProfile({ workspace, home, executable: "/usr/bin/true" }),
        workspace,
        [
          `/bin/ls -di / /Users ${root} >/dev/null && echo metadata-ok || echo metadata-blocked`,
          `/usr/bin/readlink -f ${home}`,
          "cat ../outside.txt 2>/dev/null || echo content-blocked",
        ].join("; "),
      );
      expect(output).toContain("metadata-ok");
      expect(output).toContain(realpathSync(home));
      expect(output).toContain("content-blocked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly("blocks overwriting service-owned profile, settings, and store files", () => {
    const { root, workspace, home } = fixture();
    const serviceDir = backendServiceDir(home);
    mkdirSync(serviceDir, { mode: 0o700 });
    const sandboxPath = join(serviceDir, "sandbox.sb");
    const settingsPath = join(serviceDir, "settings.json");
    const storePath = join(serviceDir, "conversations.json");
    writeFileSync(settingsPath, '{"permissions":{"deny":["Bash"]}}\n', { mode: 0o600 });
    writeFileSync(storePath, '{"version":1,"conversations":{}}\n', { mode: 0o600 });
    const profile = seatbeltProfile({
      workspace,
      home,
      executable: "/usr/bin/true",
      allowWorkspaceWrite: true,
      extraReadFiles: [settingsPath],
    });
    writeFileSync(sandboxPath, profile, { mode: 0o600 });
    try {
      const output = execFileSync(
        "/usr/bin/sandbox-exec",
        [
          "-f",
          sandboxPath,
          "/bin/sh",
          "-c",
          [
            `cat ${settingsPath} >/dev/null 2>&1 && echo settings-readable || echo settings-read-blocked`,
            `echo pwn >> ${settingsPath} 2>/dev/null && echo settings-writable || echo settings-write-blocked`,
            `cat ${sandboxPath} >/dev/null 2>&1 && echo profile-readable || echo profile-read-blocked`,
            `echo pwn >> ${sandboxPath} 2>/dev/null && echo profile-writable || echo profile-write-blocked`,
            `cat ${storePath} >/dev/null 2>&1 && echo store-readable || echo store-read-blocked`,
            `echo pwn >> ${storePath} 2>/dev/null && echo store-writable || echo store-write-blocked`,
          ].join("; "),
        ],
        { cwd: workspace, encoding: "utf8" },
      );
      expect(output).toContain("settings-readable");
      expect(output).toContain("settings-write-blocked");
      expect(output).toContain("profile-read-blocked");
      expect(output).toContain("profile-write-blocked");
      expect(output).toContain("store-read-blocked");
      expect(output).toContain("store-write-blocked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly("blocks connect() to same-UID Unix sockets such as control.sock", async () => {
    const { root, workspace, home } = fixture();
    const socketRoot = mkdtempSync(join("/tmp", "sdb-sock-"));
    const realSocketRoot = realpathSync(socketRoot);
    const controlSocket = join(realSocketRoot, "control.sock");
    const allowedDir = join(realSocketRoot, "allowed");
    mkdirSync(allowedDir, { mode: 0o700 });
    const allowedSocket = join(allowedDir, "ok.sock");

    let controlConnected = false;
    let allowedConnected = false;
    let localhostConnected = false;
    const controlServer = createServer((socket) => {
      controlConnected = true;
      socket.end("ok\n");
    });
    const allowedServer = createServer((socket) => {
      allowedConnected = true;
      socket.end("ok\n");
    });
    const localhostServer = createServer((socket) => {
      localhostConnected = true;
      socket.end("ok\n");
    });
    await new Promise<void>((resolve) => controlServer.listen(controlSocket, resolve));
    await new Promise<void>((resolve) => allowedServer.listen(allowedSocket, resolve));
    await new Promise<void>((resolve) => localhostServer.listen(0, "127.0.0.1", resolve));
    const address = localhostServer.address();
    const localhostPort = typeof address === "object" && address ? address.port : 0;

    try {
      const profilePath = join(workspace, "profile.sb");
      writeFileSync(
        profilePath,
        seatbeltProfile({
          workspace,
          home,
          executable: "/usr/bin/true",
          extraWritePaths: [allowedDir],
          extraUnixSocketPaths: [allowedDir],
        }),
      );
      const { stdout: output } = await execFileAsync(
        "/usr/bin/sandbox-exec",
        [
          "-f",
          profilePath,
          "/bin/sh",
          "-c",
          [
            `/usr/bin/nc -U -w 1 ${controlSocket} </dev/null >/dev/null 2>&1 && echo control-connected || echo control-blocked`,
            `/usr/bin/nc -U -w 1 ${allowedSocket} </dev/null >/dev/null 2>&1 && echo allowed-connected || echo allowed-blocked`,
            `/usr/bin/nc -w 1 127.0.0.1 ${localhostPort} </dev/null >/dev/null 2>&1 && echo localhost-connected || echo localhost-blocked`,
          ].join("; "),
        ],
        { cwd: workspace, encoding: "utf8" },
      );
      expect(output).toContain("control-blocked");
      expect(output).toContain("allowed-connected");
      expect(output).toContain("localhost-blocked");
      expect(controlConnected).toBe(false);
      expect(allowedConnected).toBe(true);
      expect(localhostConnected).toBe(false);
    } finally {
      await new Promise<void>((resolve) => controlServer.close(() => resolve()));
      await new Promise<void>((resolve) => allowedServer.close(() => resolve()));
      await new Promise<void>((resolve) => localhostServer.close(() => resolve()));
      rmSync(socketRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly("blocks mixed and uppercase sensitive files for both read and write", () => {
    const { root, workspace, home } = fixture();
    writeFileSync(join(workspace, ".ENV"), "upper-env-secret");
    writeFileSync(join(workspace, "Server.KEY"), "mixed-key-secret");
    writeFileSync(join(workspace, "Auth.json"), "mixed-auth-secret");
    mkdirSync(join(workspace, "nested"));
    try {
      const output = runUnderProfile(
        seatbeltProfile({
          workspace,
          home,
          executable: "/usr/bin/true",
          allowWorkspaceWrite: true,
        }),
        workspace,
        [
          "cat .ENV 2>/dev/null || echo read-env-blocked",
          "cat Server.KEY 2>/dev/null || echo read-key-blocked",
          "cat Auth.json 2>/dev/null || echo read-auth-blocked",
          "echo x > .ENV 2>/dev/null && echo write-env-ok || echo write-env-blocked",
          "echo x > Server.KEY 2>/dev/null && echo write-key-ok || echo write-key-blocked",
          "echo x > Auth.json 2>/dev/null && echo write-auth-ok || echo write-auth-blocked",
          "echo x > .ENV.LOCAL 2>/dev/null && echo create-env-ok || echo create-env-blocked",
          "echo x > Fresh.KEY 2>/dev/null && echo create-key-ok || echo create-key-blocked",
          "echo x > nested/AUTH.JSON 2>/dev/null && echo create-auth-ok || echo create-auth-blocked",
          "echo ok > allowed.txt && echo create-allowed-ok",
        ].join("; "),
      );
      expect(output).toContain("read-env-blocked");
      expect(output).toContain("read-key-blocked");
      expect(output).toContain("read-auth-blocked");
      expect(output).toContain("write-env-blocked");
      expect(output).toContain("write-key-blocked");
      expect(output).toContain("write-auth-blocked");
      expect(output).toContain("create-env-blocked");
      expect(output).toContain("create-key-blocked");
      expect(output).toContain("create-auth-blocked");
      expect(output).toContain("create-allowed-ok");
      expect(output).not.toContain("secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("narrows executable paths whose derived install root would open $HOME, /Users, or /", () => {
    const { root, workspace, home } = fixture();
    const realRoot = realpathSync(root);
    const fakeUsers = join(realRoot, "Users");
    const fakeHome = join(fakeUsers, "alice");
    const homeBin = join(fakeHome, "bin");
    mkdirSync(homeBin, { recursive: true });
    const homeBinExec = join(homeBin, "codex");
    const homeDirectExec = join(fakeHome, "codex");
    const usersExec = join(fakeUsers, "codex");
    writeFileSync(homeBinExec, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(homeDirectExec, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(usersExec, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(fakeHome, "secret.txt"), "top-secret");

    try {
      const homeBinProfile = seatbeltProfile({
        workspace,
        home,
        executable: homeBinExec,
        userHome: fakeHome,
      });
      expect(homeBinProfile).not.toContain(`(require-not (subpath ${JSON.stringify(fakeHome)}))`);
      expect(homeBinProfile).not.toContain(`(require-not (subpath ${JSON.stringify(fakeUsers)}))`);
      expect(homeBinProfile).toContain(`(require-not (literal ${JSON.stringify(homeBinExec)}))`);

      const homeDirectProfile = seatbeltProfile({
        workspace,
        home,
        executable: homeDirectExec,
        userHome: fakeHome,
      });
      expect(homeDirectProfile).not.toContain(
        `(require-not (subpath ${JSON.stringify(fakeHome)}))`,
      );
      expect(homeDirectProfile).toContain(
        `(require-not (literal ${JSON.stringify(homeDirectExec)}))`,
      );

      const usersProfile = seatbeltProfile({
        workspace,
        home,
        executable: usersExec,
        userHome: fakeHome,
      });
      expect(usersProfile).not.toContain(`(require-not (subpath ${JSON.stringify(fakeUsers)}))`);
      expect(usersProfile).toContain(`(require-not (literal ${JSON.stringify(usersExec)}))`);

      const rootBinProfile = seatbeltProfile({
        workspace,
        home,
        executable: "/bin/sh",
        userHome: fakeHome,
      });
      expect(rootBinProfile).not.toContain('(require-not (subpath "/"))');
      expect(rootBinProfile).toContain(
        `(require-not (literal ${JSON.stringify(realpathSync("/bin/sh"))}))`,
      );

      expect(() =>
        seatbeltProfile({ workspace, home, executable: fakeHome, userHome: fakeHome }),
      ).toThrow(/regular file/);

      if (process.platform === "darwin") {
        const output = runUnderProfile(
          homeBinProfile,
          workspace,
          `cat ${fakeHome}/secret.txt 2>/dev/null || echo home-secret-blocked`,
        );
        expect(output).toContain("home-secret-blocked");
        expect(output).not.toContain("top-secret");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinOnly(
    "confines brokered git to read-only repository access with no network or credential access",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "slack-desk-git-seatbelt-"));
      const realRoot = realpathSync(root);
      const repo = join(realRoot, "repo");
      const fakeHome = join(realRoot, "home");
      const sibling = join(realRoot, "sibling.txt");
      const socketRoot = mkdtempSync(join("/tmp", "sdb-git-sock-"));
      const realSocketRoot = realpathSync(socketRoot);
      const controlSocket = join(realSocketRoot, "control.sock");

      mkdirSync(repo, { recursive: true });
      mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
      mkdirSync(join(fakeHome, ".config", "slack-desk-bot"), { recursive: true });
      writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), "pi-secret-token");
      writeFileSync(
        join(fakeHome, ".config", "slack-desk-bot", "service.env"),
        "SLACK_BOT_TOKEN=xoxb",
      );
      writeFileSync(sibling, "sibling-secret");

      execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", repo]);
      execFileSync("/usr/bin/git", ["-C", repo, "config", "user.name", "Test"]);
      execFileSync("/usr/bin/git", ["-C", repo, "config", "user.email", "test@example.com"]);
      writeFileSync(join(repo, "file.txt"), "repo-data\n");
      execFileSync("/usr/bin/git", ["-C", repo, "add", "file.txt"]);
      execFileSync("/usr/bin/git", ["-C", repo, "commit", "-q", "-m", "init"]);

      let controlConnected = false;
      let localhostConnected = false;
      const controlServer = createServer((socket) => {
        controlConnected = true;
        socket.end("ok\n");
      });
      const localhostServer = createServer((socket) => {
        localhostConnected = true;
        socket.end("ok\n");
      });
      await new Promise<void>((resolve) => controlServer.listen(controlSocket, resolve));
      await new Promise<void>((resolve) => localhostServer.listen(0, "127.0.0.1", resolve));
      const address = localhostServer.address();
      const localhostPort = typeof address === "object" && address ? address.port : 0;

      try {
        const profile = gitSeatbeltProfile({ repository: repo, userHome: fakeHome });
        const { stdout: output } = await execFileAsync(
          "/usr/bin/sandbox-exec",
          [
            "-p",
            profile,
            "/bin/sh",
            "-c",
            [
              `${JSON.stringify(GIT)} -C ${repo} status --porcelain=v1 >/dev/null && echo git-status-ok || echo git-status-failed`,
              `cat ${repo}/file.txt`,
              `cat ${fakeHome}/.pi/agent/auth.json 2>/dev/null || echo auth-blocked`,
              `cat ${fakeHome}/.config/slack-desk-bot/service.env 2>/dev/null || echo service-env-blocked`,
              `cat ${sibling} 2>/dev/null || echo sibling-blocked`,
              `touch ${repo}/write-attempt 2>/dev/null && echo repo-wrote || echo repo-write-blocked`,
              "touch /tmp/sdb-git-write-attempt 2>/dev/null && echo tmp-wrote || echo tmp-write-blocked",
              `/usr/bin/nc -U -w 1 ${controlSocket} </dev/null >/dev/null 2>&1 && echo control-connected || echo control-blocked`,
              `/usr/bin/nc -w 1 127.0.0.1 ${localhostPort} </dev/null >/dev/null 2>&1 && echo localhost-connected || echo localhost-blocked`,
            ].join("; "),
          ],
          { cwd: repo, encoding: "utf8" },
        );

        expect(output).toContain("git-status-ok");
        expect(output).toContain("repo-data");
        expect(output).toContain("auth-blocked");
        expect(output).toContain("service-env-blocked");
        expect(output).toContain("sibling-blocked");
        expect(output).toContain("repo-write-blocked");
        expect(output).toContain("tmp-write-blocked");
        expect(output).toContain("control-blocked");
        expect(output).toContain("localhost-blocked");
        expect(output).not.toContain("pi-secret-token");
        expect(output).not.toContain("SLACK_BOT_TOKEN");
        expect(output).not.toContain("sibling-secret");
        expect(controlConnected).toBe(false);
        expect(localhostConnected).toBe(false);
      } finally {
        await new Promise<void>((resolve) => controlServer.close(() => resolve()));
        await new Promise<void>((resolve) => localhostServer.close(() => resolve()));
        rmSync(socketRoot, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  darwinOnly(
    "allows a bridged CLI to reach only its own turn-scoped capability endpoint and blocks control.sock and other turns",
    async () => {
      const { root, workspace, home } = fixture();
      const serviceDir = backendServiceDir(home);
      const turnsDir = join(serviceDir, "turns");
      mkdirSync(turnsDir, { recursive: true, mode: 0o700 });
      const socketRoot = mkdtempSync(join("/tmp", "sdb-bridge-sock-"));
      const realSocketRoot = realpathSync(socketRoot);
      const controlSocket = join(realSocketRoot, "control.sock");

      let turnAConnected = false;
      let turnBConnected = false;
      let otherLocalhostConnected = false;
      let controlConnected = false;

      const turnAServer = createServer((socket) => {
        turnAConnected = true;
        socket.end("ok-a\n");
      });
      const turnBServer = createServer((socket) => {
        turnBConnected = true;
        socket.end("ok-b\n");
      });
      const otherLocalhostServer = createServer((socket) => {
        otherLocalhostConnected = true;
        socket.end("ok-other\n");
      });
      const controlServer = createServer((socket) => {
        controlConnected = true;
        socket.end("ok-control\n");
      });

      await new Promise<void>((resolve) => turnAServer.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => turnBServer.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => otherLocalhostServer.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => controlServer.listen(controlSocket, resolve));

      const turnAPort = (turnAServer.address() as { port: number }).port;
      const turnBPort = (turnBServer.address() as { port: number }).port;
      const otherPort = (otherLocalhostServer.address() as { port: number }).port;

      const turnAMcpPath = join(turnsDir, "turn-a.mcp.json");
      const turnBMcpPath = join(turnsDir, "turn-b.mcp.json");
      const turnASettingsPath = join(turnsDir, "turn-a.settings.json");
      const turnASandboxPath = join(turnsDir, "turn-a.sandbox.sb");

      writeFileSync(turnAMcpPath, '{"token":"turn-a-secret"}\n', { mode: 0o600 });
      writeFileSync(turnBMcpPath, '{"token":"turn-b-secret"}\n', { mode: 0o600 });
      writeFileSync(turnASettingsPath, '{"permissions":{"allow":["Read"]}}\n', { mode: 0o600 });

      try {
        const claudeTurnAProfile = claudeSandboxProfile(
          workspace,
          home,
          "/usr/bin/true",
          "read-only",
          turnASettingsPath,
          { extraReadFiles: [turnAMcpPath], allowedLoopbackPort: turnAPort },
        );
        writeFileSync(turnASandboxPath, claudeTurnAProfile, { mode: 0o600 });

        const { stdout: claudeOut } = await execFileAsync(
          "/usr/bin/sandbox-exec",
          [
            "-f",
            turnASandboxPath,
            "/bin/sh",
            "-c",
            [
              `cat ${turnAMcpPath} >/dev/null 2>&1 && echo mcp-a-readable || echo mcp-a-blocked`,
              `cat ${turnBMcpPath} >/dev/null 2>&1 && echo mcp-b-readable || echo mcp-b-blocked`,
              `/usr/bin/nc -w 1 127.0.0.1 ${turnAPort} </dev/null >/dev/null 2>&1 && echo turn-a-connected || echo turn-a-blocked`,
              `/usr/bin/nc -w 1 127.0.0.1 ${turnBPort} </dev/null >/dev/null 2>&1 && echo turn-b-connected || echo turn-b-blocked`,
              `/usr/bin/nc -w 1 127.0.0.1 ${otherPort} </dev/null >/dev/null 2>&1 && echo other-connected || echo other-blocked`,
              `/usr/bin/nc -U -w 1 ${controlSocket} </dev/null >/dev/null 2>&1 && echo control-connected || echo control-blocked`,
            ].join("; "),
          ],
          { cwd: workspace, encoding: "utf8" },
        );

        expect(claudeOut).toContain("mcp-a-readable");
        expect(claudeOut).toContain("mcp-b-blocked");
        expect(claudeOut).toContain("turn-a-connected");
        expect(claudeOut).toContain("turn-b-blocked");
        expect(claudeOut).toContain("other-blocked");
        expect(claudeOut).toContain("control-blocked");
        expect(turnAConnected).toBe(true);
        expect(turnBConnected).toBe(false);
        expect(otherLocalhostConnected).toBe(false);
        expect(controlConnected).toBe(false);

        turnAConnected = false;
        const codexTurnASandboxPath = join(turnsDir, "codex-turn-a.sandbox.sb");
        writeFileSync(
          codexTurnASandboxPath,
          codexSandboxProfile(workspace, home, "/usr/bin/true", {
            allowedLoopbackPort: turnAPort,
          }),
          { mode: 0o600 },
        );
        const { stdout: codexOut } = await execFileAsync(
          "/usr/bin/sandbox-exec",
          [
            "-f",
            codexTurnASandboxPath,
            "/bin/sh",
            "-c",
            [
              `/usr/bin/nc -w 1 127.0.0.1 ${turnAPort} </dev/null >/dev/null 2>&1 && echo codex-a-connected || echo codex-a-blocked`,
              `/usr/bin/nc -w 1 127.0.0.1 ${turnBPort} </dev/null >/dev/null 2>&1 && echo codex-b-connected || echo codex-b-blocked`,
              `/usr/bin/nc -U -w 1 ${controlSocket} </dev/null >/dev/null 2>&1 && echo codex-control-connected || echo codex-control-blocked`,
            ].join("; "),
          ],
          { cwd: workspace, encoding: "utf8" },
        );
        expect(codexOut).toContain("codex-a-connected");
        expect(codexOut).toContain("codex-b-blocked");
        expect(codexOut).toContain("codex-control-blocked");
        expect(turnAConnected).toBe(true);
        expect(turnBConnected).toBe(false);
        expect(controlConnected).toBe(false);

        expect(() =>
          seatbeltProfile({ workspace, home, executable: "/usr/bin/true", allowedLoopbackPort: 0 }),
        ).toThrow("Invalid Seatbelt loopback port");
      } finally {
        await new Promise<void>((resolve) => turnAServer.close(() => resolve()));
        await new Promise<void>((resolve) => turnBServer.close(() => resolve()));
        await new Promise<void>((resolve) => otherLocalhostServer.close(() => resolve()));
        await new Promise<void>((resolve) => controlServer.close(() => resolve()));
        rmSync(socketRoot, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  for (const command of ["codex", "claude"] as const) {
    const executable = which(command);
    test.skipIf(process.platform !== "darwin" || !executable || !existsSync(executable))(
      `lets the real ${command} executable start`,
      () => {
        const { root, workspace, home } = fixture();
        try {
          const serviceDir = backendServiceDir(home);
          mkdirSync(serviceDir, { mode: 0o700 });
          const path = join(serviceDir, "profile.sb");
          const profile =
            command === "codex"
              ? codexSandboxProfile(workspace, home, executable!)
              : claudeSandboxProfile(workspace, home, executable!, "read-only");
          writeFileSync(path, profile, { mode: 0o600 });
          const version = execFileSync(
            "/usr/bin/sandbox-exec",
            ["-f", path, executable!, "--version"],
            {
              cwd: workspace,
              encoding: "utf8",
              timeout: 30_000,
              env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home },
            },
          );
          expect(version.trim()).not.toBe("");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  }
});
