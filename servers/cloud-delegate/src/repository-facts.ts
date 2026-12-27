import { z } from "zod";

import { describeSchemaIssues } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import { parseExternalJson } from "./gh-cli-transport.ts";
import type { ExecPort } from "./port-types.ts";

export const REPOSITORY_VISIBILITY = Object.freeze({
  public: "public",
  private: "private",
  internal: "internal",
} as const);

export const USAGE_ALLOWANCE = Object.freeze({
  available: "available",
  exhausted: "exhausted",
  unknown: "unknown",
} as const);

const FACTS_SOURCE = "the facts command";

const RepositoryFactsSchema = z.object({
  schemaVersion: z.literal("repository-facts.v1"),
  repository: z.string(),
  visibility: z.enum(REPOSITORY_VISIBILITY),
  changeLimit: z.number().int().nonnegative().nullable(),
  crossRepositoryRead: z.boolean(),
  usageAllowance: z.enum(USAGE_ALLOWANCE),
  changesAllowed: z.boolean().nullable(),
});

export type RepositoryFacts = z.infer<typeof RepositoryFactsSchema>;

function parseRepositoryFacts(raw: string, repository: string): RepositoryFacts {
  const parsed = RepositoryFactsSchema.safeParse(parseExternalJson(raw, FACTS_SOURCE));
  if (!parsed.success) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Unexpected output from ${FACTS_SOURCE}: ${describeSchemaIssues(parsed.error)}`,
    );
  }
  if (parsed.data.repository.toLowerCase() !== repository.toLowerCase()) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Expected facts about ${repository}, but ${FACTS_SOURCE} described another repository.`,
      undefined,
      { cause: parsed.data.repository },
    );
  }
  return parsed.data;
}

/** Error messages reach the caller. Raw command output goes only in the error's `cause`. */
export async function readRepositoryFacts(options: {
  readonly repository: string;
  readonly command: readonly string[] | undefined;
  readonly timeoutMs: number;
  readonly exec: ExecPort;
}): Promise<RepositoryFacts> {
  const [file, ...args] = options.command ?? [];
  if (file === undefined) {
    throw new CloudDelegateError("PRECONDITION_FAILED", "No facts command is configured.");
  }
  const result = await options.exec.execFile(file, [...args, options.repository], {
    timeoutMs: options.timeoutMs,
  });
  if (result.timedOut) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Timed out after ${options.timeoutMs}ms waiting for ${FACTS_SOURCE}.`,
    );
  }
  if (result.exitCode !== 0) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Failed to run ${FACTS_SOURCE}: exit code ${result.exitCode}.`,
      undefined,
      { cause: result.stderr.trim() || undefined },
    );
  }
  return parseRepositoryFacts(result.stdout, options.repository);
}
