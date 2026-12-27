import {
  RegistrarError,
  type ServerDescriptor,
  validateDescriptor,
  validateServerName,
} from "../descriptor.ts";
import { HTTP_MCP_ADD_TIMEOUT_MS, STDIO_MCP_ADD_TIMEOUT_MS } from "../node-ports.ts";
import type {
  ApplyResult,
  ExecPort,
  HarnessAdapter,
  HarnessId,
  PlannedCommand,
  RegisterOptions,
  RegistrationPlan,
} from "../ports.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "../safety.ts";
import { composeWrapper } from "../wrapper.ts";

function buildAddPlan(
  descriptor: ServerDescriptor,
  options: RegisterOptions,
): { args: readonly string[]; warnings: string[]; notes: string[] } {
  const transport = composeWrapper(descriptor.transport, options.wrapper);
  const warnings: string[] = [];
  const notes: string[] = [];

  if (transport.kind === "stdio") {
    const args: string[] = ["mcp", "add"];
    if (transport.env !== undefined) {
      const sortedKeys = Object.keys(transport.env).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of sortedKeys) {
        const value = transport.env[key];
        if (value !== undefined) {
          args.push("--env", `${key}=${value}`);
        }
      }
    }
    args.push(descriptor.name, "--", transport.command, ...transport.args);
    return { args, warnings, notes };
  }

  const args: string[] = ["mcp", "add", descriptor.name, "--url", transport.url];
  if (transport.oauth ?? true) {
    notes.push(
      `If "${descriptor.name}" uses OAuth authentication, complete login with: codex mcp login ${descriptor.name}`,
    );
  }
  if (transport.headers !== undefined && Object.keys(transport.headers).length > 0) {
    warnings.push(
      "codex mcp add does not accept arbitrary HTTP headers on the command line; configure bearer-token auth or OAuth via `codex mcp login`.",
    );
  }
  return { args, warnings, notes };
}

function isAlreadyExistsFailure(stderr: string, stdout: string): boolean {
  return /already exists/i.test(`${stderr}\n${stdout}`);
}

export interface AdapterSafetyContext {
  readonly getVerifiedHarnesses?: () => readonly HarnessId[];
}

export function createCodexAdapter(
  exec: ExecPort,
  context: AdapterSafetyContext = {},
): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: "codex",
    supportsInteractiveApproval: false,

    async plan(descriptor, options = {}): Promise<RegistrationPlan> {
      validateDescriptor(descriptor);
      const { args, warnings, notes } = buildAddPlan(descriptor, options);
      const safety = evaluateInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const action: PlannedCommand = { kind: "command", command: "codex", args };
      return {
        harness: "codex",
        serverName: descriptor.name,
        actions: [action],
        warnings: [...safety.warnings, ...warnings],
        notes,
        ...(safety.blockedReason === undefined ? {} : { blockedReason: safety.blockedReason }),
      };
    },

    async apply(descriptor, options = {}): Promise<ApplyResult> {
      validateDescriptor(descriptor);
      assertInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const plan = await adapter.plan(descriptor, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const commandAction = plan.actions[0];
      if (commandAction === undefined || commandAction.kind !== "command") {
        throw new RegistrarError("COMMAND_FAILED", "Missing planned codex command.");
      }

      const addTimeoutMs =
        descriptor.transport.kind === "http" ? HTTP_MCP_ADD_TIMEOUT_MS : STDIO_MCP_ADD_TIMEOUT_MS;
      let result = await exec.exec(commandAction.command, commandAction.args, {
        timeoutMs: addTimeoutMs,
      });
      if (result.exitCode !== 0 && isAlreadyExistsFailure(result.stderr, result.stdout)) {
        await exec.exec("codex", ["mcp", "remove", descriptor.name]);
        result = await exec.exec(commandAction.command, commandAction.args, {
          timeoutMs: addTimeoutMs,
        });
      }

      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `codex mcp add failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      return {
        plan,
        applied: true,
        ...(result.stdout.trim() === "" ? {} : { output: result.stdout }),
      };
    },

    async planRemove(name): Promise<RegistrationPlan> {
      validateServerName(name);
      return {
        harness: "codex",
        serverName: name,
        actions: [{ kind: "command", command: "codex", args: ["mcp", "remove", name] }],
        warnings: [],
        notes: [],
      };
    },

    async remove(name, options = {}): Promise<ApplyResult> {
      const plan = await adapter.planRemove(name, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const result = await exec.exec("codex", ["mcp", "remove", name]);
      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `codex mcp remove failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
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
