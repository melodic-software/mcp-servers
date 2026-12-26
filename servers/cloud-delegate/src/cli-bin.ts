#!/usr/bin/env node
import { runCli } from "./cli.ts";

const controller = new AbortController();
const handleSignal = () => {
  controller.abort();
};
process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

try {
  process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
} finally {
  process.off("SIGINT", handleSignal);
  process.off("SIGTERM", handleSignal);
}
