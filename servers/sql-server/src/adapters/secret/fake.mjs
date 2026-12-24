export function createFakeSecretProvider(values = {}) {
  const calls = [];
  return {
    calls,
    async resolve(ref, options = {}) {
      calls.push({ ref, key: options.key });
      const name = Array.isArray(ref.command) ? ref.command.join(" ") : ref.env;
      if (!Object.hasOwn(values, name))
        throw new Error(`the secret ${options.label ?? "reference"} is not set`);
      return values[name];
    },
    describe: (ref) => ({ kind: Array.isArray(ref.command) ? "command" : "env" }),
  };
}
