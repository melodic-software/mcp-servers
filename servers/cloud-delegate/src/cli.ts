#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import {
  type ConfigEnvPort,
  type ConfigFsPort,
  loadCloudDelegateConfig,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import {
  type CloudDelegateService,
  type CloudTargetKind,
  createCloudDelegateService,
} from "./core.ts";
import type { ConsolePort, ExecPort, FetchPort, GitHubPort } from "./ports.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface RunCliOptions {
  readonly config?: ResolvedCloudDelegateConfig | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly github?: GitHubPort | undefined;
  readonly console?: ConsolePort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly fetchImpl?: FetchPort | undefined;
  readonly io?: CliIo | undefined;
}

interface ParsedFlags {
  readonly singles: ReadonlyMap<string, string>;
  readonly multis: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

const HELP_TEXT = `cloud-delegate — Harness-agnostic JSON CLI for cloud workflow delegation

Usage:
  cloud-delegate <command> [options]

Global options:
  --config <path>          Explicit config file (overrides CLOUD_DELEGATE_CONFIG)
  -h, --help               Show this help text

Commands:
  targets
  dispatch       --repo <o/r> --workflow <file.yml> [--ref main] [--input k=v ...]
  delegate       --repo <o/r> --title <text> [--body <text>] [--label <l> ...]
                 [--parent <num>] [--trigger-label <l> ...] [--workflow <file.yml>]
                 [--ref main] [--input k=v ...]
  status         --repo <o/r> --kind <issue|pr|run> --id <num>
  await          --repo <o/r> --kind <issue|pr|run> --id <num>
                 [--event <name> ...] [--timeout <sec>] [--no-status]
  artifacts      --repo <o/r> --kind <issue|pr|run> --id <num>
  fetch-artifact --repo <o/r> --kind <issue|pr|run> --id <num> --artifact <num> [--entry <path>]
  cancel         --repo <o/r> --run <num>
  delete         --repo <o/r> --run <num>
`;

const MULTI_FLAGS = new Set(["input", "label", "trigger-label", "event"]);
const BOOLEAN_FLAGS = new Set(["help", "no-status", "no-issue-number-input"]);

function consumeFlagValue(
  args: readonly string[],
  index: number,
  token: string,
  eqIndex: number,
): { readonly value: string; readonly consumedNext: boolean } {
  if (eqIndex >= 0) {
    return { value: token.slice(eqIndex + 1), consumedNext: false };
  }
  const key = token.slice(2);
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`Missing value for flag --${key}`);
  }
  return { value: next, consumedNext: true };
}

function recordFlagValue(
  singles: Map<string, string>,
  multis: Map<string, string[]>,
  key: string,
  value: string,
): void {
  if (MULTI_FLAGS.has(key)) {
    const list = multis.get(key) ?? [];
    list.push(value);
    multis.set(key, list);
    return;
  }
  singles.set(key, value);
}

function parseFlags(args: readonly string[]): ParsedFlags {
  const singles = new Map<string, string>();
  const multis = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "-h" || token === "--help") {
      booleans.add("help");
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: "${token}"`);
    }
    const eqIndex = token.indexOf("=");
    const key = eqIndex >= 0 ? token.slice(2, eqIndex) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      booleans.add(key);
      continue;
    }
    const { value, consumedNext } = consumeFlagValue(args, i, token, eqIndex);
    if (consumedNext) i += 1;
    recordFlagValue(singles, multis, key, value);
  }

  return { singles, multis, booleans };
}

function requireString(flags: ParsedFlags, name: string): string {
  const value = flags.singles.get(name);
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

function parseIntFlag(raw: string, name: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Option --${name} must be a positive integer; got "${raw}"`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Option --${name} must be a positive integer; got "${raw}"`);
  }
  return value;
}

function requireKind(flags: ParsedFlags): CloudTargetKind {
  const kind = requireString(flags, "kind");
  if (kind !== "issue" && kind !== "pr" && kind !== "run") {
    throw new Error(`Invalid --kind "${kind}": expected issue, pr, or run.`);
  }
  return kind;
}

function parseKeyValuePairs(pairs: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (pairs === undefined) return out;
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) {
      throw new Error(`Invalid --input "${pair}": expected key=value.`);
    }
    out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

async function executeCommand(
  service: CloudDelegateService,
  command: string,
  flags: ParsedFlags,
): Promise<unknown> {
  switch (command) {
    case "targets":
      return service.listTargets();

    case "dispatch":
      return service.dispatchWorkflow({
        repository: requireString(flags, "repo"),
        workflow: requireString(flags, "workflow"),
        ref: flags.singles.get("ref"),
        inputs: parseKeyValuePairs(flags.multis.get("input")),
      });

    case "delegate": {
      const parentRaw = flags.singles.get("parent");
      return service.delegateIssue({
        repository: requireString(flags, "repo"),
        title: requireString(flags, "title"),
        body: flags.singles.get("body") ?? "",
        labels: flags.multis.get("label"),
        parentIssueNumber: parentRaw === undefined ? undefined : parseIntFlag(parentRaw, "parent"),
        triggerLabels: flags.multis.get("trigger-label"),
        workflow: flags.singles.get("workflow"),
        ref: flags.singles.get("ref"),
        inputs: parseKeyValuePairs(flags.multis.get("input")),
        includeIssueNumberInput: !flags.booleans.has("no-issue-number-input"),
      });
    }

    case "status":
      return service.getStatus({
        repository: requireString(flags, "repo"),
        kind: requireKind(flags),
        id: parseIntFlag(requireString(flags, "id"), "id"),
      });

    case "await": {
      const timeoutRaw = flags.singles.get("timeout");
      return service.awaitEvent({
        repository: requireString(flags, "repo"),
        kind: requireKind(flags),
        id: parseIntFlag(requireString(flags, "id"), "id"),
        events: flags.multis.get("event"),
        timeoutSeconds: timeoutRaw === undefined ? undefined : parseIntFlag(timeoutRaw, "timeout"),
        fetchStatusAfter: !flags.booleans.has("no-status"),
      });
    }

    case "artifacts":
      return service.listArtifacts({
        repository: requireString(flags, "repo"),
        kind: requireKind(flags),
        id: parseIntFlag(requireString(flags, "id"), "id"),
      });

    case "fetch-artifact":
      return service.fetchArtifact({
        repository: requireString(flags, "repo"),
        kind: requireKind(flags),
        id: parseIntFlag(requireString(flags, "id"), "id"),
        artifactId: parseIntFlag(requireString(flags, "artifact"), "artifact"),
        entry: flags.singles.get("entry"),
      });

    case "cancel":
      return service.cancelRun({
        repository: requireString(flags, "repo"),
        runId: parseIntFlag(requireString(flags, "run"), "run"),
      });

    case "delete":
      return service.deleteRun({
        repository: requireString(flags, "repo"),
        runId: parseIntFlag(requireString(flags, "run"), "run"),
      });

    default:
      throw new Error(`Unknown command "${command}". Run "cloud-delegate --help" for usage.`);
  }
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  };

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  try {
    const command = argv[0] ?? "";
    const flags = parseFlags(argv.slice(1));
    if (flags.booleans.has("help")) {
      io.stdout(HELP_TEXT);
      return 0;
    }

    const config =
      options.config ??
      (await loadCloudDelegateConfig({
        configPath: flags.singles.get("config"),
        fs: options.fs,
        env: options.env,
      }));

    const service = createCloudDelegateService({
      config,
      github: options.github,
      console: options.console,
      exec: options.exec,
      fetchImpl: options.fetchImpl,
    });

    const result = await executeCommand(service, command, flags);
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`${JSON.stringify({ error: message })}\n`);
    return 1;
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  process.exitCode = await runCli(process.argv.slice(2));
}
