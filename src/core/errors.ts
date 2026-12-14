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
  "--output",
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

export function extractHttpStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as { statusCode?: unknown; name?: unknown; cause?: unknown; message?: unknown };
  if (typeof rec.statusCode === "number" && Number.isFinite(rec.statusCode)) {
    return rec.statusCode;
  }
  if (rec.cause && typeof rec.cause === "object") {
    const causeRec = rec.cause as { statusCode?: unknown };
    if (typeof causeRec.statusCode === "number" && Number.isFinite(causeRec.statusCode)) {
      return causeRec.statusCode;
    }
  }
  if (typeof rec.message === "string") {
    const match = rec.message.match(/\b(?:HTTP|status(?:\s*code)?)[:\s]+(401|403)\b/i);
    if (match?.[1]) {
      return Number.parseInt(match[1], 10);
    }
  }
  if (rec.name === "GatewayForbiddenError") return 403;
  if (rec.name === "GatewayAuthenticationError") return 401;
  return undefined;
}

export function formatHttpStatusHint(
  statusCode: number | undefined,
  witnessLabels?: string[],
): string | undefined {
  const scope =
    witnessLabels && witnessLabels.length > 0 ? `Witness(es) [${witnessLabels.join(", ")}] ` : "";
  if (statusCode === 403) {
    return `Hint (HTTP 403, fatal): ${scope}returned HTTP 403 — paid credit, billing setup, or model-tier entitlement is required on your gateway/provider account (unlike HTTP 401 authentication errors).`;
  }
  if (statusCode === 401) {
    return `Hint (HTTP 401, fatal): ${scope}returned HTTP 401 — authentication failed; check AI_GATEWAY_API_KEY or your direct provider API key.`;
  }
  return undefined;
}

export function extractProviderStatusHints(witnesses: Record<string, unknown>): string[] {
  const labels403: string[] = [];
  const labels401: string[] = [];

  for (const [label, record] of Object.entries(witnesses)) {
    if (!record || typeof record !== "object") continue;
    const rec = record as { status?: unknown; error?: unknown };
    if (rec.status !== "failed" || !rec.error) continue;
    const statusCode = extractHttpStatusCode(rec.error);
    if (statusCode === 403) {
      labels403.push(label);
    } else if (statusCode === 401) {
      labels401.push(label);
    }
  }

  const hints: string[] = [];
  const hint403 = labels403.length > 0 ? formatHttpStatusHint(403, labels403) : undefined;
  const hint401 = labels401.length > 0 ? formatHttpStatusHint(401, labels401) : undefined;
  if (hint403) hints.push(hint403);
  if (hint401) hints.push(hint401);
  return hints;
}
