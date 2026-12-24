import { principalKey } from "../../kernel/config/merge.mjs";
import { OutcomeError } from "../../kernel/policy/outcomes.mjs";
import { MIN_SUBSTRING_LENGTH } from "../../kernel/policy/redactor.mjs";

const FIELDS = ["user", "password"];

const pointer = (environment, role, field) =>
  `environments.${environment}.${role === "write" ? "write.auth" : "auth"}.${field}`;

function outcomeOf(error, environment) {
  if (error?.name !== "SecretCommandError") return error;
  const timedOut = Boolean(error.timedOut);
  return new OutcomeError(`${environment}: ${error.message}`, {
    code: timedOut ? "timeout" : "auth-failed",
    phase: "secret",
    environment,
    timedOut,
  });
}

export function createSqlLoginIdentity({ secrets, register = () => {}, warn = () => {} }) {
  const warned = new Set();
  return {
    async authFor(environment, auth, { role = "read", signal, server, port } = {}) {
      const resolve = (field) => {
        const at = pointer(environment, role, field);
        const cacheKey = JSON.stringify([
          server?.toLowerCase() ?? null,
          port ?? null,
          principalKey(auth),
          auth[field]?.command ?? null,
          field,
        ]);
        return secrets.resolve(auth[field], { key: at, label: at, signal, cacheKey });
      };
      try {
        const [userName, password] = await Promise.all(FIELDS.map(resolve));
        register(password);
        const at = pointer(environment, role, "password");
        if (
          typeof password === "string" &&
          password.length < MIN_SUBSTRING_LENGTH &&
          !warned.has(at)
        ) {
          warned.add(at);
          warn(
            `sql-server: the password at ${at} is shorter than ${MIN_SUBSTRING_LENGTH} characters, so output masks it only where it appears on its own (a whole message or a whole JSON string)`,
          );
        }
        return { type: "default", options: { userName, password } };
      } catch (error) {
        throw outcomeOf(error, environment);
      }
    },
    principalKey,
    invalidate(environment, auth, { role = "read" } = {}) {
      const commands = FIELDS.filter((field) => Array.isArray(auth?.[field]?.command));
      for (const field of commands) secrets.invalidate?.(pointer(environment, role, field));
      return commands.length > 0;
    },
  };
}
