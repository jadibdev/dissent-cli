import { EXIT_CODES, type ExitCode } from "./exit-codes.js";

export type CliErrorCode =
  | "invalid-argument"
  | "mutually-exclusive-target"
  | "check-target-unsafe"
  | "check-env-missing"
  | "auto-check-mismatch"
  | "diff-load-error"
  | "empty-diff"
  | "preset-error"
  | "schema-invalid"
  | "strict-coverage"
  | "model-resolution-error"
  | "missing-api-key"
  | "model-init-error"
  | "quorum-precheck"
  | "author-match"
  | "budget"
  | "secret-blocked"
  | "secret-content"
  | "evidence-invalid"
  | "ledger-not-found"
  | "ledger-invalid"
  | "worktree-error"
  | "corroborate-failed"
  | "adjudicate-failed"
  | "skill-error"
  | "init-error"
  | "unexpected-error";

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: ExitCode;

  constructor(
    code: CliErrorCode,
    message: string,
    exitCode: ExitCode = EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface ErrorEnvelopeFields {
  exitCode: ExitCode;
  status?: "error" | "interrupted";
  gating: boolean;
  code: CliErrorCode;
  message: string;
  configOverrides?: string[] | undefined;
}

export function buildErrorEnvelope(fields: ErrorEnvelopeFields): Record<string, unknown> {
  return {
    protocol: "dissent-cli/1",
    exitCode: fields.exitCode,
    status: fields.status ?? "error",
    gating: fields.gating,
    blind: fields.gating,
    ...(fields.configOverrides && fields.configOverrides.length > 0
      ? { configOverrides: fields.configOverrides }
      : {}),
    ledger: null,
    error: {
      code: fields.code,
      message: fields.message,
    },
  };
}

export function detectJsonFormatFromArgv(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg === "--format=json") return true;
    if (arg === "--format" && argv[i + 1] === "json") return true;
  }
  return false;
}

const VALUE_OPTIONS = new Set([
  "-f",
  "--files",
  "-m",
  "--models",
  "-p",
  "--preset",
  "-s",
  "--schema",
  "--base",
  "--pr",
  "--context-mode",
  "--check",
  "--check-cwd",
  "--check-timeout",
  "--check-env",
  "--evidence",
  "--save-ledger",
  "--option",
  "--author-model",
  "--format",
  "--fail-on",
  "--max-diff-bytes",
  "--max-context-bytes",
  "--allow-secret-files",
  "--timeout",
  "--max-retries",
  "--max-concurrency",
  "--max-output-tokens",
  "--max-input-tokens",
  "--max-cost",
  "--prompt-file",
  "--cmd",
  "--cmd-timeout",
  "--install",
  "--scope",
  "--workspace",
  "--allow-check",
]);

const NON_GATING_COMMANDS = new Set(["ask", "presets", "init", "skill"]);

export function detectCommandGatingFromArgv(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && VALUE_OPTIONS.has(arg)) {
        i++; // skip option value
      }
      continue;
    }
    return !NON_GATING_COMMANDS.has(arg);
  }
  return true;
}
