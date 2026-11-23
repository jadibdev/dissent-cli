#!/usr/bin/env node
import { main } from "./cli-app.js";
import {
  buildErrorEnvelope,
  detectCommandGatingFromArgv,
  detectJsonFormatFromArgv,
} from "./core/errors.js";
import { EXIT_CODES } from "./core/exit-codes.js";

const abortController = new AbortController();

const handleSignal = (exitCode: number) => {
  abortController.abort(new Error("Interrupted by signal"));
  process.exitCode = exitCode;
  // Allow grace period for worktree/child-process cleanup before forced exit
  setTimeout(() => process.exit(exitCode), 750).unref();
};

process.on("SIGINT", () => handleSignal(EXIT_CODES.SIGINT));
process.on("SIGTERM", () => handleSignal(EXIT_CODES.SIGTERM));

const argv = process.argv.slice(2);
main(argv, { signal: abortController.signal }).then(
  (code) => {
    if (process.exitCode === undefined) {
      process.exitCode = code;
    }
  },
  (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal CLI Error: ${msg}\n`);
    if (process.env["DISSENT_DEBUG"] === "1" && err instanceof Error && err.stack) {
      process.stderr.write(`${err.stack}\n`);
    }
    if (detectJsonFormatFromArgv(argv)) {
      const env = buildErrorEnvelope({
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        gating: detectCommandGatingFromArgv(argv),
        code: "unexpected-error",
        message: msg,
      });
      process.stdout.write(JSON.stringify(env, null, 2) + "\n");
    }
    process.exit(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
  },
);
