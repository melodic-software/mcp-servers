import type { ExecPort } from "../port-types.ts";
import type { RepositoryFacts } from "../repository-facts.ts";
import { TEST_REPOSITORY } from "./config.ts";

export const PUBLIC_FACTS: RepositoryFacts = {
  schemaVersion: "repository-facts.v1",
  repository: TEST_REPOSITORY,
  visibility: "public",
  changeLimit: null,
  crossRepositoryRead: true,
  usageAllowance: "available",
  changesAllowed: true,
};

type ExecResult = Awaited<ReturnType<ExecPort["execFile"]>>;

export function createFactsExec(result: Partial<ExecResult> = {}) {
  const calls: { readonly file: string; readonly args: readonly string[] }[] = [];
  const exec: ExecPort = {
    async execFile(file, args) {
      calls.push({ file, args });
      return { stdout: JSON.stringify(PUBLIC_FACTS), stderr: "", exitCode: 0, ...result };
    },
  };
  return { exec, calls };
}
