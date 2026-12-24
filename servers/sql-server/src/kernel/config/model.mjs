import { compileSchema } from "./schema-validate.mjs";
import { validateSemantics } from "./semantics.mjs";

const SCHEMA_VERSION = 1;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

const PASSWORD_KEY = /^(password|passwd|pwd)$/i;
const CONNECTION_STRING_KEY = /^(connection_?string|conn_?str)$/i;
const PASSWORD_PAIR = /(^|[;\s])(password|passwd|pwd)\s*=/i;
const CONNECTION_STRING_PAIR =
  /(^|;)\s*(server|data source|addr|address|network address|initial catalog|database|user id|uid|authentication)\s*=/i;
const CONNECTION_URL = /^(jdbc:)?(sqlserver|mssql):\/\//i;
const PASSWORD_FLAG =
  /^(?:(?:--?|\/)(?:[\w-]*(?:password|passwd|pwd|passphrase)|(?:[\w-]*[-_])?pass)(?:[=:]|$)|-p[=:])/i;
// sqlcmd, bcp and osql take -P attached or as the next element: https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-utility
// MySQL and MariaDB clients take -p attached only: https://dev.mysql.com/doc/refman/8.4/en/connection-options.html#option_general_password
const SHORT_PASSWORD_FLAGS = new Map([
  ...["sqlcmd", "bcp", "osql"].map((name) => [name, { flag: "-P", next: true }]),
  ...[
    "mysql",
    "mysqldump",
    "mysqladmin",
    "mysqlsh",
    "mysqlimport",
    "mysqlcheck",
    "mariadb",
    "mariadb-dump",
    "mariadb-admin",
  ].map((name) => [name, { flag: "-p", next: false }]),
]);
const SECRET_LOCATION = /^(?:env|file):./;

const programOf = (path) =>
  typeof path === "string"
    ? (path.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|sh|bat)$/i, "").toLowerCase()
    : "";

function nextPasswordArg(argv, i, short, isNamed) {
  const element = argv[i];
  if (!(short?.next ?? true) && (!isNamed || element === "--password")) return undefined;
  const next = argv[i + 1];
  if (
    typeof next !== "string" ||
    next.startsWith("-") ||
    (element.startsWith("/") && next.startsWith("/"))
  )
    return undefined;
  return SECRET_LOCATION.test(next) ? undefined : i + 1;
}

function passwordFlagAt(argv, i, short) {
  const element = argv[i];
  if (i === 0 || typeof element !== "string") return undefined;
  const named = PASSWORD_FLAG.exec(element);
  const flag =
    named ?? (short !== undefined && element.startsWith(short.flag) ? [short.flag] : null);
  if (flag === null) return undefined;
  const attached = element.slice(flag[0].length);
  if (attached !== "" || /[=:]$/.test(flag[0])) {
    return SECRET_LOCATION.test(attached.replace(/^[=:]/, "")) ? undefined : i;
  }
  return nextPasswordArg(argv, i, short, named !== null);
}

/**
 * Each argv index past the program holding a password-flag value: the flag's own element (after
 * `=` or `:`, or attached to a client's short flag), or the next element when one follows that
 * does not start with `-` (nor, after a `/` flag, with `/`), except after a prompting client's
 * bare `-p` or `--password`. A value shaped env:NAME or file:PATH names a location and passes.
 */
const passwordFlagsIn = (argv) => {
  const short = SHORT_PASSWORD_FLAGS.get(programOf(argv[0]));
  const indices = [];
  for (let i = 0; i < argv.length; i += 1) {
    const found = passwordFlagAt(argv, i, short);
    if (found !== undefined) indices.push(found);
  }
  return indices;
};

function refuseLiteralArray(node, path) {
  if (path.endsWith("/command")) {
    const [at] = passwordFlagsIn(node);
    if (at !== undefined)
      throw new ConfigError(
        `${path}/${at}: holds a literal password; name where the helper finds it, never the value`,
      );
  }
  for (let i = 0; i < node.length; i += 1) refuseLiterals(node[i], `${path}/${i}`);
}

function refuseLiteralString(node, path) {
  if (PASSWORD_PAIR.test(node))
    throw new ConfigError(
      `${path}: holds a literal password; name an environment variable instead`,
    );
  if (CONNECTION_STRING_PAIR.test(node) || CONNECTION_URL.test(node)) {
    throw new ConfigError(
      `${path}: holds a literal connection string; give server, port and databases as separate properties`,
    );
  }
}

function refuseLiteralObject(node, path) {
  for (const [key, value] of Object.entries(node)) {
    const at = `${path}/${key}`;
    if (
      PASSWORD_KEY.test(key) &&
      (typeof value !== "object" || value === null || Array.isArray(value))
    ) {
      throw new ConfigError(`${at}: holds a literal password; use { "env": "<VARIABLE>" }`);
    }
    if (CONNECTION_STRING_KEY.test(key)) {
      throw new ConfigError(
        `${at}: a literal connection string is not allowed; give server, port and databases as separate properties`,
      );
    }
    refuseLiterals(value, at);
  }
}

function refuseLiterals(node, path) {
  if (Array.isArray(node)) {
    refuseLiteralArray(node, path);
    return;
  }
  if (typeof node === "string") {
    refuseLiteralString(node, path);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  refuseLiteralObject(node, path);
}

/** @param {object} schema The parsed config.v1.schema.json. */
export function createConfigParser(schema) {
  const validateV1 = compileSchema(schema);
  return (config) => {
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      throw new ConfigError("the config must be a JSON object");
    }
    if (!Object.hasOwn(config, "schemaVersion")) throw new ConfigError("missing schemaVersion");
    if (config.schemaVersion !== SCHEMA_VERSION) {
      throw new ConfigError(
        `unsupported schemaVersion; this server reads schemaVersion ${SCHEMA_VERSION}`,
      );
    }
    refuseLiterals(config, "");
    const errors = validateV1(config);
    if (errors.length)
      throw new ConfigError(
        `the config does not match config.v1.schema.json:\n${errors.join("\n")}`,
      );
    const broken = validateSemantics(config);
    if (broken.length)
      throw new ConfigError(`the config breaks a rule across its keys:\n${broken.join("\n")}`);
    return config;
  };
}

/**
 * Config file text to a value: a leading UTF-8 byte order mark is dropped, and CRLF
 * line ends parse as LF ones do. A parse failure never quotes the text.
 *
 * @param {string} text
 * @param {string} source How the error names the file.
 */
export function parseConfigText(text, source) {
  try {
    return JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`cannot parse ${source}: it is not valid JSON`);
  }
}
