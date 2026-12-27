import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { RegistrarError } from "../descriptor.ts";
import type { EnvPort, ExecPort, FsPort } from "../ports.ts";
import {
  claudeCoversCommand,
  claudeDenySetRows,
  claudeRuleCovers,
  claudeSettingsFiles,
  createClaudeCodeAdapter,
} from "./claude-code.ts";

function createMemoryFs(initial: Record<string, string> = {}): FsPort {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    async readFile(path) {
      return files.get(path);
    },
    async writeFileAtomic(path, content) {
      files.set(path, content);
    },
    async removePath(path) {
      return files.delete(path);
    },
  };
}

const noopExec: ExecPort = {
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "" };
  },
};

const fakeEnv: EnvPort = {
  homedir: () => "/virtual/user",
};

describe("claude-code inspection and hardening audit", () => {
  it("reads user, local, and project registrations from .claude.json and .mcp.json", async () => {
    const configDir = "/virtual/claude-cfg";
    const projectDir = "/virtual/project";
    const entry = (tag: string) => ({ type: "stdio", command: `/n/${tag}`, args: [] });

    const fs = createMemoryFs({
      [join(configDir, ".claude.json")]: JSON.stringify({
        mcpServers: { demo: entry("user") },
        projects: {
          [projectDir]: { mcpServers: { demo: entry("local") } },
        },
      }),
      [join(projectDir, ".mcp.json")]: JSON.stringify({
        mcpServers: { demo: entry("project") },
      }),
    });

    const adapter = createClaudeCodeAdapter(noopExec, fs, fakeEnv);
    assert.ok(adapter.inspectRegistrations !== undefined);
    const found = await adapter.inspectRegistrations({
      name: "demo",
      projectDir,
      env: { CLAUDE_CONFIG_DIR: configDir },
    });

    assert.equal(found.configFile, join(configDir, ".claude.json"));
    assert.equal(found.byScope.user?.command, "/n/user");
    assert.equal(found.byScope.local?.command, "/n/local");
    assert.equal(found.byScope.project?.command, "/n/project");
    assert.equal(found.entries.length, 3);
  });

  it("throws INVALID_CONFIG_FILE naming the file when .claude.json or .mcp.json is corrupt JSON", async () => {
    const projectDir = "/virtual/project";
    for (const corruptFile of [
      join("/virtual/user", ".claude.json"),
      join(projectDir, ".mcp.json"),
    ]) {
      const fs = createMemoryFs({ [corruptFile]: "{" });
      const adapter = createClaudeCodeAdapter(noopExec, fs, fakeEnv);
      const inspect = adapter.inspectRegistrations;
      assert.ok(inspect !== undefined);

      await assert.rejects(
        () => inspect({ name: "demo", projectDir, env: {} }),
        (error: unknown) =>
          error instanceof RegistrarError &&
          error.code === "INVALID_CONFIG_FILE" &&
          error.message.includes(corruptFile) &&
          error.message.includes("does not parse as JSON"),
      );
    }
  });

  it("audits Edit and Bash deny-set coverage, managed settings path, and sandbox info", async () => {
    const configDir = "/virtual/claude-cfg";
    const projectDir = "/virtual/project";
    const configFile = "/virtual/etc/server.json";

    const uncoveredFs = createMemoryFs({});
    const uncoveredAdapter = createClaudeCodeAdapter(noopExec, uncoveredFs, fakeEnv);
    assert.ok(uncoveredAdapter.auditHardening !== undefined);
    const uncoveredRows = await uncoveredAdapter.auditHardening({
      paths: [{ kind: "config", path: configFile }],
      configFile,
      projectDir,
      env: { CLAUDE_CONFIG_DIR: configDir },
      platform: "linux",
    });
    assert.ok(uncoveredRows.some((row) => row.item === "deny-set config" && row.status === "WARN"));
    assert.ok(
      uncoveredRows.some((row) => row.item === "deny-set .claude.json" && row.status === "WARN"),
    );
    assert.ok(
      uncoveredRows.some((row) => row.item === "deny-set claude mcp add" && row.status === "WARN"),
    );
    assert.ok(
      uncoveredRows.some(
        (row) => row.item === "claude config" && row.detail === join(configDir, ".claude.json"),
      ),
    );

    const coveredFs = createMemoryFs({
      [join(configDir, "settings.json")]: JSON.stringify({
        permissions: { deny: ["Edit(//**)", "Bash(claude mcp add*)"] },
        sandbox: { enabled: true, allowUnsandboxedCommands: false },
      }),
    });
    const coveredAdapter = createClaudeCodeAdapter(noopExec, coveredFs, fakeEnv);
    const coveredRows = await coveredAdapter.auditHardening?.({
      paths: [{ kind: "config", path: configFile }],
      configFile,
      projectDir,
      env: { CLAUDE_CONFIG_DIR: configDir },
      platform: "linux",
    });
    assert.ok(coveredRows !== undefined);
    assert.equal(
      coveredRows.some((row) => row.status === "WARN" || row.status === "FAIL"),
      false,
    );
    assert.ok(
      coveredRows.some(
        (row) => row.item === "sandbox" && row.detail.includes("on, unsandboxed retry off"),
      ),
    );
  });

  it("matches Claude Code Edit/Bash permission syntax and platform managed-settings paths", () => {
    assert.equal(
      claudeRuleCovers("//virtual/dir/**", "/virtual/dir/audit/x.jsonl", { platform: "linux" }),
      true,
    );
    assert.equal(
      claudeRuleCovers("//c/ProgramData/sql/**", "C:\\ProgramData\\SQL\\config.json", {
        platform: "win32",
        home: "C:\\ProgramData\\demo-home",
      }),
      true,
    );
    assert.equal(claudeCoversCommand("Bash(claude mcp add*)", "claude mcp add-json"), true);
    assert.equal(claudeCoversCommand("Bash(claude mcp add:*)", "claude mcp add-json"), false);

    const linuxFiles = claudeSettingsFiles({
      projectDir: "/virtual/project",
      platform: "linux",
      env: {},
      home: "/virtual/user",
    });
    assert.equal(
      linuxFiles.find((file) => file.scope === "managed")?.file,
      "/etc/claude-code/managed-settings.json",
    );

    const rows = claudeDenySetRows({
      paths: [],
      scopes: [{ scope: "user", settings: {} }],
      configFile: "/virtual/etc/server.json",
      platform: "linux",
      home: "/virtual/user",
    });
    assert.equal(rows.find((row) => row.item === "edit-deny rule to keep")?.status, "INFO");
  });
});
