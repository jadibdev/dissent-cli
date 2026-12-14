import { Command, InvalidArgumentError, Option } from "commander";
import {
  handleReview,
  handleAsk,
  handleAdjudicate,
  type CommonHandlerDeps,
  type ReviewOptions,
  type AskOptions,
  type AdjudicateOptions,
  type CliEnvelope,
  type GateEnvelopeResult,
} from "./core/handlers.js";

export {
  handleReview,
  handleAdjudicate,
  type CliEnvelope,
  type ReviewOptions,
  type GateEnvelopeResult,
};
import { runInit } from "./core/init.js";
import { runSkill } from "./core/skill.js";
import { loadConfig } from "./core/config.js";
import { listAvailablePresets, resolvePreset } from "./core/presets.js";
import { EXIT_CODES } from "./core/exit-codes.js";
import { getPackageVersion } from "./core/package-meta.js";
import { DEFAULT_MODEL_POOL } from "./core/models.js";
import {
  buildErrorEnvelope,
  detectCommandGatingFromArgv,
  detectJsonFormatFromArgv,
} from "./core/errors.js";

export interface CliDeps extends CommonHandlerDeps {
  exit?: ((code: number) => void) | undefined;
  signal?: AbortSignal | undefined;
  homeDir?: string | undefined;
}

function parsePositiveInt(val: string): number {
  if (!/^\d+$/.test(val.trim())) {
    throw new InvalidArgumentError(`Expected a positive integer, got '${val}'.`);
  }
  const n = Number.parseInt(val.trim(), 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new InvalidArgumentError(`Expected a positive integer, got '${val}'.`);
  }
  return n;
}

function parsePositiveIntString(val: string): string {
  parsePositiveInt(val);
  return val.trim();
}

function parsePositiveNumber(val: string): number {
  const n = Number(val.trim());
  if (!Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError(`Expected a positive number, got '${val}'.`);
  }
  return n;
}

function parseNonNegativeInt(val: string): number {
  if (!/^\d+$/.test(val.trim())) {
    throw new InvalidArgumentError(`Expected a non-negative integer, got '${val}'.`);
  }
  const n = Number.parseInt(val.trim(), 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new InvalidArgumentError(`Expected a non-negative integer, got '${val}'.`);
  }
  return n;
}

function collectList(val: string, prev: string[] = []): string[] {
  return [...prev, val];
}

export function createCli(deps: CliDeps = {}): Command {
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  const program = new Command();
  program
    .name("dissent-cli")
    .description("Multi-model verification, code review, and epistemic consensus CLI.")
    .version(getPackageVersion())
    .configureOutput({
      writeOut: (str) => writeOut(str),
      writeErr: (str) => writeErr(str),
    })
    .addHelpText(
      "after",
      `\nDefault Gateway model pool (low-cost starting point when AI_GATEWAY_API_KEY is set; override with --models for any 2-16 models):\n` +
        `  ${DEFAULT_MODEL_POOL.join(",")}\n\n` +
        `Examples:\n` +
        `  $ dissent-cli review --dry-run\n` +
        `  $ dissent-cli review --format json --max-output-tokens 8192\n` +
        `  $ dissent-cli ask "Is this migration reversible?" -f src/migrate.ts\n`,
    )
    .exitOverride(); // Throw commander errors instead of calling process.exit()

  // dissent-cli review [target]
  program
    .command("review [target]")
    .description("Perform multi-model consensus code review on git diff or patch")
    .option("--staged", "Review git staged changes (git diff --cached)")
    .option("--base <ref>", "Review diff against base branch/ref (git diff <base>...HEAD)")
    .option("--pr <number>", "Review GitHub PR diff (gh pr diff <number>)", parsePositiveIntString)
    .option("-f, --files <path>", "Attach additional file for context (repeatable)", collectList)
    .addOption(
      new Option("--context-mode <mode>", "Context mode: changed-files | diff-only").choices([
        "changed-files",
        "diff-only",
      ]),
    )
    .option(
      "--check <cmd>",
      "Run deterministic verification check command in background (repeatable; optional name=cmd label)",
      collectList,
    )
    .option(
      "--auto-check",
      "Auto-detect and run stack checks (typecheck, lint, test) from repo manifests",
    )
    .option("--no-auto-check", "Disable global autoCheck for this run")
    .option("--check-cwd <path>", "Working directory for --check (contained within repo root)")
    .option("--check-timeout <ms>", "Timeout for --check command in milliseconds", parsePositiveInt)
    .option("--check-env <KEY=VAL>", "Environment variable for --check (repeatable)", collectList)
    .option("--check-env-inherit", "Inherit full caller environment for --check")
    .option("--show-check-output", "Print --check stdout/stderr to stderr (witnesses stay blind)")
    .option("--evidence <path>", "Attach external evidence JSON file (repeatable)", collectList)
    .option(
      "-m, --models <model>",
      "Explicit witness model (repeatable or comma-separated)",
      collectList,
    )
    .option("-p, --preset <name>", "Preset name (default: code-review)")
    .addOption(
      new Option(
        "--gate-quorum <quorum>",
        "Override preset verdict gate quorum: any | majority | all",
      ).choices(["any", "majority", "all"]),
    )
    .option("-s, --schema <schema>", "Custom JSON Schema file or inline JSON")
    .option(
      "--strict-fill-required",
      "Auto-fill missing required fields as nullable in strict schemas",
    )
    .option("--strict-coverage", "Require 100% field comparison coverage")
    .option("--include-lockfiles", "Include lockfile diffs in review payload")
    .option(
      "--no-noise-reduction",
      "Disable mechanical noise reduction (git rename detection and pure-rename omission)",
    )
    .option("--save-ledger <path>", "Save full JSON envelope/ledger to file")
    .option("--option <choice>", "Custom architecture-decision option (repeatable)", collectList)
    .option("--author-model <id>", "Author model to exclude from review witnesses")
    .option(
      "--exclude-author",
      "Exclude author model (default true if --author-model passed)",
      true,
    )
    .option("--no-exclude-author", "Do not exclude author model")
    .option("--strict-author-match", "Exit 1 if --author-model fails to match any witness")
    .addOption(
      new Option("--format <format>", "Output format: text | json").choices(["text", "json"]),
    )
    .option("--output <path>", "Write output (text or JSON) cleanly as UTF-8 to file")
    .addOption(
      new Option(
        "--fail-on <severity>",
        "Fail threshold: clear | warnings | review-required",
      ).choices(["clear", "warnings", "review-required"]),
    )
    .option("--no-epistemic-exit", "Suppress epistemic exit code 2 to 0 (never suppresses 4)")
    .option("--max-diff-bytes <bytes>", "Maximum diff bytes before truncation", parsePositiveInt)
    .option("--max-context-bytes <bytes>", "Maximum context files bytes", parsePositiveInt)
    .option(
      "--allow-truncate",
      "Allow proceeding with a truncated partial diff (caps verdict at review-required, never clear)",
    )
    .option(
      "--allow-secret-files <glob>",
      "Allow specific secret/binary file glob (repeatable)",
      collectList,
    )
    .option("--allow-secret-content", "Allow content matching high-confidence secret patterns")
    .option("--timeout <ms>", "Witness execution timeout in milliseconds", parsePositiveInt)
    .option("--max-retries <n>", "Maximum witness retries", parseNonNegativeInt)
    .option("--max-concurrency <n>", "Maximum concurrent witness calls", parsePositiveInt)
    .option("--max-output-tokens <n>", "Maximum witness output tokens cap", parsePositiveInt)
    .option(
      "--max-input-tokens <n>",
      "Maximum estimated input tokens per witness",
      parsePositiveInt,
    )
    .option("--max-cost <usd>", "Maximum worst-case estimated USD spend", parsePositiveNumber)
    .option("--fetch-pricing", "Fetch live gateway pricing & model metadata (metadata-only GET)")
    .option("--dry-run", "Preview routes, context, and diff without making network calls")
    .option("--worktree", "Run checks inside an isolated temporary git worktree")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .option("--trust-repo-config", "Trust repo-local .dissentrc.json sensitive overrides")
    .action(async (target, cmdOpts) => {
      const cwd = deps.cwd ?? process.cwd();
      const loaded = loadConfig({
        cwd,
        homeDir: deps.homeDir,
        trustRepoConfig: cmdOpts.trustRepoConfig,
      });

      let patchFile: string | undefined;
      let stdin = false;
      if (target === "-") {
        stdin = true;
      } else if (target) {
        patchFile = target;
      }

      const reviewOpts: ReviewOptions = {
        staged: cmdOpts.staged,
        base: cmdOpts.base,
        pr: cmdOpts.pr,
        patchFile,
        stdin,
        worktree: cmdOpts.worktree,
        models: cmdOpts.models,
        preset: cmdOpts.preset,
        gateQuorum: cmdOpts.gateQuorum,
        schema: cmdOpts.schema,
        files: cmdOpts.files,
        contextMode: cmdOpts.contextMode,
        check: cmdOpts.check,
        autoCheck: cmdOpts.autoCheck,
        repoConfigChecksFromRepo: loaded.checksFromRepo,
        checkCwd: cmdOpts.checkCwd,
        checkTimeout: cmdOpts.checkTimeout,
        checkEnv: cmdOpts.checkEnv,
        checkEnvInherit: cmdOpts.checkEnvInherit,
        showCheckOutput: cmdOpts.showCheckOutput,
        evidence: cmdOpts.evidence,
        authorModel: cmdOpts.authorModel,
        excludeAuthor: cmdOpts.excludeAuthor,
        strictAuthorMatch: cmdOpts.strictAuthorMatch,
        format: cmdOpts.format,
        output: cmdOpts.output,
        failOn: cmdOpts.failOn,
        noEpistemicExit: cmdOpts.epistemicExit === false,
        maxDiffBytes: cmdOpts.maxDiffBytes,
        maxContextBytes: cmdOpts.maxContextBytes,
        allowTruncate: cmdOpts.allowTruncate,
        includeLockfiles: cmdOpts.includeLockfiles,
        noNoiseReduction: cmdOpts.noiseReduction === false,
        strictFillRequired: cmdOpts.strictFillRequired,
        strictCoverage: cmdOpts.strictCoverage,
        saveLedger: cmdOpts.saveLedger,
        option: cmdOpts.option,
        allowSecretFiles: cmdOpts.allowSecretFiles,
        allowSecretContent: cmdOpts.allowSecretContent,
        timeout: cmdOpts.timeout,
        maxRetries: cmdOpts.maxRetries,
        maxConcurrency: cmdOpts.maxConcurrency,
        maxOutputTokens: cmdOpts.maxOutputTokens,
        maxInputTokens: cmdOpts.maxInputTokens,
        maxCost: cmdOpts.maxCost,
        fetchPricing: cmdOpts.fetchPricing,
        dryRun: cmdOpts.dryRun,
        quiet: cmdOpts.quiet,
        signal: deps.signal,
        repoConfig: loaded.config,
        repoConfigTrusted: loaded.trusted,
        untrustedCapKeys: loaded.untrustedCapKeys,
        configOverrides: loaded.configOverrides,
      };

      const result = await handleReview(reviewOpts, deps);
      program.setOptionValue("_exitCode", result.exitCode);
    });

  // dissent-cli ask <question>
  program
    .command("ask [question]")
    .description("Ask a technical question across multiple models with non-gating consensus")
    .option("--prompt-file <path>", "Read prompt question from file")
    .option("--stdin", "Read prompt question from stdin")
    .option("--cmd <cmd>", "Run a host command and attach its bounded output as context")
    .option("--cmd-timeout <ms>", "Host command timeout in milliseconds", parsePositiveInt, 30_000)
    .option("-f, --files <path>", "Attach context file (repeatable)", collectList)
    .option(
      "-m, --models <model>",
      "Explicit witness model (repeatable or comma-separated)",
      collectList,
    )
    .option("-p, --preset <name>", "Preset name (default: ask-general)")
    .option("-s, --schema <schema>", "Custom schema")
    .option(
      "--strict-fill-required",
      "Auto-fill missing required fields as nullable in strict schemas",
    )
    .option("--strict-coverage", "Require 100% field comparison coverage")
    .option("--option <choice>", "Custom architecture-decision option (repeatable)", collectList)
    .addOption(
      new Option("--format <format>", "Output format: text | json").choices(["text", "json"]),
    )
    .option("--output <path>", "Write output (text or JSON) cleanly as UTF-8 to file")
    .option(
      "--allow-secret-files <glob>",
      "Allow specific secret/binary file glob (repeatable)",
      collectList,
    )
    .option("--allow-secret-content", "Allow content matching high-confidence secret patterns")
    .option("--timeout <ms>", "Witness timeout in milliseconds", parsePositiveInt)
    .option("--max-retries <n>", "Maximum witness retries", parseNonNegativeInt)
    .option("--max-concurrency <n>", "Maximum concurrent witness calls", parsePositiveInt)
    .option("--max-output-tokens <n>", "Maximum witness output tokens cap", parsePositiveInt)
    .option(
      "--max-input-tokens <n>",
      "Maximum estimated input tokens per witness",
      parsePositiveInt,
    )
    .option("--max-cost <usd>", "Maximum worst-case estimated USD spend", parsePositiveNumber)
    .option("--fetch-pricing", "Fetch live gateway pricing & model metadata (metadata-only GET)")
    .option("--dry-run", "Preview routes and context without making network calls")
    .option("--trust-repo-config", "Trust repository-local .dissentrc.json sensitive keys")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .action(async (question, cmdOpts) => {
      const cwd = deps.cwd ?? process.cwd();
      const loaded = loadConfig({
        cwd,
        homeDir: deps.homeDir,
        trustRepoConfig: cmdOpts.trustRepoConfig,
      });

      const askOpts: AskOptions = {
        question,
        promptFile: cmdOpts.promptFile,
        stdin: cmdOpts.stdin,
        cmd: cmdOpts.cmd,
        cmdTimeout: cmdOpts.cmdTimeout,
        files: cmdOpts.files,
        models: cmdOpts.models,
        preset: cmdOpts.preset,
        schema: cmdOpts.schema,
        option: cmdOpts.option,
        strictFillRequired: cmdOpts.strictFillRequired,
        strictCoverage: cmdOpts.strictCoverage,
        format: cmdOpts.format,
        output: cmdOpts.output,
        allowSecretFiles: cmdOpts.allowSecretFiles,
        allowSecretContent: cmdOpts.allowSecretContent,
        timeout: cmdOpts.timeout,
        maxRetries: cmdOpts.maxRetries,
        maxConcurrency: cmdOpts.maxConcurrency,
        maxOutputTokens: cmdOpts.maxOutputTokens,
        maxInputTokens: cmdOpts.maxInputTokens,
        maxCost: cmdOpts.maxCost,
        fetchPricing: cmdOpts.fetchPricing,
        dryRun: cmdOpts.dryRun,
        quiet: cmdOpts.quiet,
        signal: deps.signal,
        repoConfig: loaded.config,
        repoConfigTrusted: loaded.trusted,
        untrustedCapKeys: loaded.untrustedCapKeys,
        configOverrides: loaded.configOverrides,
      };

      const result = await handleAsk(askOpts, deps);
      program.setOptionValue("_exitCode", result.exitCode);
    });

  // dissent-cli presets [name]
  program
    .command("presets [name]")
    .description("List available presets or view preset schema and instructions")
    .action((name) => {
      if (!name) {
        const available = listAvailablePresets();
        writeOut("Available Presets:\n" + available.map((p) => `  - ${p}`).join("\n") + "\n");
        program.setOptionValue("_exitCode", EXIT_CODES.CLEAN);
      } else {
        try {
          const preset = resolvePreset(name);
          writeOut(JSON.stringify(preset, null, 2) + "\n");
          program.setOptionValue("_exitCode", EXIT_CODES.CLEAN);
        } catch (err) {
          writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          program.setOptionValue("_exitCode", EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        }
      }
    });

  // dissent-cli adjudicate <ledger>
  program
    .command("adjudicate <ledger>")
    .description("Reconcile deterministic evidence and checks against a saved Dissent ledger")
    .option("--evidence <path>", "Attach external evidence JSON file (repeatable)", collectList)
    .option("-p, --preset <name>", "Preset name for verdict gate evaluation on raw ledgers")
    .addOption(
      new Option(
        "--gate-quorum <quorum>",
        "Override preset verdict gate quorum: any | majority | all",
      ).choices(["any", "majority", "all"]),
    )
    .option(
      "--check <cmd>",
      "Run local verification check command (repeatable; optional name=cmd label)",
      collectList,
    )
    .option(
      "--auto-check",
      "Auto-detect and run stack checks (typecheck, lint, test) from repo manifests",
    )
    .option("--no-auto-check", "Disable global autoCheck for this run")
    .option("--trust-repo-config", "Trust repo-local .dissentrc.json sensitive overrides")
    .option("--check-cwd <path>", "Working directory for --check (contained within repo root)")
    .option("--check-timeout <ms>", "Timeout for --check command in milliseconds", parsePositiveInt)
    .option("--check-env <KEY=VAL>", "Environment variable for --check (repeatable)", collectList)
    .option("--check-env-inherit", "Inherit full caller environment for --check")
    .option("--show-check-output", "Print --check stdout/stderr to stderr")
    .option("--require-offline-receipt", "Require offline-verification-v1 receipts")
    .option("--escalate-on-review", "Escalate advisory to review-required", true)
    .option("--no-escalate-on-review", "Do not escalate advisory")
    .addOption(
      new Option("--format <format>", "Output format: text | json")
        .choices(["text", "json"])
        .default("text"),
    )
    .option("--output <path>", "Write output (text or JSON) cleanly as UTF-8 to file")
    .option("--no-epistemic-exit", "Suppress epistemic exit code 2 to 0")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .action(async (ledger, cmdOpts) => {
      const cwd = deps.cwd ?? process.cwd();
      const loaded = loadConfig({
        cwd,
        homeDir: deps.homeDir,
        trustRepoConfig: cmdOpts.trustRepoConfig,
      });
      const adjudicateOpts: AdjudicateOptions = {
        ledgerPath: ledger,
        preset: cmdOpts.preset,
        gateQuorum: cmdOpts.gateQuorum,
        evidence: cmdOpts.evidence,
        check: cmdOpts.check,
        autoCheck: cmdOpts.autoCheck,
        repoConfig: loaded.config,
        repoConfigTrusted: loaded.trusted,
        repoConfigChecksFromRepo: loaded.checksFromRepo,
        configOverrides: loaded.configOverrides,
        checkCwd: cmdOpts.checkCwd,
        checkTimeout: cmdOpts.checkTimeout,
        checkEnv: cmdOpts.checkEnv,
        checkEnvInherit: cmdOpts.checkEnvInherit,
        showCheckOutput: cmdOpts.showCheckOutput,
        requireOfflineReceipt: cmdOpts.requireOfflineReceipt,
        escalateOnReview: cmdOpts.escalateOnReview,
        format: cmdOpts.format,
        output: cmdOpts.output,
        noEpistemicExit: cmdOpts.epistemicExit === false,
        quiet: cmdOpts.quiet,
        signal: deps.signal,
      };
      const result = await handleAdjudicate(adjudicateOpts, deps);
      program.setOptionValue("_exitCode", result.exitCode);
    });

  // dissent-cli init
  program
    .command("init")
    .description("Initialize .dissentrc.json configuration file")
    .option("-y, --yes", "Accept default values non-interactively", false)
    .option("-f, --force", "Overwrite existing configuration file", false)
    .option("-g, --global", "Write to global user configuration directory (default)", false)
    .option("--project", "Write project-local .dissentrc.json (non-sensitive keys only)", false)
    .action((cmdOpts) => {
      const res = runInit(
        {
          yes: cmdOpts.yes,
          force: cmdOpts.force,
          global: cmdOpts.global,
          project: cmdOpts.project,
        },
        deps,
      );
      program.setOptionValue("_exitCode", res.exitCode);
    });

  // dissent-cli skill
  program
    .command("skill")
    .description("Print or install bundled Dissent agent skill")
    .addOption(
      new Option("--install <target>", "Install target: claude | codex | antigravity | print")
        .choices(["claude", "codex", "antigravity", "print"])
        .default("print"),
    )
    .addOption(
      new Option("--scope <scope>", "Install scope for claude/codex: user | project")
        .choices(["user", "project"])
        .default("user"),
    )
    .action((cmdOpts) => {
      const res = runSkill({ install: cmdOpts.install, scope: cmdOpts.scope }, deps);
      program.setOptionValue("_exitCode", res.exitCode);
    });

  // dissent-cli mcp
  program
    .command("mcp")
    .description("Start Model Context Protocol (MCP) stdio server")
    .option("--workspace <dir>", "Allowed workspace root directory (repeatable)", collectList)
    .option("--allow-check <cmd>", "Allowed check command (repeatable)", collectList)
    .option(
      "--allow-client-evidence",
      "Allow non-gating client-supplied evidence in dissent_adjudicate",
    )
    .option("--timeout <ms>", "Request timeout in milliseconds", parsePositiveInt)
    .action(async (cmdOpts) => {
      const { startMcpStdioServer } = await import("./mcp.js");
      await startMcpStdioServer({
        workspaces: cmdOpts.workspace,
        allowChecks: cmdOpts.allowCheck,
        allowClientEvidence: Boolean(cmdOpts.allowClientEvidence),
        timeout: cmdOpts.timeout,
        stderr: deps.stderr,
      });
    });

  return program;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  let jsonEmitted = false;
  const trackedDeps: CliDeps = {
    ...deps,
    onJsonEmitted: () => {
      jsonEmitted = true;
      deps.onJsonEmitted?.();
    },
  };
  const cli = createCli(trackedDeps);

  let exitCode: number = EXIT_CODES.CLEAN;

  const maybeEmitJsonError = (code: "invalid-argument" | "unexpected-error", message: string) => {
    if (!jsonEmitted && detectJsonFormatFromArgv(argv)) {
      const env = buildErrorEnvelope({
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        gating: detectCommandGatingFromArgv(argv),
        code,
        message,
      });
      writeOut(JSON.stringify(env, null, 2) + "\n");
      jsonEmitted = true;
    }
  };

  try {
    await cli.parseAsync(argv, { from: "user" });
    const resolvedCode = cli.getOptionValue("_exitCode");
    if (typeof resolvedCode === "number") {
      exitCode = resolvedCode;
    }
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err) {
      const cErr = err as { code: string; message: string; exitCode?: number };
      if (cErr.code === "commander.helpDisplayed" || cErr.code === "commander.version") {
        return EXIT_CODES.CLEAN;
      }
      // Commander may already have printed error text via configureOutput.writeErr
      if (!String(cErr.code).startsWith("commander.")) {
        writeErr(`Error: ${cErr.message}\n`);
      }
      maybeEmitJsonError("invalid-argument", cErr.message);
      return EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`Unexpected error: ${msg}\n`);
    maybeEmitJsonError("unexpected-error", msg);
    return EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR;
  }

  if (deps.exit) {
    deps.exit(exitCode);
  }

  return exitCode;
}
