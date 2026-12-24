import { principalKey } from "../../kernel/config/merge.mjs";

async function defaultAzureCredential(clientId, tenantId) {
  let identity;
  try {
    identity = await import("@azure/identity");
  } catch (error) {
    throw new Error(
      `cannot load @azure/identity; install @melodic-software/sql-server-mcp with its dependencies: ${error.message}`,
    );
  }
  const options = {
    ...(clientId === undefined ? {} : { managedIdentityClientId: clientId }),
    ...(tenantId === undefined ? {} : { tenantId }),
  };
  return new identity.DefaultAzureCredential(
    Object.keys(options).length === 0 ? undefined : options,
  );
}

export function createEntraDefaultIdentity({ createCredential = defaultAzureCredential } = {}) {
  const credentials = new Map();
  return {
    async authFor(_environment, auth) {
      const key = principalKey(auth);
      let credential = credentials.get(key);
      if (credential === undefined) {
        credential = Promise.resolve()
          .then(() => createCredential(auth.clientId, auth.tenantId))
          .catch((error) => {
            credentials.delete(key);
            throw error;
          });
        credentials.set(key, credential);
      }
      return { type: "token-credential", options: { credential: await credential } };
    },
    principalKey,
    invalidate: () => false,
  };
}
