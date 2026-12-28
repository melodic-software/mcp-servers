import { readFile } from "node:fs/promises";

import { formatCampaignStatus } from "./campaign-status-text.ts";
import {
  ALLOW_DELETE_OPTION,
  ALLOW_DISPATCH_OPTION,
  type ConfigEnvPort,
  type ConfigFsPort,
  DELETE_ENABLED_ENV_VAR,
  DISPATCH_ENABLED_ENV_VAR,
  loadCloudDelegateConfig,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import {
  type AwaitableTargetKind,
  type CloudDelegator,
  type CloudTargetKind,
  createCloudDelegator,
} from "./core.ts";
import type { BoundedRunKind } from "./dispatch-context.ts";
import { CloudDelegateError, exitCodeForError, formatDiagnosticError } from "./errors.ts";
import type { ConsolePort, ExecPort, FetchPort, GitHubPort } from "./port-types.ts";

export const CLI_VERSION = "0.1.0";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly readStdin?: (() => Promise<string>) | undefined;
  readonly readFile?: ((filePath: string) => Promise<string>) | undefined;
}

export interface RunCliOptions {
  readonly allowDispatch?: boolean | undefined;
  readonly allowDelete?: boolean | undefined;
  readonly config?: ResolvedCloudDelegateConfig | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly github?: GitHubPort | undefined;
  readonly console?: ConsolePort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly fetchImpl?: FetchPort | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly io?: CliIo | undefined;
}

interface ParsedFlags {
  readonly singles: ReadonlyMap<string, string>;
  readonly multis: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

export const HELP_TEXT = `cloud-delegate ${CLI_VERSION} — Harness-agnostic JSON CLI for cloud workflow delegation

Usage:
  cloud-delegate <command> [options]

Global options:
  --config <path>          Explicit config file (overrides CLOUD_DELEGATE_CONFIG)
  -V, --version            Show version
  -h, --help               Show this help text

Write opt-ins (these commands are refused without theirs):
  --${ALLOW_DISPATCH_OPTION}         dispatch, delegate, cancel (or ${DISPATCH_ENABLED_ENV_VAR}=true)
  --${ALLOW_DELETE_OPTION}           delete (or ${DELETE_ENABLED_ENV_VAR}=true)

Commands:
  targets
  describe       --repo <o/r>
  start-readonly --repo <o/r> --task <text> [--context-repo <o/r> ...] [--run-tests]
  start-draft-pr --repo <o/r> --task <text> [--context-repo <o/r> ...]
  dispatch       --repo <o/r> --workflow <file.yml> [--ref main] [--input k=v ...]
                 [--context-repo <o/r> ...] [--prefetch-url <https-url> ...]
  delegate       --repo <o/r> --title <text> [--body <text> | --body-file <path|->]
                 [--label <l> ...] [--parent <num>] [--trigger-label <l> ...]
                 [--workflow <file.yml>] [--ref main] [--input k=v ...]
                 [--context-repo <o/r> ...] [--prefetch-url <https-url> ...]
                 [--no-issue-number-input] [--issue-number-key <key>]
  status         --repo <o/r> --kind <issue|pr|run> --id <num>
  campaign-status --repo <o/r> --issue <num> [--json]   (prints text without --json)
  await          --repo <o/r> --kind <pr|run> --id <num>
                 [--event <name> ...] [--timeout <sec>] [--no-status] [--fail-on-timeout]
  artifacts      --repo <o/r> --kind <issue|pr|run> --id <num>
  fetch-artifact --repo <o/r> --kind <issue|pr|run> --id <num> --artifact <num> [--entry <path>] [--max-chars <num>]
  cancel         --repo <o/r> --run <num>
  delete         --repo <o/r> --run <num> --confirm   (IRREVERSIBLE: permanently deletes run logs & artifacts)
`;

const MULTI_FLAGS = new Set([
  "input",
  "label",
  "trigger-label",
  "event",
  "context-repo",
  "prefetch-url",
]);
const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "no-status",
  "no-issue-number-input",
  "fail-on-timeout",
  "confirm",
  "json",
  "run-tests",
  ALLOW_DISPATCH_OPTION,
  ALLOW_DELETE_OPTION,
]);
const START_FLAGS: ReadonlySet<string> = new Set([
  "config",
  "help",
  "repo",
  "task",
  "context-repo",
]);
const START_READONLY_FLAGS: ReadonlySet<string> = new Set([...START_FLAGS, "run-tests"]);
const ALLOWED_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  targets: new Set(["config", "help", "version"]),
  describe: new Set(["config", "help", "repo"]),
  "start-readonly": START_READONLY_FLAGS,
  "start-draft-pr": START_FLAGS,
  dispatch: new Set([
    "config",
    "help",
    ALLOW_DISPATCH_OPTION,
    "repo",
    "workflow",
    "ref",
    "input",
    "context-repo",
    "prefetch-url",
  ]),
  delegate: new Set([
    "config",
    "help",
    ALLOW_DISPATCH_OPTION,
    "repo",
    "title",
    "body",
    "body-file",
    "label",
    "parent",
    "trigger-label",
    "workflow",
    "ref",
    "input",
    "context-repo",
    "prefetch-url",
    "no-issue-number-input",
    "issue-number-key",
  ]),
  status: new Set(["config", "help", "repo", "kind", "id"]),
  "campaign-status": new Set(["config", "help", "repo", "issue", "json"]),
  await: new Set([
    "config",
    "help",
    "repo",
    "kind",
    "id",
    "event",
    "timeout",
    "no-status",
    "fail-on-timeout",
  ]),
  artifacts: new Set(["config", "help", "repo", "kind", "id"]),
  "fetch-artifact": new Set([
    "config",
    "help",
    "repo",
    "kind",
    "id",
    "artifact",
    "entry",
    "max-chars",
  ]),
  cancel: new Set(["config", "help", ALLOW_DISPATCH_OPTION, "repo", "run"]),
  delete: new Set(["config", "help", ALLOW_DELETE_OPTION, "repo", "run", "confirm"]),
});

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
  if (next === undefined) {
    throw new CloudDelegateError("USAGE", `Missing value for flag --${key}`);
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

function assertFlagAllowed(command: string, key: string): void {
  const allowed = ALLOWED_FLAGS_BY_COMMAND[command];
  if (allowed !== undefined && !allowed.has(key)) {
    throw new CloudDelegateError(
      "USAGE",
      `Unknown flag "--${key}" for command "${command}".`,
      `Valid flags for ${command}: ${[...allowed].map((f) => `--${f}`).join(", ")}.`,
    );
  }
}

function resolveFlagKey(token: string): { readonly key: string; readonly eqIndex: number } {
  if (!token.startsWith("--")) {
    throw new CloudDelegateError("USAGE", `Unexpected positional argument: "${token}"`);
  }
  const eqIndex = token.indexOf("=");
  const key = eqIndex >= 0 ? token.slice(2, eqIndex) : token.slice(2);
  return { key, eqIndex };
}

function assertNoTrailingPositionals(args: readonly string[], index: number): void {
  if (index < args.length - 1) {
    throw new CloudDelegateError(
      "USAGE",
      `Unexpected positional arguments after "--": ${args.slice(index + 1).join(" ")}`,
    );
  }
}

const SHORT_BOOLEAN_FLAGS: Readonly<Record<string, string>> = Object.freeze({
  "-h": "help",
  "-V": "version",
});

function parseFlags(command: string, args: readonly string[]): ParsedFlags {
  const singles = new Map<string, string>();
  const multis = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--") {
      assertNoTrailingPositionals(args, i);
      break;
    }
    const shortFlag = SHORT_BOOLEAN_FLAGS[token];
    if (shortFlag !== undefined) {
      booleans.add(shortFlag);
      continue;
    }
    const { key, eqIndex } = resolveFlagKey(token);
    assertFlagAllowed(command, key);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIndex >= 0) throw new CloudDelegateError("USAGE", `Flag --${key} takes no value.`);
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
    throw new CloudDelegateError("USAGE", `Missing required option --${name}`);
  }
  return value;
}

function parseIntFlag(raw: string, name: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CloudDelegateError(
      "USAGE",
      `Option --${name} must be a positive integer; got "${raw}"`,
    );
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CloudDelegateError(
      "USAGE",
      `Option --${name} must be a positive integer; got "${raw}"`,
    );
  }
  return value;
}

function requireKind(flags: ParsedFlags): CloudTargetKind {
  const kind = requireString(flags, "kind");
  if (kind !== "issue" && kind !== "pr" && kind !== "run") {
    throw new CloudDelegateError("USAGE", `Invalid --kind "${kind}": expected issue, pr, or run.`);
  }
  return kind;
}

function requireAwaitableKind(flags: ParsedFlags): AwaitableTargetKind {
  const kind = requireKind(flags);
  if (kind === "issue") {
    throw new CloudDelegateError("USAGE", "Issues cannot be awaited: use --kind pr or run.");
  }
  return kind;
}

function parseKeyValuePairs(pairs: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (pairs === undefined) return out;
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) {
      throw new CloudDelegateError("USAGE", `Invalid --input "${pair}": expected key=value.`);
    }
    out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBodyFileFromPort(
  bodyFile: string,
  io: CliIo,
  fs: ConfigFsPort | undefined,
): Promise<string> {
  if (io.readFile !== undefined) {
    return io.readFile(bodyFile);
  }
  if (fs !== undefined) {
    const content = await fs.readFile(bodyFile);
    if (content === undefined) {
      throw new CloudDelegateError(
        "USAGE",
        `Body file not found: ${bodyFile}`,
        "Pass an existing path to --body-file or use --body-file - for stdin.",
      );
    }
    return content;
  }
  return readFile(bodyFile, "utf8");
}

async function resolveDelegateBody(
  flags: ParsedFlags,
  io: CliIo,
  fs?: ConfigFsPort | undefined,
): Promise<string> {
  const bodyFile = flags.singles.get("body-file");
  const inlineBody = flags.singles.get("body");
  if (bodyFile !== undefined && inlineBody !== undefined) {
    throw new CloudDelegateError("USAGE", "Specify either --body or --body-file, not both.");
  }
  if (bodyFile === undefined) return inlineBody ?? "";
  if (bodyFile === "-") {
    return (io.readStdin ?? readProcessStdin)();
  }
  return readBodyFileFromPort(bodyFile, io, fs);
}

function startBoundedRun(service: CloudDelegator, kind: BoundedRunKind, flags: ParsedFlags) {
  return service.startBoundedRun(kind, {
    repository: requireString(flags, "repo"),
    task: requireString(flags, "task"),
    contextRepos: flags.multis.get("context-repo"),
    ...(kind === "readonlyRun" && flags.booleans.has("run-tests") ? { runTests: true } : {}),
  });
}

async function executeCommand(
  service: CloudDelegator,
  command: string,
  flags: ParsedFlags,
  context: {
    readonly io: CliIo;
    readonly fs?: ConfigFsPort | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{
  readonly data: unknown;
  readonly exitCode: number;
  readonly text?: string | undefined;
}> {
  switch (command) {
    case "targets":
      return { data: service.listTargets(), exitCode: 0 };

    case "describe":
      return {
        data: await service.describeTarget({ repository: requireString(flags, "repo") }),
        exitCode: 0,
      };

    case "start-readonly":
      return { data: await startBoundedRun(service, "readonlyRun", flags), exitCode: 0 };

    case "start-draft-pr":
      return { data: await startBoundedRun(service, "draftPrRun", flags), exitCode: 0 };

    case "dispatch":
      return {
        data: await service.dispatchWorkflow({
          repository: requireString(flags, "repo"),
          workflow: requireString(flags, "workflow"),
          ref: flags.singles.get("ref"),
          inputs: parseKeyValuePairs(flags.multis.get("input")),
          contextRepos: flags.multis.get("context-repo"),
          prefetchUrls: flags.multis.get("prefetch-url"),
        }),
        exitCode: 0,
      };

    case "delegate": {
      const parentRaw = flags.singles.get("parent");
      const body = await resolveDelegateBody(flags, context.io, context.fs);
      return {
        data: await service.delegateIssue({
          repository: requireString(flags, "repo"),
          title: requireString(flags, "title"),
          body,
          labels: flags.multis.get("label"),
          parentIssueNumber:
            parentRaw === undefined ? undefined : parseIntFlag(parentRaw, "parent"),
          triggerLabels: flags.multis.get("trigger-label"),
          workflow: flags.singles.get("workflow"),
          ref: flags.singles.get("ref"),
          inputs: parseKeyValuePairs(flags.multis.get("input")),
          contextRepos: flags.multis.get("context-repo"),
          prefetchUrls: flags.multis.get("prefetch-url"),
          includeIssueNumberInput: !flags.booleans.has("no-issue-number-input"),
          issueNumberInputKey: flags.singles.get("issue-number-key"),
        }),
        exitCode: 0,
      };
    }

    case "status":
      return {
        data: await service.getStatus({
          repository: requireString(flags, "repo"),
          kind: requireKind(flags),
          id: parseIntFlag(requireString(flags, "id"), "id"),
        }),
        exitCode: 0,
      };

    case "campaign-status": {
      const status = await service.getCampaignStatus({
        repository: requireString(flags, "repo"),
        issueNumber: parseIntFlag(requireString(flags, "issue"), "issue"),
      });
      const text = flags.booleans.has("json") ? undefined : formatCampaignStatus(status);
      return { data: status, exitCode: 0, text };
    }

    case "await": {
      const timeoutRaw = flags.singles.get("timeout");
      const waited = await service.awaitEvent({
        repository: requireString(flags, "repo"),
        kind: requireAwaitableKind(flags),
        id: parseIntFlag(requireString(flags, "id"), "id"),
        events: flags.multis.get("event"),
        timeoutSeconds: timeoutRaw === undefined ? undefined : parseIntFlag(timeoutRaw, "timeout"),
        fetchStatusAfter: !flags.booleans.has("no-status"),
        signal: context.signal,
      });
      const exitCode = waited.timedOut && flags.booleans.has("fail-on-timeout") ? 124 : 0;
      return { data: waited, exitCode };
    }

    case "artifacts":
      return {
        data: await service.listArtifacts({
          repository: requireString(flags, "repo"),
          kind: requireKind(flags),
          id: parseIntFlag(requireString(flags, "id"), "id"),
        }),
        exitCode: 0,
      };

    case "fetch-artifact": {
      const maxCharsRaw = flags.singles.get("max-chars");
      return {
        data: await service.fetchArtifact({
          repository: requireString(flags, "repo"),
          kind: requireKind(flags),
          id: parseIntFlag(requireString(flags, "id"), "id"),
          artifactId: parseIntFlag(requireString(flags, "artifact"), "artifact"),
          entry: flags.singles.get("entry"),
          maxChars: maxCharsRaw === undefined ? undefined : parseIntFlag(maxCharsRaw, "max-chars"),
        }),
        exitCode: 0,
      };
    }

    case "cancel":
      return {
        data: await service.cancelRun({
          repository: requireString(flags, "repo"),
          runId: parseIntFlag(requireString(flags, "run"), "run"),
        }),
        exitCode: 0,
      };

    case "delete": {
      const runId = parseIntFlag(requireString(flags, "run"), "run");
      if (!flags.booleans.has("confirm")) {
        throw new CloudDelegateError(
          "CONFIRMATION_REQUIRED",
          `Refusing irreversible deletion of workflow run ${runId} without --confirm.`,
          "Deleting a workflow run permanently destroys its logs and artifacts. Re-run with --confirm to proceed.",
        );
      }
      return {
        data: await service.deleteRun({
          repository: requireString(flags, "repo"),
          runId,
        }),
        exitCode: 0,
      };
    }

    default:
      throw new CloudDelegateError(
        "USAGE",
        `Unknown command "${command}".`,
        'Run "cloud-delegate --help" for usage.',
      );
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
  if (argv[0] === "-V" || argv[0] === "--version") {
    io.stdout(`cloud-delegate ${CLI_VERSION}\n`);
    return 0;
  }

  try {
    const command = argv[0] ?? "";
    if (!Object.hasOwn(ALLOWED_FLAGS_BY_COMMAND, command)) {
      throw new CloudDelegateError(
        "USAGE",
        `Unknown command "${command}".`,
        'Run "cloud-delegate --help" for usage.',
      );
    }
    const flags = parseFlags(command, argv.slice(1));
    if (flags.booleans.has("help")) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (flags.booleans.has("version")) {
      io.stdout(`cloud-delegate ${CLI_VERSION}\n`);
      return 0;
    }

    const config =
      options.config ??
      (await loadCloudDelegateConfig({
        configPath: flags.singles.get("config"),
        fs: options.fs,
        env: options.env,
        warn: (message) => io.stderr(`${message}\n`),
      }));

    const service = createCloudDelegator({
      config,
      allowDispatch: options.allowDispatch || flags.booleans.has(ALLOW_DISPATCH_OPTION),
      allowDelete: options.allowDelete || flags.booleans.has(ALLOW_DELETE_OPTION),
      github: options.github,
      console: options.console,
      exec: options.exec,
      fetchImpl: options.fetchImpl,
    });

    const { data, exitCode, text } = await executeCommand(service, command, flags, {
      io,
      fs: options.fs,
      signal: options.signal,
    });
    io.stdout(text ?? `${JSON.stringify(data, null, 2)}\n`);
    return exitCode;
  } catch (error) {
    io.stderr(`${JSON.stringify(formatDiagnosticError(error))}\n`);
    return exitCodeForError(error);
  }
}
