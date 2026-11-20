#!/usr/bin/env node
import { main } from "./cli-app.js";
import { EXIT_CODES } from "./core/exit-codes.js";

process.on("SIGINT", () => {
  process.exit(EXIT_CODES.SIGINT);
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error("Fatal CLI Error:", err);
    process.exit(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
  },
);
