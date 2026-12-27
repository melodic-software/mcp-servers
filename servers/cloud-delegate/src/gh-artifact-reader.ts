import {
  MAX_ARTIFACT_ZIP_BYTES,
  normalizeSafeZipEntryPath,
  readRunArtifactPayloadText,
} from "./artifact-zip.ts";
import { CloudDelegateError } from "./errors.ts";
import {
  asNumber,
  asString,
  type GhRunner,
  parseExternalJson,
  parsePaginatedArray,
} from "./gh-cli-transport.ts";
import type { ArtifactSummary, GitHubPort } from "./port-types.ts";

export function createGhArtifactReader(
  runner: GhRunner,
): Pick<
  GitHubPort,
  | "listIssueArtifacts"
  | "viewIssueArtifact"
  | "listPrArtifacts"
  | "viewPrArtifact"
  | "listRunArtifacts"
  | "fetchRunArtifactText"
> {
  return {
    async listIssueArtifacts(request) {
      const out = await runner.runGh([
        "issue",
        "artifact",
        "list",
        String(request.issueNumber),
        "-R",
        request.repository,
        "--json",
        "number,name,type,updatedAt",
      ]);
      const arr = parseExternalJson(out, "gh issue artifact list");
      if (!Array.isArray(arr)) return [];
      return arr.map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          kind: "issue" as const,
          id: String(rec.number ?? ""),
          name: asString(rec.name),
          type: asString(rec.type) || undefined,
          updatedAt: asString(rec.updatedAt) || undefined,
        };
      });
    },

    async viewIssueArtifact(request) {
      return runner.runGh([
        "issue",
        "artifact",
        "view",
        String(request.issueNumber),
        String(request.artifactNumber),
        "-R",
        request.repository,
      ]);
    },

    async listPrArtifacts(request) {
      const out = await runner.runGh([
        "pr-artifact",
        "list",
        String(request.prNumber),
        "-R",
        request.repository,
        "--commit",
        "all",
        "--json",
        "number,name,type",
      ]);
      const arr = parseExternalJson(out, "gh pr-artifact list");
      if (!Array.isArray(arr)) return [];
      return arr.map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          kind: "pr" as const,
          id: String(rec.number ?? ""),
          name: asString(rec.name),
          type: asString(rec.type) || undefined,
        };
      });
    },

    async viewPrArtifact(request) {
      return runner.runGh([
        "pr-artifact",
        "view",
        String(request.prNumber),
        String(request.artifactNumber),
        "-R",
        request.repository,
      ]);
    },

    async listRunArtifacts(request): Promise<readonly ArtifactSummary[]> {
      const out = await runner.runGh([
        "api",
        "--paginate",
        "--slurp",
        `/repos/${request.repository}/actions/runs/${request.runId}/artifacts?per_page=100`,
      ]);
      const raw = parsePaginatedArray(out, "artifacts");
      return raw.map((a) => ({
        kind: "run" as const,
        id: String(a.id ?? ""),
        name: asString(a.name),
        sizeInBytes: asNumber(a.size_in_bytes),
        updatedAt: asString(a.updated_at) || undefined,
      }));
    },

    async fetchRunArtifactText(request): Promise<string> {
      if (
        request.entry !== undefined &&
        request.entry.trim() !== "" &&
        normalizeSafeZipEntryPath(request.entry.trim()) === null
      ) {
        throw new CloudDelegateError(
          "USAGE",
          `Invalid artifact entry path "${request.entry}".`,
          "Entry paths must be relative POSIX paths without '..' segments or drive prefixes.",
        );
      }
      const listed = await runner.runGh([
        "api",
        "--paginate",
        "--slurp",
        `/repos/${request.repository}/actions/runs/${request.runId}/artifacts?per_page=100`,
      ]);
      const artifacts = parsePaginatedArray(listed, "artifacts");
      const meta = artifacts.find((item) => asNumber(item.id) === request.artifactId);
      if (meta === undefined) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Artifact ${request.artifactId} was not found on workflow run ${request.runId} (${request.repository}).`,
        );
      }
      const sizeBytes = asNumber(meta.size_in_bytes);
      if (sizeBytes !== undefined && sizeBytes > MAX_ARTIFACT_ZIP_BYTES) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Artifact ${request.artifactId} size (${sizeBytes} bytes) exceeds download cap (${MAX_ARTIFACT_ZIP_BYTES} bytes).`,
          `Download locally via "gh run download ${request.runId} -R ${request.repository}".`,
        );
      }
      const zipBuffer = await runner.runGhBuffer(
        ["api", `/repos/${request.repository}/actions/artifacts/${request.artifactId}/zip`],
        { maxBufferBytes: MAX_ARTIFACT_ZIP_BYTES + 65_536 },
      );
      return readRunArtifactPayloadText({
        bytes: new Uint8Array(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength),
        artifactName: asString(meta.name),
        requestedEntry: request.entry,
      });
    },
  };
}
