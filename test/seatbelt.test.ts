import { describe, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GIT } from "../src/brokered-runner.ts";
import { gitSeatbeltProfile } from "../src/seatbelt.ts";

const execFileAsync = promisify(execFile);

const darwinOnly = test.skipIf(process.platform !== "darwin");

describe("git Seatbelt boundary", () => {
  darwinOnly(
    "confines brokered git to read-only repository access with no network or credential access",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "work-agent-git-seatbelt-"));
      const realRoot = realpathSync(root);
      const repo = join(realRoot, "repo");
      const fakeHome = join(realRoot, "home");
      const sibling = join(realRoot, "sibling.txt");
      const socketRoot = mkdtempSync(join("/tmp", "sdb-git-sock-"));
      const realSocketRoot = realpathSync(socketRoot);
      const controlSocket = join(realSocketRoot, "control.sock");

      mkdirSync(repo, { recursive: true });
      mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
      mkdirSync(join(fakeHome, ".config", "work-agent"), { recursive: true });
      writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), "pi-secret-token");
      writeFileSync(join(fakeHome, ".config", "work-agent", "service.env"), "SLACK_BOT_TOKEN=xoxb");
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
              `cat ${fakeHome}/.config/work-agent/service.env 2>/dev/null || echo service-env-blocked`,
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
});
