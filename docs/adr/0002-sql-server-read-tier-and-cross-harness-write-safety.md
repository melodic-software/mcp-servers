# Enforce SQL Server read-only access through database login grants

Agents need to run ad-hoc diagnostic queries against shared SQL Server and Azure SQL databases without modifying data. Rather than trusting application-layer SQL filtering, the server relies on a least-privilege database principal with read grants only as its security boundary. The database engine enforces those grants regardless of what T-SQL arrives, closing parser evasion and side-effect bypasses that application checks cannot reliably stop. Our statement reject list remains in place only as an early heuristic, never as the read-only guarantee.

## Considered options

- **Static T-SQL parsing or rolled-back transactions as the read guarantee:** a prior server relying on them suffered multiple read-only bypasses because parsers and rollbacks cannot block every side effect.
- **Microsoft Data API builder (DAB) SQL MCP Server:** exposes curated CRUD over pre-declared entities rather than ad-hoc diagnostic T-SQL across arbitrary schemas and system catalogs, and requires maintaining entity configuration for every exposed object.

## Consequences

- A registration configured with a login that can write is not read-only, regardless of statement filtering; operators must provision and verify least-privilege read principals.
- Remote write-tier approval enforcement is governed separately by [ADR 0003](0003-fail-closed-remote-writes-without-verified-harness-approval.md).
