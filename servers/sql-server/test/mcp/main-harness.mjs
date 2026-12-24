import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { createFakeConfigSource } from "../../src/adapters/config/fake.mjs";
import { createFakeDriver } from "../../src/adapters/driver/fake.mjs";
import { main } from "../../src/main.mjs";
import { rpcClient } from "../support/json-rpc-client.mjs";

export const ENV = {
  R_USER: "reader",
  R_PASSWORD: "reader-password",
  W_USER: "writer",
  W_PASSWORD: "writer-password",
};
export const READER = {
  type: "sql-login",
  user: { env: "R_USER" },
  password: { env: "R_PASSWORD" },
};
export const WRITER = {
  type: "sql-login",
  user: { env: "W_USER" },
  password: { env: "W_PASSWORD" },
};

export const code = (result) => (result.isError ? result.structuredContent.code : "ok");

export function startMain({
  config,
  configPath,
  projectDir,
  environments = ["alpha", "beta"],
  flags = [],
}) {
  const fake = createFakeDriver({ answer: (_sql, { batch }) => (batch ? undefined : [{ n: 1 }]) });
  const source = createFakeConfigSource(config, { path: configPath });
  const { input, output, call } = rpcClient();
  const stderr = new PassThrough();
  stderr.resume();
  const argv = [
    "--config",
    source.path,
    ...environments.flatMap((name) => ["--environment", name]),
    ...flags,
  ];
  const running = main({
    argv,
    configSource: source,
    driver: fake,
    clock: createFakeClock(),
    env: ENV,
    input,
    output,
    stderr,
    projectDir,
    ownerOnly: { protectDirectory: async () => {}, protectFile: async () => {} },
  });
  return {
    fake,
    source,
    call,
    statements: () =>
      fake.log.filter(({ event, batch }) => event === "request" && !batch).map(({ sql }) => sql),
    listed: async () =>
      JSON.parse((await call("describe_environments")).content[0].text).environments.map(
        ({ environment }) => environment,
      ),
    stop: async () => {
      input.end();
      assert.equal(await running, 0);
    },
  };
}
