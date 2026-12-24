import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

import { systemClock } from "../../src/adapters/clock/system.mjs";
import { resolveStateDir } from "../../src/adapters/config/file.mjs";
import { createFakeDriver } from "../../src/adapters/driver/fake.mjs";
import { main } from "../../src/main.mjs";
import { until } from "./stack.mjs";

const SENTINEL = "sentinel-7c-cache-e4a1";
const dir = mkdtempSync(join(tmpdir(), "sql-server-cache-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "sql-server-cache-project-"));
const xdgDir = mkdtempSync(join(tmpdir(), "sql-server-cache-xdg-"));
const defaultAppStateDir = join(xdgDir, "sql-server-mcp");
after(() => {
  for (const path of [dir, projectDir, xdgDir]) rmSync(path, { recursive: true, force: true });
});

const MODE_FILE = join(dir, "mode");
const HELPER = [
  process.execPath,
  "-e",
  "const m=require('fs').readFileSync(process.argv[1],'utf8');if(m==='soft')process.exitCode=75;else if(m==='hard')process.exitCode=1;else process.stdout.write(process.env.TEST_SECRET)",
  MODE_FILE,
];

function configFile(password, server) {
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      environments: {
        alpha: {
          server,
          databases: ["app"],
          auth: { type: "sql-login", user: { env: "TEST_USER" }, password },
        },
      },
    }),
  );
  return path;
}

const REFUSED = { kind: "login", number: 18456, message: "Login failed for user 'reader'." };

/**
 * One server process lifetime: one query on alpha, with the helper in the given mode.
 * `xdg: null` omits XDG_STATE_HOME/HOME/LOCALAPPDATA so no default state dir resolves;
 * `argDir` passes an explicit `--state-dir` launch argument.
 */
async function run(
  mode,
  {
    xdg = xdgDir,
    cache = true,
    argDir,
    method = "tools/call",
    server = "alpha.example.test",
    refuse = false,
    secret = SENTINEL,
  } = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  output.on("data", (chunk) => {
    out += chunk;
  });
  stderr.on("data", (chunk) => {
    err += chunk;
  });
  writeFileSync(MODE_FILE, mode);
  const password = {
    command: HELPER,
    allowedEnv: ["TEST_SECRET"],
    ...(cache ? { cacheLastKnownGood: true } : {}),
  };
  const signedIn = [];
  const driver = createFakeDriver({
    connectError: (_attempt, target) => {
      signedIn.push(target.authentication.options.password);
      return refuse ? REFUSED : undefined;
    },
  });
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEST_USER: "reader",
    TEST_SECRET: secret,
    ...(xdg === null ? {} : { XDG_STATE_HOME: xdg, LOCALAPPDATA: xdg }),
  };
  const argv = [
    "--config",
    configFile(password, server),
    "--environment",
    "alpha",
    ...(argDir === undefined ? [] : ["--state-dir", argDir]),
  ];
  const running = main({
    argv,
    input,
    output,
    stderr,
    projectDir,
    driver,
    clock: systemClock,
    env,
  });
  const params =
    method === "tools/call"
      ? { name: "query", arguments: { environment: "alpha", sql: "SELECT 1 AS one" } }
      : {};
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  await until(() => out.includes("\n"), "the call to answer", 20_000);
  input.end();
  assert.equal(await running, 0);
  return { result: JSON.parse(out).result, err, signedIn };
}

describe("resolveStateDir cross-platform defaults", () => {
  it("uses --state-dir over environment defaults", () => {
    assert.equal(
      resolveStateDir({
        stateDir: "/var/state/custom",
        env: { XDG_STATE_HOME: "/var/xdg", HOME: "/var/home" },
        platform: "linux",
      }),
      "/var/state/custom",
    );
  });

  it("uses XDG_STATE_HOME then HOME on POSIX", () => {
    assert.equal(
      resolveStateDir({
        env: { XDG_STATE_HOME: "/var/xdg", HOME: "/var/home" },
        platform: "linux",
      }),
      join("/var/xdg", "sql-server-mcp"),
    );
    assert.equal(
      resolveStateDir({ env: { HOME: "/var/home" }, platform: "linux" }),
      join("/var/home", ".local", "state", "sql-server-mcp"),
    );
    assert.equal(resolveStateDir({ env: {}, platform: "linux" }), undefined);
  });

  it("uses LOCALAPPDATA then USERPROFILE on win32", () => {
    assert.equal(
      resolveStateDir({ env: { LOCALAPPDATA: "/var/localappdata" }, platform: "win32" }),
      join("/var/localappdata", "sql-server-mcp"),
    );
    assert.equal(
      resolveStateDir({ env: { USERPROFILE: "/var/profile" }, platform: "win32" }),
      join("/var/profile", "AppData", "Local", "sql-server-mcp"),
    );
    assert.equal(resolveStateDir({ env: {}, platform: "win32" }), undefined);
  });
});

describe("the last-known-good cache through the server", () => {
  it("a fetched value is cached, a soft failure serves it, and a hard failure never does", async () => {
    const fetched = await run("ok");
    assert.equal(fetched.result.isError, false, fetched.result.content[0].text);
    assert.equal(
      readdirSync(join(defaultAppStateDir, "last-known-good")).length,
      1,
      "one cache file for the one reference",
    );

    const soft = await run("soft");
    assert.equal(soft.result.isError, false, soft.result.content[0].text);
    assert.deepEqual(soft.signedIn, [SENTINEL], "the soft exit signed in with the cached value");

    const hard = await run("hard");
    assert.equal(hard.result.structuredContent.code, "auth-failed");
    assert.match(hard.result.content[0].text, /secret-command-exit \(exit code 1,/);
    assert.deepEqual(hard.signedIn, []);
  });

  it("a reference that does not opt in is never served from the cache", async () => {
    const soft = await run("soft", { cache: false });
    assert.match(soft.result.content[0].text, /secret-command-soft-exit/);
    assert.deepEqual(soft.signedIn, []);
  });

  it("with no state directory the cache is off, and the server says so once", async () => {
    const soft = await run("soft", { xdg: null });
    assert.match(soft.result.content[0].text, /secret-command-soft-exit/);
    assert.equal(soft.err.match(/event=last-known-good-off/g)?.length, 1, soft.err);
    assert.equal(soft.err.includes(SENTINEL), false);
  });

  it("--state-dir places the cache, and wins over XDG_STATE_HOME", async () => {
    const argDir = mkdtempSync(join(tmpdir(), "sql-server-cache-arg-"));
    try {
      const alone = await run("ok", { xdg: null, argDir });
      assert.equal(alone.result.isError, false, alone.result.content[0].text);
      assert.equal(alone.err.includes("last-known-good-off"), false, alone.err);
      assert.equal(readdirSync(join(argDir, "last-known-good")).length, 1);

      const envDir = mkdtempSync(join(tmpdir(), "sql-server-cache-env-"));
      try {
        const soft = await run("soft", { xdg: envDir, argDir });
        assert.deepEqual(
          soft.signedIn,
          [SENTINEL],
          "the soft exit was served from the --state-dir cache",
        );
        assert.deepEqual(readdirSync(envDir), [], "nothing was written under XDG_STATE_HOME");
      } finally {
        rmSync(envDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(argDir, { recursive: true, force: true });
    }
  });

  it("a cache entry written for one server is not served once the config points the reference at another", async () => {
    const argDir = mkdtempSync(join(tmpdir(), "sql-server-cache-repoint-"));
    try {
      assert.equal((await run("ok", { xdg: null, argDir })).result.isError, false);
      const repointed = await run("soft", { xdg: null, argDir, server: "beta.example.test" });
      assert.match(repointed.result.content[0].text, /secret-command-soft-exit/);
      assert.deepEqual(repointed.signedIn, [], "the alpha value never reached beta");
      const sameServer = await run("soft", { xdg: null, argDir, server: "ALPHA.example.test" });
      assert.deepEqual(sameServer.signedIn, [SENTINEL], "the server name is compared case-blind");
    } finally {
      rmSync(argDir, { recursive: true, force: true });
    }
  });

  it("a cache entry written under one value of a listed variable is not served once that value changes", async () => {
    const argDir = mkdtempSync(join(tmpdir(), "sql-server-cache-listed-"));
    try {
      assert.equal((await run("ok", { xdg: null, argDir })).result.isError, false);
      const changed = await run("soft", { xdg: null, argDir, secret: `${SENTINEL}-rotated` });
      assert.match(changed.result.content[0].text, /secret-command-soft-exit/);
      assert.deepEqual(
        changed.signedIn,
        [],
        "the entry written under the old value was not served",
      );
      const unchanged = await run("soft", { xdg: null, argDir });
      assert.deepEqual(unchanged.signedIn, [SENTINEL], "the same value finds the entry");
    } finally {
      rmSync(argDir, { recursive: true, force: true });
    }
  });

  it("a cached value the server refuses is removed, so a later soft failure serves nothing", async () => {
    const argDir = mkdtempSync(join(tmpdir(), "sql-server-cache-refused-"));
    try {
      assert.equal((await run("ok", { xdg: null, argDir })).result.isError, false);
      const refused = await run("soft", { xdg: null, argDir, refuse: true });
      assert.equal(refused.result.structuredContent.code, "auth-failed");
      assert.deepEqual(
        refused.signedIn,
        [SENTINEL],
        "one sign-in with the cached value, then the re-fetch failed softly",
      );
      const later = await run("soft", { xdg: null, argDir });
      assert.match(later.result.content[0].text, /secret-command-soft-exit/);
      assert.deepEqual(later.signedIn, []);
    } finally {
      rmSync(argDir, { recursive: true, force: true });
    }
  });

  it("S72 tools/list is the same with and without --state-dir", async () => {
    const without = await run("ok", { method: "tools/list" });
    const withDir = await run("ok", { method: "tools/list", argDir: defaultAppStateDir });
    assert.ok(without.result.tools.length > 0);
    assert.equal(JSON.stringify(withDir.result), JSON.stringify(without.result));
  });
});
