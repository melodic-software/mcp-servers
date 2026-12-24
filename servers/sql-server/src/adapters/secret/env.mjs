const UNEXPANDED = /^\$\{[^}]*\}$/u;

export const createEnvSecretProvider = (env = process.env) => ({
  async resolve(ref) {
    const name = ref.env;
    const value = env[name];
    if (typeof value !== "string" || value === "" || UNEXPANDED.test(value)) {
      throw new Error(`variable ${name} is not set in the server environment`);
    }
    return value;
  },
  describe: (ref) => ({ kind: "env", variable: ref.env }),
});
