import { createAntigravityAdapter } from "./adapters/antigravity.ts";
import { createClaudeCodeAdapter } from "./adapters/claude-code.ts";
import { createCodexAdapter } from "./adapters/codex.ts";
import { createGenericJsonAdapter } from "./adapters/generic-json.ts";
import { RegistrarError, type ServerDescriptor } from "./descriptor.ts";
import { createNodePorts } from "./node-ports.ts";
import type {
  AdapterPorts,
  ApplyResult,
  HarnessAdapter,
  HarnessId,
  RegisterOptions,
  RegistrationPlan,
  RemoveOptions,
} from "./ports.ts";

export interface Registrar {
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

export function createRegistrar(ports: Partial<AdapterPorts> = {}): Registrar {
  const defaults = createNodePorts();
  const resolved: AdapterPorts = {
    exec: ports.exec ?? defaults.exec,
    fs: ports.fs ?? defaults.fs,
    env: ports.env ?? defaults.env,
  };

  const adapters = new Map<HarnessId, HarnessAdapter>([
    ["claude-code", createClaudeCodeAdapter(resolved.exec)],
    ["codex", createCodexAdapter(resolved.exec)],
    ["antigravity", createAntigravityAdapter(resolved.fs, resolved.env)],
    ["json", createGenericJsonAdapter()],
  ]);

  function getAdapter(harness: HarnessId): HarnessAdapter {
    const adapter = adapters.get(harness);
    if (adapter === undefined) {
      throw new RegistrarError("UNKNOWN_HARNESS", `Unknown harness: ${String(harness)}`);
    }
    return adapter;
  }

  return {
    getAdapter,
    plan: (harness, descriptor, options) => getAdapter(harness).plan(descriptor, options),
    apply: (harness, descriptor, options) => getAdapter(harness).apply(descriptor, options),
    planRemove: (harness, name, options) => getAdapter(harness).planRemove(name, options),
    remove: (harness, name, options) => getAdapter(harness).remove(name, options),
  };
}
