#!/usr/bin/env node

import { execFile } from "node:child_process";
import { appendFile, readFile, readlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { parseArgs } from "node:util";

const execFileAsync = promisify(execFile);
const defaultReport = `${process.env.HOME ?? "."}/openkilled.tsv`;
const header = [
  "phase",
  "timestamp",
  "pid",
  "rss_kib",
  "cwd",
  "session_id",
  "session_title",
  "status",
].join("\t");

type ProcessInfo = {
  pid: number;
  ppid: number;
  comm: string;
  rssKib: number;
  elapsed: string;
  command: string;
  cwd?: string;
};

type SessionInfo = {
  id: string;
  title: string;
};

type MemoryInfo = {
  memoryUsed: string;
  memoryAvailable: string;
  swapUsed: string;
  swapFree: string;
};

function usage(): never {
  console.error(`Usage:
  reapcode write [-n number] [-a] [-d] [-f report.tsv]
  reapcode read [-f report.tsv]

Phases:
  write  Inventory the largest OpenCode processes, then reap them unless dry.
  read   Print the TSV report without inspecting or changing processes.

Options:
  -n, --number number  Number to reap (default: 5)
  -a, --append         Append to the report instead of replacing it
  -d, --dry            Inventory and report, but do not kill processes
  -f, --file path      Report path (default: ~/openkilled.tsv)
  -h, --help           Show this help
`);
  process.exit(2);
}

function parseCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      append: { type: "boolean", short: "a", default: false },
      dry: { type: "boolean", short: "d", default: false },
      file: { type: "string", short: "f", default: defaultReport },
      help: { type: "boolean", short: "h", default: false },
      number: { type: "string", short: "n", default: "5" },
    },
  });

  if (values.help) usage();
  const phase = positionals[0] ?? "write";
  if (phase !== "write" && phase !== "read") {
    console.error(`reapcode: unknown phase ${phase}`);
    usage();
  }
  const number = Number(values.number);
  if (!Number.isInteger(number) || number < 1) {
    console.error("reapcode: -n must be a positive integer");
    process.exit(2);
  }
  return {
    phase,
    number,
    append: values.append ?? false,
    dry: values.dry ?? false,
    file: values.file ?? defaultReport,
  };
}

async function processTable(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync("ps", [
    "-eo",
    "pid=,ppid=,comm=,rss=,etime=,args=",
  ]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const fields = line.split(/\s+/);
      if (fields.length < 6) return [];
      return [
        {
          pid: Number(fields[0]),
          ppid: Number(fields[1]),
          comm: fields[2],
          rssKib: Number(fields[3]),
          elapsed: fields[4],
          command: fields.slice(5).join(" "),
        },
      ];
    });
}

function ancestorPids(processes: ProcessInfo[]): Set<number> {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const ancestors = new Set<number>();
  let pid = process.ppid;
  while (pid > 1) {
    ancestors.add(pid);
    pid = byPid.get(pid)?.ppid ?? 1;
  }
  return ancestors;
}

function descendants(root: number, processes: ProcessInfo[]): ProcessInfo[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const process of processes) {
    const group = children.get(process.ppid) ?? [];
    group.push(process);
    children.set(process.ppid, group);
  }
  const result: ProcessInfo[] = [];
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop()!;
    for (const child of children.get(parent) ?? []) {
      result.push(child);
      pending.push(child.pid);
    }
  }
  return result;
}

function sessionsFor(target: ProcessInfo, processes: ProcessInfo[]): SessionInfo[] {
  const sessions = new Map<string, SessionInfo>();
  for (const process of descendants(target.pid, processes)) {
    for (const match of process.command.matchAll(/(ses_[A-Za-z0-9]+)/g)) {
      const id = match[1];
      const title =
        process.command.match(/#\s+(.*?)\s+\[(?:tmux|session)[=:]/)?.[1] ??
        "unknown";
      sessions.set(id, { id, title });
    }
  }
  return [...sessions.values()];
}

async function cwd(pid: number): Promise<string> {
  try {
    return await readlink(`/proc/${pid}/cwd`);
  } catch {
    return "?";
  }
}

function gibibytes(kib: number): string {
  return `${(kib / 1024 / 1024).toFixed(1)} GiB`;
}

async function memory(): Promise<MemoryInfo> {
  const text = await readFile("/proc/meminfo", "utf8");
  const values = new Map(
    [...text.matchAll(/^([A-Za-z]+):\s+(\d+) kB$/gm)].map((match) => [
      match[1],
      Number(match[2]),
    ]),
  );
  const memoryUsed = (values.get("MemTotal") ?? 0) - (values.get("MemAvailable") ?? 0);
  const swapUsed = (values.get("SwapTotal") ?? 0) - (values.get("SwapFree") ?? 0);
  return {
    memoryUsed: gibibytes(memoryUsed),
    memoryAvailable: gibibytes(values.get("MemAvailable") ?? 0),
    swapUsed: gibibytes(swapUsed),
    swapFree: gibibytes(values.get("SwapFree") ?? 0),
  };
}

function safeCell(value: string): string {
  return value.replaceAll("\t", " ").replaceAll("\n", " ");
}

async function row(
  phase: string,
  timestamp: string,
  target: ProcessInfo,
  status: string,
  processes: ProcessInfo[],
): Promise<string> {
  const sessions = sessionsFor(target, processes);
  const sessionIds = sessions.map((session) => session.id).join("; ") || "unknown";
  const titles = sessions.map((session) => session.title).join("; ") || "unknown";
  return [
    phase,
    timestamp,
    target.pid,
    target.rssKib,
    target.cwd ?? (await cwd(target.pid)),
    sessionIds,
    titles,
    status,
  ].map((value) => safeCell(String(value))).join("\t");
}

async function reap(target: ProcessInfo, processes: ProcessInfo[]): Promise<string> {
  const tree = [target, ...descendants(target.pid, processes)];
  for (const process of tree.reverse()) {
    try {
      processKill(process.pid, "SIGTERM");
    } catch {
      // The process may have exited between ps and kill.
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  let alive = false;
  for (const process of tree) {
    try {
      processKill(process.pid, "SIGKILL");
      alive = true;
    } catch {
      // Already gone.
    }
  }
  return alive ? "killed-with-escalation" : "killed";
}

function processKill(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

async function writeReport(options: ReturnType<typeof parseCli>): Promise<void> {
  const timestamp = new Date().toISOString();
  const before = await memory();
  const allProcesses = await processTable();
  const excluded = ancestorPids(allProcesses);
  const targets = allProcesses
    .filter((process) => process.comm === "opencode" && !excluded.has(process.pid))
    .sort((left, right) => right.rssKib - left.rssKib)
    .slice(0, options.number);
  for (const target of targets) target.cwd = await cwd(target.pid);
  const lines = [header];
  for (const target of targets) {
    lines.push(await row("before", timestamp, target, options.dry ? "dry-run" : "selected", allProcesses));
  }

  if (!options.dry) {
    for (const target of targets) {
      lines.push(await row("after", new Date().toISOString(), target, await reap(target, allProcesses), allProcesses));
    }
  }

  const after = await memory();
  lines.push(
    [
      "after_summary",
      new Date().toISOString(),
      "-",
      "-",
      "-",
      "-",
      `RAM ${before.memoryUsed} used/${after.memoryUsed} used; available ${before.memoryAvailable}->${after.memoryAvailable}; swap ${before.swapUsed}->${after.swapUsed}; ${options.dry ? "dry-run; no processes killed" : `${targets.length} process trees requested`}`,
      options.dry ? "dry-run" : "complete",
    ].map((value) => safeCell(String(value))).join("\t"),
  );

  const text = `${lines.join("\n")}\n`;
  if (options.append) {
    let existing = "";
    try {
      existing = await readFile(options.file, "utf8");
    } catch {
      // The first append creates the file with a header.
    }
    const body = existing ? text.replace(`${header}\n`, "") : text;
    await appendFile(options.file, `${existing && !existing.endsWith("\n") ? "\n" : ""}${body}`);
  } else {
    await writeFile(options.file, text);
  }
  console.log(`${options.dry ? "Dry run" : "Reaped"} ${targets.length} OpenCode process(es); report: ${options.file}`);
}

async function readReport(path: string): Promise<void> {
  process.stdout.write(await readFile(path, "utf8"));
}

const options = parseCli();
if (options.phase === "read") await readReport(options.file);
else await writeReport(options);
