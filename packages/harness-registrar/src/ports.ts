import type { ServerDescriptor } from "./descriptor.ts";

export type HarnessId = "claude-code" | "codex" | "antigravity" | "json";

export const HARNESS_IDS: readonly HarnessId[] = Object.freeze([
  "claude-code",
  "codex",
  "antigravity",
  "json",
]);

export type RegistrationScope = "user" | "project" | "local";

export type AntigravityMode = "global" | "plugin";

export interface RegisterOptions {
  readonly scope?: RegistrationScope;
  readonly mode?: AntigravityMode;
  readonly wrapper?: readonly string[];
  readonly dryRun?: boolean;
  readonly unsafeAllowUnverifiedWrite?: boolean;
  readonly configPath?: string;
  readonly pluginDir?: string;
  readonly disabled?: boolean;
}

export interface RemoveOptions {
  readonly scope?: RegistrationScope;
  readonly mode?: AntigravityMode;
  readonly dryRun?: boolean;
  readonly configPath?: string;
  readonly pluginDir?: string;
}

export interface PlannedCommand {
  readonly kind: "command";
  readonly command: string;
  readonly args: readonly string[];
}

export interface PlannedFileWrite {
  readonly kind: "write-file";
  readonly path: string;
  readonly content: string;
}

export interface PlannedPathRemove {
  readonly kind: "remove-path";
  readonly path: string;
}

export interface PlannedStdout {
  readonly kind: "stdout";
  readonly content: string;
}

export type PlanAction = PlannedCommand | PlannedFileWrite | PlannedPathRemove | PlannedStdout;

export interface RegistrationPlan {
  readonly harness: HarnessId;
  readonly serverName: string;
  readonly actions: readonly PlanAction[];
  readonly warnings: readonly string[];
  readonly notes: readonly string[];
  readonly blockedReason?: string;
}

export interface ApplyResult {
  readonly plan: RegistrationPlan;
  readonly applied: boolean;
  readonly output?: string;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly supportsInteractiveApproval: boolean;
  plan(descriptor: ServerDescriptor, options?: RegisterOptions): Promise<RegistrationPlan>;
  apply(descriptor: ServerDescriptor, options?: RegisterOptions): Promise<ApplyResult>;
  planRemove(name: string, options?: RemoveOptions): Promise<RegistrationPlan>;
  remove(name: string, options?: RemoveOptions): Promise<ApplyResult>;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecPort {
  exec(command: string, args: readonly string[]): Promise<ExecResult>;
}

export interface FsPort {
  readFile(path: string): Promise<string | undefined>;
  writeFileAtomic(path: string, content: string): Promise<void>;
  removePath(path: string): Promise<boolean>;
}

export interface EnvPort {
  homedir(): string;
}

export interface AdapterPorts {
  readonly exec: ExecPort;
  readonly fs: FsPort;
  readonly env: EnvPort;
}
