import { Command } from "commander";
import {
  handleReview,
  handleAsk,
  handleAdjudicate,
  type CommonHandlerDeps,
  type ReviewOptions,
  type AskOptions,
  type AdjudicateOptions,
} from "./core/handlers.js";
import { runInit } from "./core/init.js";
import { loadConfig } from "./core/config.js";
import { listAvailablePresets, resolvePreset } from "./core/presets.js";
import { EXIT_CODES } from "./core/exit-codes.js";

export interface CliDeps extends CommonHandlerDeps {
  exit?: ((code: number) => void) | undefined;
}

export function createCli(deps: CliDeps = {}): Command {
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  const program = new Command();
  program
    .name("dissent-cli")
    .description("Multi-model verification, code review, and epistemic consensus CLI.")
    .version("0.1.0")
    .exitOverride(); // Throw commander errors instead of calling process.exit()

  // dissent-cli review [target]
  program
    .command("review [target]")
    .description("Perform multi-model consensus code review on git diff or patch")
    .option("--staged", "Review git staged changes (git diff --cached)")
    .option("--base <ref>", "Review diff against base branch/ref (git diff <base>...HEAD)")
    .option("--pr <number>", "Review GitHub PR diff (gh pr diff <number>)")
    .option("-f, --files <files...>", "Attach additional files for context")
    .option("--context-mode <mode>", "Context mode: changed-files | diff-only", "changed-files")
    .option("--check <cmd>", "Run deterministic verification check command in background")
    .option("--evidence <paths...>", "Attach external evidence JSON files")
    .option("-m, --models <models...>", "Explicit witness models (comma or space separated)")
    .option("-p, --preset <name>", "Preset name (default: code-review)")
    .option("-s, --schema <schema>", "Custom JSON Schema file or inline JSON")
    .option("--author-model <id>", "Author model to exclude from review witnesses")
    .option(
      "--exclude-author",
      "Exclude author model (default true if --author-model passed)",
      true,
    )
    .option("--no-exclude-author", "Do not exclude author model")
    .option("--strict-author-match", "Exit 1 if --author-model fails to match any witness")
    .option("--format <format>", "Output format: text | json", "text")
    .option(
      "--fail-on <severity>",
      "Fail threshold: clear | warnings | review-required",
      "review-required",
    )
    .option("--no-epistemic-exit", "Suppress epistemic exit code 2 to 0 (never suppresses 4)")
    .option("--max-diff-bytes <bytes>", "Maximum diff bytes before truncation", (v) =>
      parseInt(v, 10),
    )
    .option("--max-context-bytes <bytes>", "Maximum context files bytes", (v) => parseInt(v, 10))
    .option("--allow-truncate", "Allow proceeding with truncated diff without exit 2")
    .option("--allow-secret-files <globs...>", "Allow specific secret/binary file globs")
    .option(
      "--timeout <ms>",
      "Witness execution timeout in milliseconds",
      (v) => parseInt(v, 10),
      180_000,
    )
    .option("--max-retries <n>", "Maximum witness retries", (v) => parseInt(v, 10), 0)
    .option("--max-concurrency <n>", "Maximum concurrent witness calls", (v) => parseInt(v, 10), 4)
    .option(
      "--max-output-tokens <n>",
      "Maximum witness output tokens cap",
      (v) => parseInt(v, 10),
      4096,
    )
    .option("--dry-run", "Preview routes, context, and diff without making network calls")
    .option("--worktree", "Run checks inside an isolated temporary git worktree")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .option("--trust-repo-config", "Trust repo-local .dissentrc.json sensitive overrides")
    .action(async (target, cmdOpts) => {
      const cwd = deps.cwd ?? process.cwd();
      const loaded = loadConfig({
        cwd,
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
        schema: cmdOpts.schema,
        files: cmdOpts.files,
        contextMode: cmdOpts.contextMode,
        check: cmdOpts.check,
        evidence: cmdOpts.evidence,
        authorModel: cmdOpts.authorModel,
        excludeAuthor: cmdOpts.excludeAuthor,
        strictAuthorMatch: cmdOpts.strictAuthorMatch,
        format: cmdOpts.format,
        failOn: cmdOpts.failOn,
        noEpistemicExit: cmdOpts.noEpistemicExit,
        maxDiffBytes: cmdOpts.maxDiffBytes,
        maxContextBytes: cmdOpts.maxContextBytes,
        allowTruncate: cmdOpts.allowTruncate,
        allowSecretFiles: cmdOpts.allowSecretFiles,
        timeout: cmdOpts.timeout,
        maxRetries: cmdOpts.maxRetries,
        maxConcurrency: cmdOpts.maxConcurrency,
        maxOutputTokens: cmdOpts.maxOutputTokens,
        dryRun: cmdOpts.dryRun,
        quiet: cmdOpts.quiet,
        repoConfig: loaded.config,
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
    .option(
      "--cmd-timeout <ms>",
      "Host command timeout in milliseconds",
      (v) => parseInt(v, 10),
      30_000,
    )
    .option("-f, --files <files...>", "Attach context files")
    .option("-m, --models <models...>", "Explicit witness models")
    .option("-p, --preset <name>", "Preset name (default: ask-general)")
    .option("-s, --schema <schema>", "Custom schema")
    .option("--format <format>", "Output format: text | json", "text")
    .option("--allow-secret-files <globs...>", "Allow specific secret/binary file globs")
    .option("--timeout <ms>", "Witness timeout in milliseconds", (v) => parseInt(v, 10), 180_000)
    .option("--max-retries <n>", "Maximum witness retries", (v) => parseInt(v, 10), 0)
    .option("--max-concurrency <n>", "Maximum concurrent witness calls", (v) => parseInt(v, 10), 4)
    .option(
      "--max-output-tokens <n>",
      "Maximum witness output tokens cap",
      (v) => parseInt(v, 10),
      4096,
    )
    .option("--dry-run", "Preview routes and context without making network calls")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .action(async (question, cmdOpts) => {
      const cwd = deps.cwd ?? process.cwd();
      const loaded = loadConfig({ cwd });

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
        format: cmdOpts.format,
        allowSecretFiles: cmdOpts.allowSecretFiles,
        timeout: cmdOpts.timeout,
        maxRetries: cmdOpts.maxRetries,
        maxConcurrency: cmdOpts.maxConcurrency,
        maxOutputTokens: cmdOpts.maxOutputTokens,
        dryRun: cmdOpts.dryRun,
        quiet: cmdOpts.quiet,
        repoConfig: loaded.config,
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
    .option("--evidence <paths...>", "Attach external evidence JSON files")
    .option("--check <cmd>", "Run local verification check command")
    .option("--check-cwd <path>", "Working directory for --check")
    .option("--require-offline-receipt", "Require offline-verification-v1 receipts")
    .option("--escalate-on-review", "Escalate advisory to review-required", true)
    .option("--no-escalate-on-review", "Do not escalate advisory")
    .option("--format <format>", "Output format: text | json", "text")
    .option("--no-epistemic-exit", "Suppress epistemic exit code 2 to 0")
    .option("-q, --quiet", "Suppress progress stderr messages")
    .action(async (ledger, cmdOpts) => {
      const adjudicateOpts: AdjudicateOptions = {
        ledgerPath: ledger,
        evidence: cmdOpts.evidence,
        check: cmdOpts.check,
        checkCwd: cmdOpts.checkCwd,
        requireOfflineReceipt: cmdOpts.requireOfflineReceipt,
        escalateOnReview: cmdOpts.escalateOnReview,
        format: cmdOpts.format,
        noEpistemicExit: cmdOpts.noEpistemicExit,
        quiet: cmdOpts.quiet,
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
    .option("-g, --global", "Write to global user configuration directory", false)
    .action((cmdOpts) => {
      const res = runInit(
        {
          yes: cmdOpts.yes,
          force: cmdOpts.force,
          global: cmdOpts.global,
        },
        deps,
      );
      program.setOptionValue("_exitCode", res.exitCode);
    });

  return program;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));
  const cli = createCli(deps);

  let exitCode: number = EXIT_CODES.CLEAN;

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
      writeErr(`Error: ${cErr.message}\n`);
      return EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR;
    }
    writeErr(`Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR;
  }

  if (deps.exit) {
    deps.exit(exitCode);
  }

  return exitCode;
}
