import { createAntigravityAdapter } from "./adapters/antigravity.ts";
import { createClaudeCodeAdapter } from "./adapters/claude-code.ts";
import { createCodexAdapter } from "./adapters/codex.ts";
import { createGenericJsonAdapter } from "./adapters/generic-json.ts";
import { RegistrarError, type ServerDescriptor, validateDescriptor } from "./descriptor.ts";
import { createNodePorts } from "./node-ports.ts";
import type {
  AdapterPorts,
  ApplyResult,
  EnvPort,
  ExecPort,
  FsPort,
  HarnessAdapter,
  HarnessId,
  RegisterOptions,
  RegistrationPlan,
  RemoveOptions,
} from "./ports.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "./safety.ts";

export interface CreateRegistrarOptions {
  readonly ports?: Partial<AdapterPorts>;
  readonly adapters?: readonly HarnessAdapter[];
  readonly replaceBuiltinAdapters?: boolean;
  readonly exec?: ExecPort;
  readonly fs?: FsPort;
  readonly env?: EnvPort;
}

export interface Registrar {
  listAdapters(): readonly HarnessAdapter[];
  getAdapter(harness: HarnessId): HarnessAdapter;
  plan(
    harness: HarnessId,
    descriptor: ServerDescriptor,
    options?: RegisterOptions,
  ): Promise<RegistrationPlan>;
  apply(
    harness: HarnessId,
    descriptor: ServerDescriptor,
    options?: RegisterOptions,
  ): Promise<ApplyResult>;
  planRemove(harness: HarnessId, name: string, options?: RemoveOptions): Promise<RegistrationPlan>;
  remove(harness: HarnessId, name: string, options?: RemoveOptions): Promise<ApplyResult>;
}

export function createRegistrar(options: CreateRegistrarOptions = {}): Registrar {
  const defaults = createNodePorts();
  const resolved: AdapterPorts = {
    exec: options.ports?.exec ?? options.exec ?? defaults.exec,
    fs: options.ports?.fs ?? options.fs ?? defaults.fs,
    env: options.ports?.env ?? options.env ?? defaults.env,
  };

  const adapters = new Map<HarnessId, HarnessAdapter>();
  const getVerifiedHarnesses = (): readonly HarnessId[] =>
    [...adapters.values()]
      .filter((adapter) => adapter.supportsInteractiveApproval)
      .map((adapter) => adapter.id);

  if (!options.replaceBuiltinAdapters) {
    adapters.set("claude-code", createClaudeCodeAdapter(resolved.exec, resolved.fs, resolved.env));
    adapters.set("codex", createCodexAdapter(resolved.exec, { getVerifiedHarnesses }));
    adapters.set(
      "antigravity",
      createAntigravityAdapter(resolved.fs, resolved.env, { getVerifiedHarnesses }),
    );
    adapters.set("json", createGenericJsonAdapter({ getVerifiedHarnesses }));
  }

  for (const adapter of options.adapters ?? []) {
    adapters.set(adapter.id, adapter);
  }

  function getAdapter(harness: HarnessId): HarnessAdapter {
    const adapter = adapters.get(harness);
    if (adapter === undefined) {
      throw new RegistrarError("UNKNOWN_HARNESS", `Unknown harness: ${String(harness)}`);
    }
    return adapter;
  }

  return {
    listAdapters: () => [...adapters.values()],
    getAdapter,
    async plan(harness, descriptor, planOptions) {
      const adapter = getAdapter(harness);
      validateDescriptor(descriptor);
      const plan = await adapter.plan(descriptor, planOptions);
      const safety = evaluateInteractiveApprovalSafety(
        descriptor,
        adapter,
        planOptions,
        getVerifiedHarnesses(),
      );
      const blockedReason = plan.blockedReason ?? safety.blockedReason;
      const warnings =
        plan.warnings.length === 0 && safety.warnings.length > 0
          ? [...safety.warnings]
          : plan.warnings;
      return {
        ...plan,
        warnings,
        ...(blockedReason === undefined ? {} : { blockedReason }),
      };
    },
    async apply(harness, descriptor, applyOptions) {
      const adapter = getAdapter(harness);
      validateDescriptor(descriptor);
      assertInteractiveApprovalSafety(descriptor, adapter, applyOptions, getVerifiedHarnesses());
      return adapter.apply(descriptor, applyOptions);
    },
    planRemove: (harness, name, removeOptions) =>
      getAdapter(harness).planRemove(name, removeOptions),
    remove: (harness, name, removeOptions) => getAdapter(harness).remove(name, removeOptions),
  };
}
