import { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";

export interface MiroClients {
  api: MiroApi;
  lowLevel: MiroLowlevelApi;
}

export const MISSING_TOKEN_MESSAGE =
  "The MIRO_API_TOKEN environment variable is not set. " +
  "Create a Miro REST API token at https://miro.com/app/settings/user-profile/apps " +
  "and pass MIRO_API_TOKEN in the server environment (or via a secret-injecting wrapper command).";

export function isTokenUnset(token: string | undefined): boolean {
  const value = token?.trim();
  return value === undefined || value.length === 0;
}

function unavailable<T extends object>(): T {
  return new Proxy({} as T, {
    get: () => () => {
      throw new Error(MISSING_TOKEN_MESSAGE);
    },
  });
}

const TOKEN_ENV_VAR = "MIRO_API_TOKEN";

export function createMiroClients(token = process.env[TOKEN_ENV_VAR]): MiroClients {
  if (token === undefined || isTokenUnset(token)) {
    return { api: unavailable<MiroApi>(), lowLevel: unavailable<MiroLowlevelApi>() };
  }
  return { api: new MiroApi(token), lowLevel: new MiroLowlevelApi(token) };
}
