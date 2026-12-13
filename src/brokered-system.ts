import { realpathSync } from "node:fs";
import {
  arch,
  cpus,
  freemem,
  hostname,
  loadavg,
  platform as operatingSystem,
  release,
  uptime as systemUptime,
  tmpdir,
  totalmem,
} from "node:os";
import { join } from "node:path";
import {
  type BrokeredCommandExecutor,
  executeBrokeredCommand,
  formatByteCount,
  GIT,
  present,
} from "./brokered-runner.ts";

export const SYSTEM_ACTIONS = [
  "battery",
  "uptime",
  "os_version",
  "disk_space",
  "memory_pressure",
  "thermal_pressure",
  "computer_name",
  "clock",
  "kernel",
  "battery_health",
  "cpu_summary",
  "memory_summary",
  "volume_summary",
  "power_settings",
  "developer_tools",
  "runtime_versions",
  "display_summary",
  "system_pressure",
  "service_health",
] as const;

export type SystemAction = (typeof SYSTEM_ACTIONS)[number];

export interface SystemInfoInput {
  action: SystemAction;
}

const SYSTEM_COMMANDS: Partial<Record<SystemAction, { executable: string; arguments: string[] }>> =
  {
    battery: { executable: "/usr/bin/pmset", arguments: ["-g", "batt"] },
    uptime: { executable: "/usr/bin/uptime", arguments: [] },
    os_version: { executable: "/usr/bin/sw_vers", arguments: [] },
    disk_space: { executable: "/bin/df", arguments: ["-h"] },
    memory_pressure: { executable: "/usr/bin/memory_pressure", arguments: [] },
    thermal_pressure: { executable: "/usr/bin/pmset", arguments: ["-g", "therm"] },
    computer_name: { executable: "/usr/sbin/scutil", arguments: ["--get", "ComputerName"] },
    clock: { executable: "/bin/date", arguments: ["+%A, %B %d, %Y at %H:%M:%S %Z"] },
    kernel: { executable: "/usr/bin/uname", arguments: ["-mrs"] },
  };

async function fixedSystemCommand(
  executable: string,
  arguments_: string[],
  action: string,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const result = await execute({ executable, arguments: arguments_, cwd: workspace }, signal);
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() || result.stdout.trim() || `${action} exited with code ${result.code}`;
    throw new Error(detail);
  }
  return result.stdout;
}

function jsonObject(output: string, action: string): Record<string, unknown> {
  try {
    const value = JSON.parse(output);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Error(`${action} returned malformed system data`);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function formatBatteryHealth(output: string): string {
  const entries = jsonObject(output, "battery_health").SPPowerDataType;
  if (!Array.isArray(entries)) throw new Error("battery_health data is unavailable");
  const battery = entries.map(object).find((entry) => object(entry?.sppower_battery_health_info));
  const health = object(battery?.sppower_battery_health_info);
  const charge = object(battery?.sppower_battery_charge_info);
  if (!health) throw new Error("This Mac did not report an internal battery");
  return [
    `Condition: ${String(health.sppower_battery_health ?? "unknown")}`,
    `Maximum capacity: ${String(health.sppower_battery_health_maximum_capacity ?? "unknown")}`,
    `Cycle count: ${String(health.sppower_battery_cycle_count ?? "unknown")}`,
    `Charge: ${String(charge?.sppower_battery_state_of_charge ?? "unknown")}%`,
    `Charging: ${charge?.sppower_battery_is_charging === "TRUE" ? "yes" : "no"}`,
  ].join("\n");
}

function formatDisplaySummary(output: string): string {
  const devices = jsonObject(output, "display_summary").SPDisplaysDataType;
  if (!Array.isArray(devices)) throw new Error("display_summary data is unavailable");
  const displays = devices
    .flatMap((device) => {
      const drivers = object(device)?.spdisplays_ndrvs;
      return Array.isArray(drivers) ? drivers.map(object).filter(Boolean) : [];
    })
    .map((display) => ({
      name: String(display?._name ?? "Display"),
      resolution: String(
        display?._spdisplays_resolution ?? display?.spdisplays_resolution ?? "unknown resolution",
      ),
      pixels: String(display?._spdisplays_pixels ?? "unknown pixels"),
      main: display?.spdisplays_main === "spdisplays_yes",
    }));
  return [
    `Connected displays: ${displays.length}`,
    ...displays.map(
      (display, index) =>
        `${index + 1}. ${display.name}${display.main ? " (main)" : ""} — ${display.resolution}; ${display.pixels}`,
    ),
  ].join("\n");
}

function formatPowerSettings(output: string): string {
  const allowed = new Set([
    "Battery Power:",
    "AC Power:",
    "displaysleep",
    "sleep",
    "disksleep",
    "lessbright",
    "lowpowermode",
    "powermode",
    "powernap",
    "womp",
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => allowed.has(line) || allowed.has(line.split(/\s+/)[0] ?? ""))
    .join("\n");
}

function formatLinuxMemory(): string {
  const total = totalmem();
  const available = freemem();
  const used = Math.max(0, total - available);
  const percent = total > 0 ? ((used / total) * 100).toFixed(1) : "unknown";
  return [
    `Total: ${formatByteCount(total)}`,
    `Available: ${formatByteCount(available)}`,
    `Used estimate: ${formatByteCount(used)} (${percent}%)`,
    "Scope: Linux runtime; container limits depend on runtime/cgroup reporting",
  ].join("\n");
}

function linuxUnavailable(action: SystemAction): never {
  throw new Error(`${action} is unavailable in a Linux container runtime`);
}

async function runLinuxSystemInfo(
  input: SystemInfoInput,
  workspace: string,
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  switch (input.action) {
    case "battery":
    case "battery_health":
    case "thermal_pressure":
    case "power_settings":
    case "display_summary":
      return linuxUnavailable(input.action);
    case "uptime":
      return `Uptime: ${Math.floor(systemUptime())} seconds\nLoad averages: ${loadavg()
        .map((value) => value.toFixed(2))
        .join(", ")}`;
    case "os_version":
      return `Operating system: ${operatingSystem()} ${release()}\nArchitecture: ${arch()}\nScope: container runtime, not the Docker host`;
    case "memory_pressure":
    case "memory_summary":
      return formatLinuxMemory();
    case "computer_name":
      return `Hostname: ${hostname()}\nScope: container runtime`;
    case "clock":
      return new Date().toString();
    case "kernel":
      return `${operatingSystem()} ${release()} ${arch()}`;
    case "cpu_summary": {
      const processors = cpus();
      return [
        `CPU: ${processors[0]?.model ?? "unknown"}`,
        `Logical cores visible: ${processors.length}`,
        `Architecture: ${arch()}`,
        "Scope: container runtime; CPU quotas may be lower than visible cores",
      ].join("\n");
    }
    case "disk_space":
    case "volume_summary": {
      const output = await fixedSystemCommand(
        "/bin/df",
        ["-h", realpathSync(workspace)],
        input.action,
        workspace,
        signal,
        execute,
      );
      return input.action === "volume_summary"
        ? `Workspace volume:\n${output.trim()}`
        : present(output);
    }
    case "developer_tools":
    case "runtime_versions": {
      const tools: Array<[string, string, string[]]> = [
        ["Git", GIT, ["--version"]],
        ["Bun", process.execPath, ["--version"]],
      ];
      return (
        await Promise.all(
          tools.map(
            async ([label, executable, arguments_]) =>
              `${label}: ${(await fixedSystemCommand(executable, arguments_, input.action, workspace, signal, execute)).trim().split("\n")[0]}`,
          ),
        )
      ).join("\n");
    }
    case "service_health":
      return "SlackDeskBot is running inside a Linux container. Use /readyz and the container runtime for readiness and restart status.";
    case "system_pressure": {
      const [memory, volume] = await Promise.all([
        runLinuxSystemInfo({ action: "memory_summary" }, workspace, signal, execute),
        runLinuxSystemInfo({ action: "volume_summary" }, workspace, signal, execute),
      ]);
      const capacity = Number(/\s(\d+)%\s/.exec(volume)?.[1] ?? 0);
      const used = totalmem() > 0 ? (totalmem() - freemem()) / totalmem() : 0;
      const verdict = capacity >= 90 || used >= 0.9 ? "attention recommended" : "normal";
      return present(
        `Container pressure verdict: ${verdict}\n\nMemory:\n${memory}\n\nDisk:\n${volume}`,
      );
    }
  }
}

function formatMemorySummary(vmOutput: string, memoryBytes: number, swap: string): string {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmOutput)?.[1] ?? 4096);
  const pages = (name: string) =>
    Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m").exec(vmOutput)?.[1] ?? 0);
  const free = (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
  const active = pages("active") * pageSize;
  const wired = pages("wired down") * pageSize;
  const compressed = pages("occupied by compressor") * pageSize;
  return [
    `Installed: ${formatByteCount(memoryBytes)}`,
    `Available estimate: ${formatByteCount(free)}`,
    `Active: ${formatByteCount(active)}`,
    `Wired: ${formatByteCount(wired)}`,
    `Compressed: ${formatByteCount(compressed)}`,
    `Swap: ${swap || "unknown"}`,
  ].join("\n");
}

export async function runSystemInfo(
  input: SystemInfoInput,
  workspace: string,
  signal?: AbortSignal,
  execute: BrokeredCommandExecutor = executeBrokeredCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform === "linux") return runLinuxSystemInfo(input, workspace, signal, execute);
  if (platform !== "darwin") throw new Error("system_info is supported only on macOS and Linux");
  switch (input.action) {
    case "battery_health":
      return formatBatteryHealth(
        await fixedSystemCommand(
          "/usr/sbin/system_profiler",
          ["SPPowerDataType", "-json"],
          input.action,
          workspace,
          signal,
          execute,
        ),
      );
    case "cpu_summary": {
      const output = await fixedSystemCommand(
        "/usr/sbin/sysctl",
        ["-n", "machdep.cpu.brand_string", "hw.physicalcpu", "hw.logicalcpu"],
        input.action,
        workspace,
        signal,
        execute,
      );
      const [model = "unknown", physical = "unknown", logical = "unknown"] = output
        .trim()
        .split("\n");
      return `CPU: ${model}\nPhysical cores: ${physical}\nLogical cores: ${logical}\nArchitecture: ${process.arch}`;
    }
    case "memory_summary": {
      const [vm, installed] = await Promise.all([
        fixedSystemCommand("/usr/bin/vm_stat", [], input.action, workspace, signal, execute),
        fixedSystemCommand(
          "/usr/sbin/sysctl",
          ["-n", "hw.memsize", "vm.swapusage"],
          input.action,
          workspace,
          signal,
          execute,
        ),
      ]);
      const [memoryBytes = "0", swap = "unknown"] = installed.trim().split("\n");
      return formatMemorySummary(vm, Number(memoryBytes), swap);
    }
    case "volume_summary": {
      const output = await fixedSystemCommand(
        "/bin/df",
        ["-h", realpathSync(workspace)],
        input.action,
        workspace,
        signal,
        execute,
      );
      const [header, row] = output.trim().split("\n");
      return `Workspace volume:\n${header ?? ""}\n${row ?? ""}`;
    }
    case "power_settings":
      return formatPowerSettings(
        await fixedSystemCommand(
          "/usr/bin/pmset",
          ["-g", "custom"],
          input.action,
          workspace,
          signal,
          execute,
        ),
      );
    case "developer_tools": {
      const [xcode, clang] = await Promise.all([
        fixedSystemCommand(
          "/usr/bin/xcodebuild",
          ["-version"],
          input.action,
          workspace,
          signal,
          execute,
        ),
        fixedSystemCommand(
          "/usr/bin/clang",
          ["--version"],
          input.action,
          workspace,
          signal,
          execute,
        ),
      ]);
      return `Xcode:\n${xcode.trim()}\n\nCompiler:\n${clang.split("\n").slice(0, 2).join("\n")}`;
    }
    case "runtime_versions": {
      const tools: Array<[string, string, string[]]> = [
        ["Git", "/usr/bin/git", ["--version"]],
        ["Bun", process.execPath, ["--version"]],
      ];
      const unavailable: string[] = [];
      for (const [label, name] of [
        ["Mise", "mise"],
        ["Task", "task"],
      ] as const) {
        const executable = Bun.which(name);
        if (executable) tools.push([label, executable, ["--version"]]);
        else unavailable.push(`${label}: not installed`);
      }
      const versions = await Promise.all(
        tools.map(
          async ([label, executable, arguments_]) =>
            `${label}: ${(await fixedSystemCommand(executable, arguments_, input.action, workspace, signal, execute)).trim().split("\n")[0]}`,
        ),
      );
      return [...versions, ...unavailable].join("\n");
    }
    case "display_summary":
      return formatDisplaySummary(
        await fixedSystemCommand(
          "/usr/sbin/system_profiler",
          ["SPDisplaysDataType", "-json"],
          input.action,
          workspace,
          signal,
          execute,
        ),
      );
    case "system_pressure": {
      const [battery, uptime, memory, thermal, volume] = await Promise.all([
        runSystemInfo({ action: "battery" }, workspace, signal, execute, platform),
        runSystemInfo({ action: "uptime" }, workspace, signal, execute, platform),
        runSystemInfo({ action: "memory_pressure" }, workspace, signal, execute, platform),
        runSystemInfo({ action: "thermal_pressure" }, workspace, signal, execute, platform),
        runSystemInfo({ action: "volume_summary" }, workspace, signal, execute, platform),
      ]);
      const capacity = Number(/\s(\d+)%\s/.exec(volume)?.[1] ?? 0);
      const thermalWarning =
        /warn|critical/i.test(thermal) && !/no (?:thermal|performance) warning/i.test(thermal);
      const memoryWarning = /critical|urgent|warn/i.test(memory);
      const verdict =
        thermalWarning || memoryWarning || capacity >= 90 ? "attention recommended" : "normal";
      return present(
        `System pressure verdict: ${verdict}\n\nBattery: ${battery}\n\nUptime/load: ${uptime}\n\nMemory: ${memory}\n\nThermal: ${thermal}\n\nDisk: ${volume}`,
      );
    }
    case "service_health": {
      const hum = Bun.which("hum");
      if (!hum) {
        return "SlackDeskBot process is running, but Hum status is unavailable; readiness and restart count are unknown.";
      }
      const runtimeDirectory = join(tmpdir(), `hum-${process.getuid?.() ?? 0}`);
      const serviceProject = realpathSync(process.cwd());
      const output = await fixedSystemCommand(
        hum,
        [
          "--project",
          serviceProject,
          "--runtime-dir",
          runtimeDirectory,
          "status",
          "agent",
          "--json",
        ],
        input.action,
        workspace,
        signal,
        execute,
      );
      const status = jsonObject(output, input.action);
      const started =
        typeof status.started_at === "string" ? Date.parse(status.started_at) : Number.NaN;
      const uptime = Number.isFinite(started)
        ? `${Math.max(0, Math.floor((Date.now() - started) / 1000))} seconds`
        : "unknown";
      return [
        `State: ${String(status.state ?? "unknown")}`,
        `Readiness: ${String(status.readiness ?? "unknown")}`,
        `Uptime: ${uptime}`,
        `Restart count: ${String(status.restart_count ?? "unknown")}`,
        `Relaunches: ${String(status.relaunches ?? "unknown")}`,
      ].join("\n");
    }
    default: {
      const selected = SYSTEM_COMMANDS[input.action];
      if (!selected) throw new Error(`Unsupported system_info action: ${input.action}`);
      const arguments_ = [
        ...selected.arguments,
        ...(input.action === "disk_space" ? [realpathSync(workspace)] : []),
      ];
      return present(
        await fixedSystemCommand(
          selected.executable,
          arguments_,
          input.action,
          workspace,
          signal,
          execute,
        ),
      );
    }
  }
}
