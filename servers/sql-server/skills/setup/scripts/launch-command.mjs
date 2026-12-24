import { isAbsolute } from "node:path";

import { createSqlServerDescriptor, DEFAULT_ENTRY_PATH } from "#src/descriptor.mjs";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BASH_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
// PowerShell reads a bare comma as the array operator and a leading @ as splatting, so both are quoted there:
// https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing
const POWERSHELL_BARE = /^[A-Za-z0-9_%+=:./-][A-Za-z0-9_@%+=:./-]*$/;
const WINDOWS_PATH = /^[A-Za-z]:\\/;
// PowerShell also reads U+2018 through U+201B as single quotes, so each is doubled like ' is:
// https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_quoting_rules
const POWERSHELL_APOSTROPHES = /['‘’‚‛]/g;
const UNSAFE_CHARACTER = /[\u0000-\u001F\u007F-\u009F‘-‛]/;

/**
 * Validates registration inputs and builds the canonical `@melodic-software/harness-registrar`
 * `ServerDescriptor` via `createSqlServerDescriptor`.
 *
 * @param {{
 *   name?: string,
 *   envNames?: readonly string[],
 *   nodePath?: string,
 *   entryPath?: string,
 *   configPath: string,
 *   stateDir?: string,
 *   projectDir?: string,
 *   environments?: readonly string[],
 *   write?: boolean,
 *   localWriteOnly?: boolean,
 *   approvalOptOut?: boolean,
 * }} input
 * @returns {{ ok: true, descriptor: import('@melodic-software/harness-registrar').ServerDescriptor } | { ok: false, reason: string }}
 */
export function registrationDescriptor({
  name = "sql-server",
  envNames = [],
  nodePath = process.execPath,
  entryPath = DEFAULT_ENTRY_PATH,
  configPath,
  stateDir,
  projectDir,
  environments = [],
  write = false,
  localWriteOnly = false,
  approvalOptOut = false,
}) {
  const refuse = (reason) => ({ ok: false, reason });
  const inputs = [
    ["registration name", name],
    ["nodePath", nodePath],
    ["entryPath", entryPath],
    ["configPath", configPath],
    ...(stateDir === undefined ? [] : [["stateDir", stateDir]]),
    ...(projectDir === undefined ? [] : [["projectDir", projectDir]]),
  ];
  for (const value of environments) inputs.push(["environment name", value]);
  for (const value of envNames) inputs.push(["env name", value]);
  const unsafe = inputs.find(
    ([, value]) => typeof value === "string" && UNSAFE_CHARACTER.test(value),
  );
  if (unsafe !== undefined) {
    return refuse(
      `the ${unsafe[0]} ${JSON.stringify(unsafe[1])} holds a control character or a quote look-alike (U+2018 to U+201B)`,
    );
  }
  if (typeof name !== "string" || name === "" || name.startsWith("-")) {
    return refuse(`the registration name ${JSON.stringify(name)} is empty or starts with -`);
  }
  const badName = envNames.find((envName) => !ENV_NAME.test(envName));
  if (badName !== undefined) {
    return refuse(
      `the env name ${JSON.stringify(badName)} is not a variable name ([A-Za-z_][A-Za-z0-9_]*)`,
    );
  }
  if (approvalOptOut && !write) {
    return refuse("--no-approval needs --write; without write it has nothing to opt out of");
  }
  const pathChecks = [
    ["nodePath", nodePath],
    ["entryPath", entryPath],
    ["configPath", configPath],
    ...(stateDir === undefined ? [] : [["stateDir", stateDir]]),
    ...(projectDir === undefined ? [] : [["projectDir", projectDir]]),
  ];
  for (const [label, path] of pathChecks) {
    if (typeof path !== "string" || !isAbsolute(path)) {
      return refuse(`${label} ${JSON.stringify(path)} is not an absolute path`);
    }
  }
  if (environments.length === 0) return refuse("no environment is given; pass at least one");
  const badEnvironment = environments.find(
    (environment) => environment === "" || environment.startsWith("-"),
  );
  if (badEnvironment !== undefined) {
    return refuse(
      `the environment name ${JSON.stringify(badEnvironment)} is empty or starts with -`,
    );
  }
  const repeated = environments.find((environment, i) => environments.indexOf(environment) !== i);
  if (repeated !== undefined) {
    return refuse(`the environment ${repeated} is given more than once`);
  }

  return {
    ok: true,
    descriptor: createSqlServerDescriptor({
      name,
      command: nodePath,
      entryPath,
      configPath,
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(projectDir === undefined ? {} : { projectDir }),
      environments,
      writeEnabled: write,
      localWriteOnly,
      approvalOptOut,
      envNames,
    }),
  };
}

const quote = (bare, escape) => (text) =>
  bare.test(text) && !text.includes("${") ? text : `'${escape(text)}'`;
const bashQuote = quote(BASH_BARE, (text) => text.replaceAll("'", "'\\''"));
const powershellQuote = quote(POWERSHELL_BARE, (text) =>
  text.replace(POWERSHELL_APOSTROPHES, "$&$&"),
);

/**
 * Formats a command + argv for bash and PowerShell pasting. On win32 a drive path prints with
 * forward slashes, which Git Bash leaves unconverted: https://www.msys2.org/docs/filesystem-paths/
 *
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ platform?: string }} [options]
 * @returns {Array<{ shell: 'bash' | 'powershell', text: string, note?: string }>}
 */
export function printedCommands(command, args, { platform = process.platform } = {}) {
  const tokens = [command, ...args];
  const shown =
    platform === "win32"
      ? tokens.map((arg) => (WINDOWS_PATH.test(arg) ? arg.replaceAll("\\", "/") : arg))
      : tokens;
  const bash = { shell: "bash", text: shown.map(bashQuote).join(" ") };
  if (platform === "win32") {
    bash.note =
      "In Git Bash, prefix the command with MSYS_NO_PATHCONV=1 if an argument still reaches the CLI converted";
  }
  return [bash, { shell: "powershell", text: tokens.map(powershellQuote).join(" ") }];
}

/**
 * Renders a `@melodic-software/harness-registrar` `RegistrationPlan` into human-readable lines.
 *
 * @param {import('@melodic-software/harness-registrar').RegistrationPlan} plan
 * @param {{ platform?: string }} [options]
 * @returns {string}
 */
export function formatRegistrationPlan(plan, { platform = process.platform } = {}) {
  const lines = [`# Plan (${plan.harness}: ${plan.serverName})`];
  if (plan.blockedReason !== undefined) {
    lines.push(`BLOCKED: ${plan.blockedReason}`);
  }
  for (const action of plan.actions) {
    if (action.kind === "command") {
      for (const { shell, text, note } of printedCommands(action.command, action.args, {
        platform,
      })) {
        lines.push(`${shell}: ${text}${note ? `\n  (${note})` : ""}`);
      }
    } else if (action.kind === "write-file") {
      lines.push(`WRITE ${action.path}\n${action.content.trimEnd()}`);
    } else if (action.kind === "remove-path") {
      lines.push(`REMOVE ${action.path}`);
    } else {
      lines.push(action.content.trimEnd());
    }
  }
  for (const warning of plan.warnings) {
    lines.push(`WARNING: ${warning}`);
  }
  for (const note of plan.notes) {
    lines.push(`NOTE: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}
