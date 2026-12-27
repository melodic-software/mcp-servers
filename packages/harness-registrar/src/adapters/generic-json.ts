import {
  type ServerDescriptor,
  type ServerTransport,
  validateDescriptor,
  validateServerName,
} from "../descriptor.ts";
import type {
  ApplyResult,
  HarnessAdapter,
  HarnessId,
  RegisterOptions,
  RegistrationPlan,
} from "../ports.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "../safety.ts";
import { composeWrapper } from "../wrapper.ts";

function toGenericEntry(transport: ServerTransport): Record<string, unknown> {
  if (transport.kind === "stdio") {
    return {
      command: transport.command,
      args: [...transport.args],
      ...(transport.env !== undefined && Object.keys(transport.env).length > 0
        ? { env: { ...transport.env } }
        : {}),
    };
  }
  return {
    url: transport.url,
    ...(transport.headers !== undefined && Object.keys(transport.headers).length > 0
      ? { headers: { ...transport.headers } }
      : {}),
  };
}

export function createGenericJsonAdapter(
  context: { readonly getVerifiedHarnesses?: () => readonly HarnessId[] } = {},
): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: "json",
    supportsInteractiveApproval: false,

    async plan(
      descriptor: ServerDescriptor,
      options: RegisterOptions = {},
    ): Promise<RegistrationPlan> {
      validateDescriptor(descriptor);
      const transport = composeWrapper(descriptor.transport, options.wrapper);
      const safety = evaluateInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const payload = {
        mcpServers: {
          [descriptor.name]: toGenericEntry(transport),
        },
      };
      const content = `${JSON.stringify(payload, null, 2)}\n`;
      return {
        harness: "json",
        serverName: descriptor.name,
        actions: [{ kind: "stdout", content }],
        warnings: [...safety.warnings],
        notes: [],
        ...(safety.blockedReason === undefined ? {} : { blockedReason: safety.blockedReason }),
      };
    },

    async apply(descriptor: ServerDescriptor, options: RegisterOptions = {}): Promise<ApplyResult> {
      validateDescriptor(descriptor);
      assertInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const plan = await adapter.plan(descriptor, options);
      const action = plan.actions[0];
      const output = action?.kind === "stdout" ? action.content : "";
      if (options.dryRun) {
        return { plan, applied: false, output };
      }
      return { plan, applied: true, output };
    },

    async planRemove(name: string): Promise<RegistrationPlan> {
      validateServerName(name);
      return {
        harness: "json",
        serverName: name,
        actions: [],
        warnings: [],
        notes: [
          `Generic JSON harness does not persist registrations on disk; remove "${name}" from your client's mcpServers JSON manually.`,
        ],
      };
    },

    async remove(name: string): Promise<ApplyResult> {
      const plan = await adapter.planRemove(name);
      return { plan, applied: false };
    },
  };

  return adapter;
}
