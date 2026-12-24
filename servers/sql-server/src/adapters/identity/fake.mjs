import { principalKey } from "../../kernel/config/merge.mjs";

export function createFakeIdentity(
  authentication = { type: "default", options: { userName: "fake", password: "fake" } },
  { hang = false, fail } = {},
) {
  const calls = [];
  return {
    calls,
    async authFor(environment, auth) {
      calls.push(auth);
      if (hang) return new Promise(() => {});
      if (fail) throw fail;
      return typeof authentication === "function"
        ? authentication(environment, auth)
        : authentication;
    },
    principalKey,
  };
}
