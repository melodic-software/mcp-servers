# MCP servers glossary

Repository-level terms for `melodic-software/mcp-servers`, following [glossaries](https://github.com/melodic-software/standards/blob/main/standards/engineering/glossaries.md). Organization automation terms live in [automation-glossary.md](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md) and are not duplicated here.

## Terms

### Bounded run

A cloud run restricted to a closed set of server-fixed non-mutating or draft modes: a **read-only run** reports findings without remote mutations (optionally including sandboxed report-only verification), and a **draft pull request run** proposes a change only as a draft.

### Campaign

A parent issue and its direct sub-issues, whose blocked-by edges say what can start next.

### Harness

An AI coding tool or MCP host client that launches registered MCP servers and mediates user approval. Distinct from the organization term [harness](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#harness), an agent CLI runtime that runs a Stage.
