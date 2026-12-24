import { readFileSync } from "node:fs";

import { ConfigError, createConfigParser } from "#src/kernel/config/model.mjs";

export const schema = JSON.parse(
  readFileSync(new URL(import.meta.resolve("#schemas/config.v1.schema.json")), "utf8"),
);
export const parse = createConfigParser(schema);

export const problemOf = (config) => {
  try {
    parse(structuredClone(config));
    return undefined;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.message;
  }
};
