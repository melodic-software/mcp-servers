import {
  RegistrarError,
  type ServerDescriptor,
  validateDescriptor,
  validateServerName,
} from "../descriptor.ts";
import type {
  ApplyResult,
  ExecPort,
  HarnessAdapter,
  PlannedCommand,
  RegisterOptions,
  RegistrationPlan,
  RegistrationScope,
  RemoveOptions,
} from "../ports.ts";
import { composeWrapper } from "../wrapper.ts";

const VALID_SCOPES: readonly RegistrationScope[] = ["user", "project", "local"];

function resolveScope(scope?: RegistrationScope): RegistrationScope {
  const effective = scope ?? "user";
  if (!VALID_SCOPES.includes(effective)) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Unsupported Claude Code scope ${JSON.stringify(effective)}; expected user, project, or local.`,
    );
  }
  return effective;
}

function appendSortedPairs(
  args: string[],
  record: Readonly<Record<string, string>> | undefined,
  flag: string,
  separator: string,
): void {
  if (record === undefined) return;
  const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of sortedKeys) {
    const value = record[key];
    if (value !== undefined) {
      args.push(flag, `${key}${separator}${value}`);
    }
  }
}

function buildAddArgs(descriptor: ServerDescriptor, options: RegisterOptions): readonly string[] {
  const scope = resolveScope(options.scope);
  const transport = composeWrapper(descriptor.transport, options.wrapper);

  if (transport.kind === "stdio") {
    const args: string[] = [
      "mcp",
      "add",
      "--transport",
      "stdio",
      "--scope",
      scope,
      descriptor.name,
    ];
    appendSortedPairs(args, transport.env, "-e", "=");
    args.push("--", transport.command, ...transport.args);
    return args;
  }

  const args: string[] = [
    "mcp",
    "add",
    "--transport",
    "http",
    "--scope",
    scope,
    descriptor.name,
    transport.url,
  ];
  appendSortedPairs(args, transport.headers, "--header", ": ");
  return args;
}

function buildRemoveArgs(name: string, options: RemoveOptions): readonly string[] {
  const args = ["mcp", "remove"];
  if (options.scope !== undefined) {
    args.push("--scope", resolveScope(options.scope));
  }
  args.push(name);
  return args;
}

function isAlreadyExistsFailure(stderr: string, stdout: string): boolean {
  return /already exists/i.test(`${stderr}\n${stdout}`);
}

/**
 * Claude Code adapter. Delegates exclusively to native `claude mcp add` and `claude mcp remove`
 * commands and never hand-edits `~/.claude.json`.
 */
export function createClaudeCodeAdapter(exec: ExecPort): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: "claude-code",
    supportsInteractiveApproval: true,

    async plan(descriptor, options = {}): Promise<RegistrationPlan> {
      validateDescriptor(descriptor);
      const args = buildAddArgs(descriptor, options);
      const action: PlannedCommand = { kind: "command", command: "claude", args };
      return {
        harness: "claude-code",
        serverName: descriptor.name,
        actions: [action],
        warnings: [],
        notes: [],
      };
    },

    async apply(descriptor, options = {}): Promise<ApplyResult> {
      const plan = await adapter.plan(descriptor, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const commandAction = plan.actions[0];
      if (commandAction === undefined || commandAction.kind !== "command") {
        throw new RegistrarError("COMMAND_FAILED", "Missing planned claude command.");
      }

      let result = await exec.exec(commandAction.command, commandAction.args);
      if (result.exitCode !== 0 && isAlreadyExistsFailure(result.stderr, result.stdout)) {
        const removeArgs = buildRemoveArgs(descriptor.name, {
          scope: resolveScope(options.scope),
        });
        await exec.exec("claude", removeArgs);
        result = await exec.exec(commandAction.command, commandAction.args);
      }

      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `claude mcp add failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      return {
        plan,
        applied: true,
        ...(result.stdout.trim() === "" ? {} : { output: result.stdout }),
      };
    },

    async planRemove(name, options = {}): Promise<RegistrationPlan> {
      validateServerName(name);
      const args = buildRemoveArgs(name, options);
      return {
        harness: "claude-code",
        serverName: name,
        actions: [{ kind: "command", command: "claude", args }],
        warnings: [],
        notes: [],
      };
    },

    async remove(name, options = {}): Promise<ApplyResult> {
      const plan = await adapter.planRemove(name, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const commandAction = plan.actions[0];
      if (commandAction === undefined || commandAction.kind !== "command") {
        throw new RegistrarError("COMMAND_FAILED", "Missing planned claude remove command.");
      }
      const result = await exec.exec(commandAction.command, commandAction.args);
      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `claude mcp remove failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      return {
        plan,
        applied: true,
        ...(result.stdout.trim() === "" ? {} : { output: result.stdout }),
      };
    },
  };

  return adapter;
}
