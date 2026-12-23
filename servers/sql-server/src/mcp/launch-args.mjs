import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

const USAGE =
  "usage: sql-server-mcp --config <path> --environment <name> [--environment <name> ...] [--write] [--no-approval] [--state-dir <absolute path>] [--project-dir <absolute path>]";

function parseRawArgs(argv) {
  try {
    return parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        environment: { type: "string", multiple: true },
        write: { type: "boolean" },
        "no-approval": { type: "boolean" },
        "state-dir": { type: "string" },
        "project-dir": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(`${message}\n${USAGE}`);
  }
}

function validateAbsoluteOptional(value, flag) {
  if (value !== undefined && !isAbsolute(value)) {
    throw new UsageError(`${flag} must be an absolute path\n${USAGE}`);
  }
  return value;
}

function validateEnvironments(raw) {
  const environments = raw ?? [];
  if (environments.length === 0 || environments.some((name) => name === "")) {
    throw new UsageError(`--environment is required\n${USAGE}`);
  }
  const repeated = environments.find((name, i) => environments.indexOf(name) !== i);
  if (repeated !== undefined) {
    throw new UsageError(`--environment ${repeated} is given more than once\n${USAGE}`);
  }
  return environments;
}

/**
 * @returns {{
 *   configPath: string,
 *   environments: string[],
 *   write: boolean,
 *   approvalOptOut?: true,
 *   stateDir?: string,
 *   projectDir?: string,
 * }}
 */
export function parseRegistrationArgs(argv) {
  const values = parseRawArgs(argv);
  if (typeof values.config !== "string" || values.config === "") {
    throw new UsageError(`--config is required\n${USAGE}`);
  }
  const environments = validateEnvironments(values.environment);
  const stateDir = validateAbsoluteOptional(values["state-dir"], "--state-dir");
  const projectDir = validateAbsoluteOptional(values["project-dir"], "--project-dir");
  return {
    configPath: values.config,
    environments,
    write: Boolean(values.write),
    ...(values["no-approval"] ? { approvalOptOut: true } : {}),
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(projectDir === undefined ? {} : { projectDir }),
  };
}
