import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolveHealthcheckPing, sendHealthcheckPing } from "../scripts/healthcheck-ping.ts";
import { NOOP_EXIT_CODE, runWatchdog } from "../scripts/watchdog.ts";

describe("LaunchAgent watchdog", () => {
  test("exits 78 without alerting when LaunchAgent is running", async () => {
    const launchctlCalls: string[][] = [];
    const tellCalls: { args: string[]; message: string }[] = [];
    let stderr = "";

    const result = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plist: "/Users/example/Library/LaunchAgents/com.workagent.agent.plist",
      plistExists: () => true,
      env: {},
      runLaunchctl: (args) => {
        launchctlCalls.push(args);
        return { code: 0, stdout: "state = running\npid = 4242\n", stderr: "" };
      },
      whichTell: () => "/opt/homebrew/bin/tell",
      runTell: (_path, args, message) => {
        tellCalls.push({ args, message });
        return { code: 0 };
      },
      writeStderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(result).toEqual({ exitCode: NOOP_EXIT_CODE, status: "healthy", alerted: false });
    expect(launchctlCalls).toEqual([["print", "gui/501/com.workagent.agent"]]);
    expect(tellCalls).toEqual([]);
    expect(stderr).toBe("");
  });

  test("exits 78 when WORK_AGENT_HEALTH_PORT is set and /readyz returns ready", async () => {
    const fetchedUrls: string[] = [];

    const result = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plistExists: () => true,
      env: { WORK_AGENT_HEALTH_PORT: "3210" },
      runLaunchctl: () => ({ code: 0, stdout: "state = running\npid = 4242\n", stderr: "" }),
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        return Response.json({ status: "ready" }, { status: 200 });
      },
      whichTell: () => "/opt/homebrew/bin/tell",
      runTell: () => ({ code: 0 }),
      writeStderr: () => {},
    });

    expect(result).toEqual({ exitCode: NOOP_EXIT_CODE, status: "healthy", alerted: false });
    expect(fetchedUrls).toEqual(["http://127.0.0.1:3210/readyz"]);
  });

  test("exits 78 without checking launchctl when plist is absent or host is non-macOS", async () => {
    let launchctlCalled = false;

    const uninstalled = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plistExists: () => false,
      runLaunchctl: () => {
        launchctlCalled = true;
        return { code: 113, stdout: "", stderr: "not found" };
      },
    });
    expect(uninstalled).toEqual({
      exitCode: NOOP_EXIT_CODE,
      status: "noop",
      reason: "not-installed",
      alerted: false,
    });

    const linux = await runWatchdog({
      platform: "linux",
      uid: 1000,
      plistExists: () => true,
      runLaunchctl: () => {
        launchctlCalled = true;
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    expect(linux).toEqual({
      exitCode: NOOP_EXIT_CODE,
      status: "noop",
      reason: "non-darwin",
      alerted: false,
    });
    expect(launchctlCalled).toBe(false);
  });

  test("sends high-priority Tell alert over stdin and exits 1 when service is down", async () => {
    const tellCalls: { path: string; args: string[]; message: string }[] = [];
    let stderr = "";

    const result = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plistExists: () => true,
      logDirectory: "/Users/example/Library/Logs/work-agent",
      env: {},
      runLaunchctl: () => ({ code: 113, stdout: "", stderr: "Could not find service" }),
      whichTell: () => "/opt/homebrew/bin/tell",
      runTell: (path, args, message) => {
        tellCalls.push({ path, args, message });
        return { code: 0 };
      },
      writeStderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("down");
    expect(result.alerted).toBe(true);
    expect(tellCalls).toEqual([
      {
        path: "/opt/homebrew/bin/tell",
        args: ["notify", "--level", "high", "--title", "Work Agent down", "-"],
        message:
          "LaunchAgent com.workagent.agent is not running. Inspect /Users/example/Library/Logs/work-agent/launchd.err.log or run `task service:status`.",
      },
    ]);
    expect(stderr).toContain("LaunchAgent com.workagent.agent is not running.");
  });

  test("alerts and exits 1 when launchctl is running but /readyz is unhealthy", async () => {
    const tellCalls: { args: string[]; message: string }[] = [];
    let stderr = "";

    const degraded = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plistExists: () => true,
      logDirectory: "/Users/example/Library/Logs/work-agent",
      env: { WORK_AGENT_HEALTH_PORT: "3210" },
      runLaunchctl: () => ({ code: 0, stdout: "state = running\npid = 4242\n", stderr: "" }),
      fetchImpl: async () => Response.json({ status: "degraded" }, { status: 503 }),
      whichTell: () => "/opt/homebrew/bin/tell",
      runTell: (_path, args, message) => {
        tellCalls.push({ args, message });
        return { code: 0 };
      },
      writeStderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(degraded.exitCode).toBe(1);
    expect(degraded.status).toBe("down");
    expect(degraded.alerted).toBe(true);
    expect(tellCalls[0]?.message).toContain("HTTP 503 (status=degraded)");
    expect(stderr).toContain("HTTP 503 (status=degraded)");
  });

  test("falls back gracefully to stderr and exits 1 when tell is missing", async () => {
    let stderr = "";

    const result = await runWatchdog({
      platform: "darwin",
      uid: 501,
      plistExists: () => true,
      logDirectory: "/Users/example/Library/Logs/work-agent",
      env: {},
      runLaunchctl: () => ({ code: 0, stdout: "state = not running\n", stderr: "" }),
      whichTell: () => null,
      writeStderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("down");
    expect(result.alerted).toBe(false);
    expect(stderr).toContain("tell not found on PATH");
    expect(stderr).toContain("LaunchAgent com.workagent.agent is not running.");
  });
});

describe("Noon healthcheck ping hook", () => {
  test("resolves healthy pings for succeeded/noop and /fail pings for failed/timed_out", () => {
    const base = {
      HEALTHCHECK_BASE_URL: "https://hc.example.test/ping/",
      WATCHDOG_HEALTHCHECK_UUID: "11111111-2222-3333-4444-555555555555",
    };

    expect(resolveHealthcheckPing({ ...base, NOON_JOB: "watchdog", NOON_STATUS: "noop" })).toEqual({
      job: "watchdog",
      status: "noop",
      url: "https://hc.example.test/ping/11111111-2222-3333-4444-555555555555",
      failed: false,
    });

    expect(
      resolveHealthcheckPing({ ...base, NOON_JOB: "watchdog", NOON_STATUS: "failed" }),
    ).toEqual({
      job: "watchdog",
      status: "failed",
      url: "https://hc.example.test/ping/11111111-2222-3333-4444-555555555555/fail",
      failed: true,
    });

    expect(
      resolveHealthcheckPing({
        NOON_JOB: "watchdog",
        NOON_STATUS: "timed_out",
        WATCHDOG_HEALTHCHECK_URL: "https://hc.example.test/custom/",
      }),
    ).toEqual({
      job: "watchdog",
      status: "timed_out",
      url: "https://hc.example.test/custom/fail",
      failed: true,
    });
  });

  test("skips silently when unconfigured and omits URL/UUID from HTTP error messages", async () => {
    const skipped = await sendHealthcheckPing({ NOON_JOB: "watchdog", NOON_STATUS: "noop" });
    expect(skipped).toBe(false);

    const secretUuid = "99999999-8888-7777-6666-555555555555";
    const promise = sendHealthcheckPing(
      {
        NOON_JOB: "watchdog",
        NOON_STATUS: "noop",
        HEALTHCHECK_BASE_URL: "https://private-hc.example.test/ping",
        WATCHDOG_HEALTHCHECK_UUID: secretUuid,
      },
      async () => new Response("err", { status: 500 }),
    );
    await expect(promise).rejects.toThrow('Healthcheck ping for "watchdog" returned HTTP 500');
    await expect(promise).rejects.not.toThrow(secretUuid);
  });

  test("noon.yaml preserves hum up/down jobs and wires the 5-minute watchdog with hooks", async () => {
    const noon = Bun.YAML.parse(await readFile("noon.yaml", "utf8")) as Record<string, any>;
    expect(noon.jobs?.up?.schedule).toBe("*/15 7-16 * * 1-4");
    expect(noon.jobs?.down?.schedule).toBe("0 17 * * 1-4");
    expect(noon.jobs?.watchdog).toMatchObject({
      schedule: "*/5 * * * *",
      noop_exit_code: 78,
      run: ["mise", "exec", "bun", "--", "bun", "scripts/watchdog.ts"],
      on_success: ["mise", "exec", "--", "task", "healthcheck:ping"],
      on_noop: ["mise", "exec", "--", "task", "healthcheck:ping"],
      on_failure: ["mise", "exec", "--", "task", "healthcheck:ping"],
    });
  });
});
