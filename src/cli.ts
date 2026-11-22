#!/usr/bin/env node
import { main } from "./cli-app.js";
import { EXIT_CODES } from "./core/exit-codes.js";

const abortController = new AbortController();

const handleSignal = (exitCode: number) => {
  abortController.abort(new Error("Interrupted by signal"));
  process.exitCode = exitCode;
  // Allow short grace period for worktree/child-process cleanup before forced exit
  setTimeout(() => process.exit(exitCode), 250).unref();
};

process.on("SIGINT", () => handleSignal(EXIT_CODES.SIGINT));
process.on("SIGTERM", () => handleSignal(EXIT_CODES.SIGINT));

main(process.argv.slice(2), { signal: abortController.signal }).then(
  (code) => {
    if (process.exitCode === undefined) {
      process.exitCode = code;
    }
  },
  (err) => {
    console.error("Fatal CLI Error:", err);
    process.exit(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
  },
);
