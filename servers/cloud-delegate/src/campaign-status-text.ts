import {
  type BlockReason,
  type CampaignEntry,
  type CampaignStatus,
  formatIssueRef,
  type InFlightReason,
} from "./campaign-status.ts";

const TERMINAL_CONTROL_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/gu;

function toOneLine(text: string): string {
  return text.replace(TERMINAL_CONTROL_CHARACTERS, " ");
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describeBlockReason(reason: BlockReason): string {
  switch (reason.code) {
    case "OPEN_DEPENDENCY":
      return `waits for ${reason.issues.join(", ")}`;
    case "DEPENDENCY_CYCLE":
      return `dependency cycle: ${reason.issues.join(", ")}`;
    case "UNREADABLE_DEPENDENCY":
      return `waits for ${countOf(reason.count, "issue")} that cannot be read`;
    case "REPOSITORY_NOT_ALLOWLISTED":
      return "its repository is not in the allowlist";
  }
}

function describeInFlightReason(reason: InFlightReason): readonly string[] {
  switch (reason.code) {
    case "OPEN_PULL_REQUEST":
      return reason.urls.map((url) => `open pull request ${url}`);
    case "UNREADABLE_PULL_REQUEST":
      return [`${countOf(reason.count, "linked pull request")} cannot be read`];
    case "ACTIVE_RUN":
      return reason.runs.map((run) => `active run ${run.url}`);
    case "EXCLUSION_LABEL":
      return reason.labels.map((label) => `label ${label}`);
  }
}

function formatGroup<T extends CampaignEntry>(
  heading: string,
  issues: readonly T[],
  describe: (issue: T) => readonly string[] = () => [],
): string {
  const lines = issues.flatMap((issue) => [
    `  ${formatIssueRef(issue)} ${toOneLine(issue.title)}`,
    ...describe(issue).map((detail) => `    ${toOneLine(detail)}`),
  ]);
  return [`${heading} (${issues.length})`, ...lines].join("\n");
}

function formatWarnings(status: CampaignStatus): readonly string[] {
  const { unreadableSubIssueCount: hidden, unattributedRuns } = status;
  const warnings = [
    ...(hidden === 0 ? [] : [`${countOf(hidden, "sub-issue")} cannot be read`]),
    ...unattributedRuns.map(
      (run) => `active run without a known issue: ${toOneLine(run.title)} ${toOneLine(run.url)}`,
    ),
  ];
  return warnings.length === 0
    ? []
    : [["Warnings", ...warnings.map((warning) => `  ${warning}`)].join("\n")];
}

export function formatCampaignStatus(status: CampaignStatus): string {
  const { parent } = status;
  const sections = [
    `${formatIssueRef(parent)} ${toOneLine(parent.title)} (${parent.state})`,
    formatGroup("Ready to start", status.readyToStart),
    formatGroup("Blocked", status.blocked, (issue) => issue.reasons.map(describeBlockReason)),
    formatGroup("In flight", status.inFlight, (issue) => [
      ...issue.reasons.flatMap(describeInFlightReason),
      ...issue.blockedBy.map(describeBlockReason),
    ]),
    formatGroup("Done", status.done),
    ...formatWarnings(status),
  ];
  return `${sections.join("\n\n")}\n`;
}
