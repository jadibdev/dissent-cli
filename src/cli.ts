#!/usr/bin/env node
import { main } from "./cli-app.js";
import {
  buildErrorEnvelope,
  detectCommandGatingFromArgv,
  detectJsonFormatFromArgv,
} from "./core/errors.js";
import { EXIT_CODES } from "./core/exit-codes.js";

const abortController = new AbortController();
let signalCount = 0;

const handleSignal = (signalName: "SIGINT" | "SIGTERM", exitCode: number) => {
  signalCount++;
  if (signalCount > 1) {
    process.exit(exitCode);
  }
  const err = new Error(`Interrupted by ${signalName}`);
  (err as { signalName?: string }).signalName = signalName;
  abortController.abort(err);
  process.exitCode = exitCode;
  // Allow sufficient grace (>= 750ms) for killTree POSIX 500ms escalation, worktree cleanup & partial ledger flush
  setTimeout(() => process.exit(exitCode), 1500).unref();
};

process.on("SIGINT", () => handleSignal("SIGINT", EXIT_CODES.SIGINT));
process.on("SIGTERM", () => handleSignal("SIGTERM", EXIT_CODES.SIGTERM));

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
