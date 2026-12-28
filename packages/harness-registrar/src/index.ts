export { createAntigravityAdapter } from "./adapters/antigravity.ts";
export {
  type ClaudeLoadedSettingsScope,
  type ClaudeSettingsFileRef,
  claudeConfigFile,
  claudeCoversCommand,
  claudeDenySetRows,
  claudeRuleCovers,
  claudeSettingsFiles,
  createClaudeCodeAdapter,
} from "./adapters/claude-code.ts";
export { type AdapterSafetyContext, createCodexAdapter } from "./adapters/codex.ts";
export { createGenericJsonAdapter } from "./adapters/generic-json.ts";
export { type CliIo, runCli } from "./cli.ts";
export {
  type BuiltinHttpDescriptorOptions,
  type BuiltinStdioDescriptorOptions,
  createHttpDescriptor,
  createStdioDescriptor,
  type HttpTransport,
  parseServerDescriptor,
  RegistrarError,
  type RegistrarErrorCode,
  type ServerCapabilities,
  type ServerDescriptor,
  type ServerTransport,
  type StdioTransport,
  UNVERIFIED_WRITE_HARNESS,
  UNVERIFIED_WRITE_SERVER,
  USER_INTERACTION_META_KEY,
  validateDescriptor,
  validateServerName,
  type WriteSafetyErrorCode,
} from "./descriptor.ts";
export {
  type CreateNodePortsOptions,
  createNodeExecPort,
  createNodePorts,
  DEFAULT_EXEC_TIMEOUT_MS,
  HTTP_MCP_ADD_TIMEOUT_MS,
  nodeEnvPort,
  nodeExecPort,
  nodeFsPort,
  STDIO_MCP_ADD_TIMEOUT_MS,
} from "./node-ports.ts";
export {
  type AdapterPorts,
  type AntigravityMode,
  type ApplyResult,
  type AuditHardeningOptions,
  type BuiltinHarnessId,
  type EnvPort,
  type ExecOptions,
  type ExecPort,
  type ExecResult,
  type FsPort,
  HARNESS_IDS,
  type HardeningAuditRow,
  type HardeningRowStatus,
  type HarnessAdapter,
  type HarnessId,
  type InspectRegistrationsOptions,
  type PlanAction,
  type PlannedCommand,
  type PlannedFileWrite,
  type PlannedPathRemove,
  type PlannedStdout,
  type ProtectedPath,
  type RegisterOptions,
  type RegistrationInspection,
  type RegistrationPlan,
  type RegistrationScope,
  type RemoveOptions,
  type StoredRegistrationEntry,
} from "./ports.ts";
export {
  type CreateRegistrarOptions,
  createRegistrar,
  type Registrar,
} from "./registrar.ts";
export {
  assertInteractiveApprovalSafety,
  evaluateInteractiveApprovalSafety,
  isVerifiedHarness,
  type SafetyEvaluation,
} from "./safety.ts";
export { composeWrapper } from "./wrapper.ts";
