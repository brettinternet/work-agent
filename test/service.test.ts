import { describe, expect, test } from "bun:test";
import { gracefulRestart, type LaunchctlResult, parseLaunchctlStatus } from "../scripts/service.ts";

describe("launchd service manager", () => {
  test("parses running and stopped launchctl print output", () => {
    expect(
      parseLaunchctlStatus({
        code: 0,
        stdout: "state = running\npid = 4242\nlast exit code = 0\n",
        stderr: "",
      }),
    ).toEqual({
      loaded: true,
      running: true,
      pid: 4242,
      lastExitCode: "0",
    });

    expect(parseLaunchctlStatus({ code: 113, stdout: "", stderr: "not found" })).toEqual({
      loaded: false,
      running: false,
      pid: null,
      lastExitCode: null,
    });
  });

  test("gracefully restarts by sending SIGTERM, waiting for drain, and verifying a new PID", async () => {
    const calls: string[][] = [];
    let stage = 0;
    const runLaunchctl = (args: string[]): LaunchctlResult => {
      calls.push(args);
      if (args[0] === "print") {
        stage += 1;
        if (stage === 1) return { code: 0, stdout: "state = running\npid = 100\n", stderr: "" };
        if (stage === 2) return { code: 0, stdout: "state = not running\n", stderr: "" };
        return { code: 0, stdout: "state = running\npid = 200\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await gracefulRestart({
      serviceTarget: "gui/501/com.slackdeskbot.agent",
      domain: "gui/501",
      plist: "/tmp/test.plist",
      plistExists: true,
      runLaunchctl,
      sleep: async () => {},
      drainTimeoutMs: 1_000,
      startupTimeoutMs: 1_000,
    });

    expect(result).toEqual({ ok: true, oldPid: 100, newPid: 200, forced: false });
    expect(calls).toContainEqual(["kill", "SIGTERM", "gui/501/com.slackdeskbot.agent"]);
    expect(calls).not.toContainEqual(["kickstart", "-k", "gui/501/com.slackdeskbot.agent"]);
  });

  test("falls back to kickstart -k when drain times out", async () => {
    let clock = 0;
    let forced = false;
    const calls: string[][] = [];
    const runLaunchctl = (args: string[]): LaunchctlResult => {
      calls.push(args);
      if (args[0] === "kickstart" && args[1] === "-k") {
        forced = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "print") {
        return forced
          ? { code: 0, stdout: "state = running\npid = 300\n", stderr: "" }
          : { code: 0, stdout: "state = running\npid = 100\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await gracefulRestart({
      serviceTarget: "gui/501/com.slackdeskbot.agent",
      domain: "gui/501",
      plist: "/tmp/test.plist",
      plistExists: true,
      runLaunchctl,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      drainTimeoutMs: 500,
      startupTimeoutMs: 1_000,
      pollIntervalMs: 250,
    });

    expect(result).toEqual({ ok: true, oldPid: 100, newPid: 300, forced: true });
    expect(calls).toContainEqual(["kickstart", "-k", "gui/501/com.slackdeskbot.agent"]);
  });
});
