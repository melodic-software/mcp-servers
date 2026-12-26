#!/usr/bin/env node
import { runCli } from "./cli.ts";

const argv = process.argv.slice(2);
const isAwaitCommand = argv[0] === "await";

if (isAwaitCommand) {
  const controller = new AbortController();
  const handleSignal = () => {
    if (controller.signal.aborted) {
      process.exit(130);
    }
    controller.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  try {
    process.exitCode = await runCli(argv, { signal: controller.signal });
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }
} else {
  process.exitCode = await runCli(argv);
}
