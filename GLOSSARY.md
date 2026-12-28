# MCP servers glossary

Repository-level terms for `melodic-software/mcp-servers`, following [glossaries](https://github.com/melodic-software/standards/blob/main/standards/engineering/glossaries.md). Organization automation terms live in [automation-glossary.md](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md) and are not duplicated here.

## Terms

### Allowlist

An explicit, fail-closed list of permitted targets (repositories, workflows, hosts, environments, or databases) configured outside the repository; anything not listed is refused before execution.

### Bounded run

A cloud run whose mode comes from a closed set of server-fixed non-mutating or draft constants, so neither the caller nor the configuration can supply arbitrary modes. A **read-only run** reports findings and changes nothing; when the operator explicitly opts in to a fixed report-only **verify** mode (`readonlyRun.verifyMode`), the caller may request sandboxed test execution that still returns only artifacts and makes no remote mutations. A **draft pull request run** proposes a change as a draft. The operator's workflow enforces the mode.

### Campaign

A parent issue and its direct sub-issues, whose blocked-by edges say what can start next.

### Descriptor

A specification of how a harness connects to an MCP server, whether it requires per-call approval (`requiresInteractiveApproval`), and whether its protected tools emit the metadata that requests it (`emitsUserInteractionMeta`).

### Harness

An AI coding tool or MCP host client (`claude-code`, `codex`, `antigravity`, or generic `json`) that launches registered MCP servers and mediates user approval.

### Port

An injectable boundary interface (`ExecPort`, `FsPort`, `EnvPort`, `GitHubPort`, `ConsolePort`) separating pure domain logic from process execution, filesystem I/O, environment reads, and network transports.

### Registration

A configured server entry installed into a **Harness** with a fixed target scope and write posture, distinct from the server binary itself.

### Skill

An instruction-only Markdown bundle served as read-only `skill://` resources and under the SEP-2640 (`io.modelcontextprotocol/skills`) extension, with zero executable code served over MCP.

### Target

A named destination governed by an **Allowlist** — a remote host in `host-inspect`, a repository in `cloud-delegate`, or a database environment in `sql-server`.

### Wrapper

An external command prefix (such as a secret-injecting launcher) composed ahead of a server's launch command during registration so credentials never sit in plaintext harness config files.
