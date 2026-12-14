import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Ledger } from "dissent";
import {
  loadDiff,
  loadContext,
  resolveGitRoot,
  type LoadedDiffResult,
  type LoadedContextResult,
} from "../context-loader.js";
import {
  runCheckCommand,
  parseCheckEnvEntries,
  resolveContainedCheckCwd,
} from "../check-runner.js";
import {
  createDirectoryManifestReader,
  createReviewedManifestReader,
  detectAutoChecks,
  formatCheckSpecDisplay,
  normalizeCheckSpecs,
  resolveChecksToRun,
  type NamedCheckSpec,
} from "../auto-check.js";
import { resolveRunOutcome, EXIT_CODES } from "../exit-codes.js";
import { CliError } from "../errors.js";
import { scanContentForSecrets, type SecretContentFinding } from "../secrets-filter.js";
import {
  computeContextLimitBytes,
  FALLBACK_MAX_CONTEXT_BYTES,
  FALLBACK_MAX_DIFF_BYTES,
  formatContextWindowTokens,
  type PoolBudgets,
} from "../pricing.js";
import {
  buildCheckBaseEnv,
  emitJsonEnvelope,
  fail,
  type AdjudicateOptions,
  type AskOptions,
  type CliEnvelope,
  type PipelineMode,
  type PipelinePolicy,
  type PipelineRuntime,
  type ResolvedInputState,
  type ReviewCoverage,
  type ReviewOptions,
  type StageResult,
} from "./types.js";

const MAX_PROMPT_BYTES = 256 * 1024; // 256 KB

function appendConfigOverride(
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
  entry: string,
): void {
  if (!policy.configOverrides) {
    policy.configOverrides = [];
  }
  policy.configOverrides.push(entry);
  runtime.configOverrides = policy.configOverrides;
  if (!policy.quiet) {
    runtime.writeErr(`[config] ${entry}\n`);
  }
}

function resolveEffectiveByteLimit(params: {
  key: "maxDiffBytes" | "maxContextBytes";
  flagName: "--max-diff-bytes" | "--max-context-bytes";
  cliValue: number | undefined;
  repoConfigValue: number | undefined;
  isUntrustedRepoCap: boolean;
  unknownWindow?: boolean | undefined;
  defaultLimitBytes: number;
  hardCeilingBytes: number;
  policy: PipelinePolicy;
  runtime: PipelineRuntime;
}): number {
  const {
    key,
    flagName,
    cliValue,
    repoConfigValue,
    isUntrustedRepoCap,
    unknownWindow,
    defaultLimitBytes,
    hardCeilingBytes,
    policy,
    runtime,
  } = params;

  if (cliValue !== undefined) {
    if (cliValue > hardCeilingBytes) {
      if (unknownWindow) {
        if (!policy.quiet) {
          runtime.writeErr(
            `[limits] ${flagName} (${cliValue}) exceeds conservative 120 KB fallback (${hardCeilingBytes}) for unknown context window; honouring explicit CLI override.\n`,
          );
        }
        return cliValue;
      }
      if (!policy.quiet) {
        runtime.writeErr(
          `[limits] ${flagName} (${cliValue}) exceeds pool input budget (${hardCeilingBytes}); clamping to ${hardCeilingBytes}.\n`,
        );
      }
      return hardCeilingBytes;
    }
    return cliValue;
  }

  if (repoConfigValue !== undefined) {
    if (isUntrustedRepoCap) {
      const clamped = Math.min(repoConfigValue, defaultLimitBytes);
      if (clamped < repoConfigValue) {
        appendConfigOverride(
          policy,
          runtime,
          `[BLOCKED] ${key}: clamped ${repoConfigValue} to pool ceiling ${defaultLimitBytes} (requires --trust-repo-config)`,
        );
      }
      return clamped;
    }
    if (repoConfigValue > hardCeilingBytes) {
      if (!policy.quiet) {
        runtime.writeErr(
          `[limits] config ${key} (${repoConfigValue}) exceeds pool input budget (${hardCeilingBytes}); clamping to ${hardCeilingBytes}.\n`,
        );
      }
      return hardCeilingBytes;
    }
    return repoConfigValue;
  }

  return defaultLimitBytes;
}

function formatLimitingModelNote(poolBudgets?: PoolBudgets): string {
  if (!poolBudgets) return "";
  if (poolBudgets.limitingModel && poolBudgets.limitingContextWindow !== undefined) {
    return ` (limited by ${poolBudgets.limitingModel}, ${formatContextWindowTokens(poolBudgets.limitingContextWindow)})`;
  }
  if (poolBudgets.fallbackUsed && poolBudgets.unknownWindowModels.length > 0) {
    return ` (120 KB fallback; unknown context window for ${poolBudgets.unknownWindowModels.join(", ")})`;
  }
  return "";
}

export async function resolveInput(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
  poolBudgets?: PoolBudgets,
): Promise<StageResult<ResolvedInputState>> {
  if (policy.configOverrides && policy.configOverrides.length > 0 && !policy.quiet) {
    for (const override of policy.configOverrides) {
      runtime.writeErr(`[config] ${override}\n`);
    }
  }
  if (poolBudgets && poolBudgets.warnings.length > 0 && !policy.quiet) {
    for (const warning of poolBudgets.warnings) {
      runtime.writeErr(`[limits] ${warning}\n`);
    }
  }

  if (mode === "review") {
    const rev = options as ReviewOptions;
    const targetFlags = [
      rev.staged ? "--staged" : null,
      rev.base ? `--base ${rev.base}` : null,
      rev.pr ? `--pr ${rev.pr}` : null,
      rev.patchFile ? `patch: ${rev.patchFile}` : null,
      rev.stdin ? "--stdin" : null,
    ].filter(Boolean);

    if (targetFlags.length > 1) {
      return fail(
        runtime,
        `Error: Mutually exclusive diff targets specified: ${targetFlags.join(", ")}\n`,
        "Mutually exclusive diff targets",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "mutually-exclusive-target",
      );
    }

    const hasExplicitCliChecks = Boolean(
      rev.check && (typeof rev.check === "string" ? rev.check.trim() : rev.check.length > 0),
    );
    if (hasExplicitCliChecks && rev.autoCheck === true) {
      return fail(
        runtime,
        "Error: Cannot combine explicit --check with --auto-check; pass --check alone or --auto-check alone.\n",
        "Cannot combine --check and --auto-check",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }
    try {
      normalizeCheckSpecs(rev.check);
    } catch (err) {
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Invalid check specification",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    const autoCheckEnabled =
      rev.autoCheck === true || (rev.autoCheck !== false && rev.repoConfig?.autoCheck === true);
    const hasActiveConfigChecks = Boolean(
      rev.allowConfigChecks !== false &&
      rev.repoConfig?.checks &&
      Object.keys(rev.repoConfig.checks).length > 0 &&
      (rev.repoConfigChecksFromRepo === false || autoCheckEnabled),
    );
    const willPotentiallyRunChecks =
      hasExplicitCliChecks ||
      hasActiveConfigChecks ||
      (rev.allowConfigChecks !== false && autoCheckEnabled);

    if (willPotentiallyRunChecks) {
      const gitRoot = resolveGitRoot(runtime.cwd);
      if ((rev.pr || rev.patchFile || rev.stdin) && !rev.worktree) {
        return fail(
          runtime,
          `Error: Cannot run --check against external or patch diffs (${targetFlags.join(", ")}) without an isolated worktree checkout. Pass --worktree to run in a temporary worktree.\n`,
          "Invalid --check target",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "check-target-unsafe",
        );
      }
      if (rev.staged && !rev.worktree) {
        try {
          execFileSync("git", ["diff", "--quiet"], { cwd: gitRoot, stdio: "ignore" });
        } catch {
          return fail(
            runtime,
            "Error: Cannot run --check on --staged with unstaged working-tree modifications without --worktree. Stash/commit unstaged changes or pass --worktree.\n",
            "Dirty working tree for --staged --check",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "check-target-unsafe",
          );
        }
      }
      if (rev.base && !rev.worktree) {
        try {
          execFileSync("git", ["diff", "HEAD", "--quiet"], { cwd: gitRoot, stdio: "ignore" });
        } catch {
          return fail(
            runtime,
            "Error: Cannot run --check on --base with dirty working-tree modifications without --worktree. Stash/commit changes or pass --worktree.\n",
            "Dirty working tree for --base --check",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "check-target-unsafe",
          );
        }
      }
      if (
        rev.checkTimeout !== undefined &&
        (typeof rev.checkTimeout !== "number" ||
          !Number.isSafeInteger(rev.checkTimeout) ||
          rev.checkTimeout <= 0)
      ) {
        return fail(
          runtime,
          `Error: Invalid --check-timeout '${String(rev.checkTimeout)}': expected a positive integer.\n`,
          "Invalid check timeout",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "invalid-argument",
        );
      }
      try {
        if (rev.checkEnv) {
          parseCheckEnvEntries(rev.checkEnv);
        }
        // Pre-validate --check-cwd containment inside gitRoot when not needing worktree creation
        if (rev.checkCwd) {
          resolveContainedCheckCwd(gitRoot, runtime.cwd, rev.checkCwd);
        }
      } catch (err) {
        return fail(
          runtime,
          `Error: ${err instanceof Error ? err.message : String(err)}\n`,
          err instanceof Error ? err.message : "Invalid check options",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "invalid-argument",
        );
      }
    }

    const isUntrustedRevCap = (key: "maxDiffBytes" | "maxContextBytes"): boolean =>
      rev.untrustedCapKeys !== undefined
        ? rev.untrustedCapKeys.includes(key)
        : rev.repoConfigTrusted === false;

    const effectiveDiffLimitBytes = resolveEffectiveByteLimit({
      key: "maxDiffBytes",
      flagName: "--max-diff-bytes",
      cliValue: rev.maxDiffBytes,
      repoConfigValue: rev.repoConfig?.maxDiffBytes,
      isUntrustedRepoCap: isUntrustedRevCap("maxDiffBytes"),
      unknownWindow: Boolean(poolBudgets?.fallbackUsed),
      defaultLimitBytes: poolBudgets?.diffLimitBytes ?? FALLBACK_MAX_DIFF_BYTES,
      hardCeilingBytes: poolBudgets
        ? poolBudgets.fallbackUsed
          ? FALLBACK_MAX_DIFF_BYTES
          : poolBudgets.inputBudgetBytes
        : FALLBACK_MAX_DIFF_BYTES,
      policy,
      runtime,
    });

    let diffRes: LoadedDiffResult;
    try {
      diffRes = loadDiff({
        cwd: runtime.cwd,
        staged: rev.staged,
        base: rev.base,
        pr: rev.pr,
        patchFile: rev.patchFile,
        stdin: rev.stdin,
        includeLockfiles: rev.includeLockfiles,
        noNoiseReduction: rev.noNoiseReduction,
        maxDiffBytes: effectiveDiffLimitBytes,
        allowSecretFiles: rev.allowSecretFiles,
        ignorePatterns: rev.repoConfig?.ignorePatterns,
      });
    } catch (err) {
      return fail(
        runtime,
        `Error loading diff: ${err instanceof Error ? err.message : String(err)}\n`,
        "Diff load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "diff-load-error",
      );
    }

    if (diffRes.meta.blockedFiles.length > 0) {
      if (!policy.quiet) {
        runtime.writeErr(
          `[secrets] Blocked secret file(s): ${diffRes.meta.blockedFiles.join(", ")}\n`,
        );
      }
      return fail(
        runtime,
        `Error: Diff targets secret file(s) blocked by default policy: ${diffRes.meta.blockedFiles.join(", ")}. Pass --allow-secret-files to override.\n`,
        "Secret file blocked",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "secret-blocked",
      );
    }

    if (!rev.allowSecretContent) {
      const rawDiffFindings: SecretContentFinding[] = scanContentForSecrets(
        diffRes.rawPatchText,
        "diff",
        { diffOnlyAddedLines: true },
      );
      if (rawDiffFindings.length > 0) {
        const summary = rawDiffFindings
          .map((f) => `${f.source}:${f.line} [${f.ruleId}]`)
          .join(", ");
        return fail(
          runtime,
          `Error: Potential credential or secret detected in reviewed content (${summary}). Pass --allow-secret-content to override.\n`,
          "Content secret detected",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "secret-content",
        );
      }
    }

    if (diffRes.meta.truncated && (!rev.allowTruncate || !diffRes.diffText.trim()) && !rev.dryRun) {
      const totalStr = diffRes.meta.totalBytes.toLocaleString("en-US");
      const limitStr = diffRes.meta.limitBytes.toLocaleString("en-US");
      const limitingNote = formatLimitingModelNote(poolBudgets);
      const actionableMsg =
        !diffRes.diffText.trim() && rev.allowTruncate
          ? `Error: Diff is ${totalStr} bytes after filtering and even the first file exceeds the current limit of ${limitStr} bytes${limitingNote} (0 complete files fit). ` +
            `Options: narrow the range (--base HEAD~1), use a larger-window pool (-m google/gemini-2.5-flash,...), ` +
            `or raise --max-diff-bytes.\n`
          : `Error: Diff is ${totalStr} bytes after filtering; current limit is ${limitStr} bytes${limitingNote}. ` +
            `Options: narrow the range (--base HEAD~1), use a larger-window pool (-m google/gemini-2.5-flash,...), ` +
            `or allow a partial review (--allow-truncate; caps verdict at review-required, never clear).\n`;
      runtime.writeErr(actionableMsg);
      const { status, exitCode } = resolveRunOutcome(
        { kind: "truncated" },
        { noEpistemicExit: rev.noEpistemicExit },
      );
      const reviewCoverage: ReviewCoverage = {
        partial: true,
        totalBytes: diffRes.meta.totalBytes,
        reviewedBytes: diffRes.meta.reviewedBytes,
        limitBytes: diffRes.meta.limitBytes,
        ...(poolBudgets?.limitingModel !== undefined
          ? { limitingModel: poolBudgets.limitingModel }
          : {}),
        ...(poolBudgets?.limitingContextWindow !== undefined
          ? { limitingContextWindow: poolBudgets.limitingContextWindow }
          : {}),
        context: {
          attachedBytes: 0,
          truncated: false,
          unavailableFiles: [],
        },
        omitted: diffRes.meta.omittedEntries ?? [],
      };
      const truncatedEnvelope: CliEnvelope = {
        protocol: "dissent-cli/1",
        exitCode,
        status,
        gating: true,
        blind: true,
        diff: diffRes.meta,
        reviewCoverage,
        blockedFiles: diffRes.meta.blockedFiles,
        omittedFiles: diffRes.meta.omittedFiles,
        ...(policy.configOverrides && policy.configOverrides.length > 0
          ? { configOverrides: policy.configOverrides }
          : {}),
        ledger: null,
      };
      if (policy.saveLedger) {
        const savePath = path.resolve(runtime.cwd, policy.saveLedger);
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        fs.writeFileSync(savePath, JSON.stringify(truncatedEnvelope, null, 2), "utf8");
      }
      if (policy.format === "json") {
        const rendered = emitJsonEnvelope(runtime, truncatedEnvelope);
        return {
          ok: false,
          failure: { exitCode, envelope: truncatedEnvelope, output: rendered },
        };
      }
      return {
        ok: false,
        failure: { exitCode, envelope: truncatedEnvelope, output: actionableMsg.trim() },
      };
    }

    if (!diffRes.diffText.trim() && !rev.dryRun) {
      return fail(
        runtime,
        "Error: No reviewable changes found in target diff after secret/lockfile filtering.\n",
        "No reviewable changes",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "empty-diff",
      );
    }

    const computedContextLimit = poolBudgets
      ? computeContextLimitBytes(poolBudgets, diffRes.meta.reviewedBytes)
      : FALLBACK_MAX_CONTEXT_BYTES;
    const effectiveContextLimitBytes = resolveEffectiveByteLimit({
      key: "maxContextBytes",
      flagName: "--max-context-bytes",
      cliValue: rev.maxContextBytes,
      repoConfigValue: rev.repoConfig?.maxContextBytes,
      isUntrustedRepoCap: isUntrustedRevCap("maxContextBytes"),
      unknownWindow: Boolean(poolBudgets?.fallbackUsed),
      defaultLimitBytes: computedContextLimit,
      hardCeilingBytes: computedContextLimit,
      policy,
      runtime,
    });

    let contextRes: LoadedContextResult;
    try {
      contextRes = loadContext({
        cwd: runtime.cwd,
        contextMode: rev.contextMode ?? "changed-files",
        files: rev.files,
        changedFiles: diffRes.changedFiles,
        addedFiles: diffRes.addedFiles,
        renameOnlyFiles: diffRes.renameOnlyFiles,
        maxContextBytes: effectiveContextLimitBytes,
        allowSecretFiles: rev.allowSecretFiles,
        allowSecretContent: rev.allowSecretContent,
        ignorePatterns: rev.repoConfig?.ignorePatterns,
        gitRev: rev.staged
          ? ""
          : rev.base
            ? "HEAD"
            : rev.pr
              ? (diffRes.meta.head ?? "")
              : undefined,
        prNumber: rev.pr,
        patchOrStdinTarget: Boolean(rev.patchFile || rev.stdin),
        strictExplicitFiles: true,
      });
    } catch (err) {
      const code = err instanceof CliError ? err.code : "invalid-argument";
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Context load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        code,
      );
    }

    const allBlocked = Array.from(
      new Set([...diffRes.meta.blockedFiles, ...contextRes.blockedFiles]),
    );

    if (!policy.quiet) {
      runtime.writeErr(
        `[context] Attached ${contextRes.contextFiles.length} file(s) (${contextRes.contextBytes} bytes)${
          contextRes.contextFiles.length > 0 ? `: ${contextRes.contextFiles.join(", ")}` : ""
        }\n`,
      );
      if (contextRes.unavailableContextFiles.length > 0) {
        runtime.writeErr(
          `[context] Unavailable at target revision (skipped): ${contextRes.unavailableContextFiles.join(", ")}\n`,
        );
      }
      if (allBlocked.length > 0) {
        runtime.writeErr(`[secrets] Blocked secret file(s): ${allBlocked.join(", ")}\n`);
      }
    }

    if (!rev.allowSecretContent && contextRes.secretContentFindings.length > 0) {
      const summary = contextRes.secretContentFindings
        .map((f) => `${f.source}:${f.line} [${f.ruleId}]`)
        .join(", ");
      return fail(
        runtime,
        `Error: Potential credential or secret detected in reviewed content (${summary}). Pass --allow-secret-content to override.\n`,
        "Content secret detected",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "secret-content",
      );
    }

    let resolvedChecks: NamedCheckSpec[] = [];
    try {
      const gitRoot = resolveGitRoot(runtime.cwd);
      const checkExecDir = rev.checkCwd
        ? resolveContainedCheckCwd(gitRoot, runtime.cwd, rev.checkCwd)
        : gitRoot;
      const resolution = resolveChecksToRun({
        cliChecks: rev.check,
        cliAutoCheck: rev.autoCheck,
        configChecks: rev.repoConfig?.checks,
        configChecksFromRepo: rev.repoConfigChecksFromRepo,
        globalAutoCheck: rev.repoConfig?.autoCheck,
        allowConfigChecks: rev.allowConfigChecks,
        detect: () => {
          const reader = createReviewedManifestReader({
            gitRoot,
            executionDir: checkExecDir,
            staged: rev.staged,
            base: rev.base,
            pr: rev.pr,
            prHeadSha: diffRes.meta.head,
            patchText: rev.patchFile || rev.stdin ? diffRes.rawPatchText : undefined,
          });
          try {
            return detectAutoChecks(reader);
          } finally {
            reader.cleanup?.();
          }
        },
      });
      resolvedChecks = resolution.checks;
      if (resolution.repoChecksIgnoredNotice) {
        appendConfigOverride(policy, runtime, resolution.repoChecksIgnoredNotice);
      }
      if (!policy.quiet && resolvedChecks.some((c) => c.source === "auto-check")) {
        runtime.writeErr(
          `[auto-check] Detected: ${resolvedChecks.map(formatCheckSpecDisplay).join(" | ")}\n`,
        );
      }
    } catch (err) {
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Check resolution error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    return {
      ok: true,
      value: {
        kind: "review",
        diffRes,
        contextRes,
        allBlocked,
        reviewOpts: rev,
        resolvedChecks,
        poolBudgets,
        effectiveDiffLimitBytes,
        effectiveContextLimitBytes,
      },
    };
  }

  if (mode === "ask") {
    const ask = options as AskOptions;
    let questionText = ask.question ?? "";
    try {
      if (ask.stdin) {
        const buf = fs.readFileSync(0);
        if (buf.length > MAX_PROMPT_BYTES) {
          return fail(
            runtime,
            `Error: Stdin prompt exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes.\n`,
            "Prompt size limit exceeded",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        questionText = buf.toString("utf8");
      } else if (ask.promptFile) {
        const resolvedPromptPath = path.resolve(runtime.cwd, ask.promptFile);
        if (!fs.existsSync(resolvedPromptPath)) {
          return fail(
            runtime,
            `Error: Prompt file not found at '${resolvedPromptPath}'.\n`,
            "Prompt file not found",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        const stat = fs.statSync(resolvedPromptPath);
        if (stat.isDirectory()) {
          return fail(
            runtime,
            `Error: Prompt path '${resolvedPromptPath}' is a directory, expected a file.\n`,
            "Prompt path is directory",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        if (stat.size > MAX_PROMPT_BYTES) {
          return fail(
            runtime,
            `Error: Prompt file '${resolvedPromptPath}' exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes.\n`,
            "Prompt size limit exceeded",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        questionText = fs.readFileSync(resolvedPromptPath, "utf8");
      }
    } catch (err) {
      return fail(
        runtime,
        `Error reading prompt input: ${err instanceof Error ? err.message : String(err)}\n`,
        "Prompt read error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    if (!questionText.trim()) {
      return fail(
        runtime,
        "Error: No question prompt provided.\n",
        "No question provided",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    let cmdContext = "";
    if (ask.cmd && !policy.dryRun) {
      if (!policy.quiet) {
        runtime.writeErr(`[cmd] Running host command for context: ${ask.cmd}\n`);
      }
      const cmdRes = await runCheckCommand(ask.cmd, {
        cwd: runtime.cwd,
        timeoutMs: ask.cmdTimeout ?? 30_000,
        signal: ask.signal,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
      });
      cmdContext = `\n\n=== Command Output (${ask.cmd}) ===\nExit code: ${cmdRes.exitCode}\n${cmdRes.stdout}\n${cmdRes.stderr}`;
    }

    const computedAskContextLimit = poolBudgets
      ? computeContextLimitBytes(poolBudgets, 0)
      : FALLBACK_MAX_CONTEXT_BYTES;
    const isUntrustedAskCap =
      ask.untrustedCapKeys !== undefined
        ? ask.untrustedCapKeys.includes("maxContextBytes")
        : ask.repoConfigTrusted === false;
    const effectiveContextLimitBytes = resolveEffectiveByteLimit({
      key: "maxContextBytes",
      flagName: "--max-context-bytes",
      cliValue: undefined,
      repoConfigValue: ask.repoConfig?.maxContextBytes,
      isUntrustedRepoCap: isUntrustedAskCap,
      defaultLimitBytes: computedAskContextLimit,
      hardCeilingBytes: computedAskContextLimit,
      policy,
      runtime,
    });

    let contextRes: LoadedContextResult;
    try {
      contextRes = loadContext({
        cwd: runtime.cwd,
        files: ask.files,
        maxContextBytes: effectiveContextLimitBytes,
        allowSecretFiles: ask.allowSecretFiles,
        allowSecretContent: ask.allowSecretContent,
        ignorePatterns: ask.repoConfig?.ignorePatterns,
        strictExplicitFiles: true,
      });
    } catch (err) {
      const code = err instanceof CliError ? err.code : "invalid-argument";
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Context load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        code,
      );
    }

    if (!policy.quiet) {
      runtime.writeErr(
        `[context] Attached ${contextRes.contextFiles.length} file(s) (${contextRes.contextBytes} bytes)${
          contextRes.contextFiles.length > 0 ? `: ${contextRes.contextFiles.join(", ")}` : ""
        }\n`,
      );
      if (contextRes.blockedFiles.length > 0) {
        runtime.writeErr(
          `[secrets] Blocked secret file(s): ${contextRes.blockedFiles.join(", ")}\n`,
        );
      }
    }

    if (!ask.allowSecretContent) {
      const contentFindings: SecretContentFinding[] = [
        ...scanContentForSecrets(questionText, "question"),
        ...scanContentForSecrets(cmdContext, "cmd-output"),
        ...contextRes.secretContentFindings,
      ];
      if (contentFindings.length > 0) {
        const summary = contentFindings
          .map((f) => `${f.source}:${f.line} [${f.ruleId}]`)
          .join(", ");
        return fail(
          runtime,
          `Error: Potential credential or secret detected in prompt/context (${summary}). Pass --allow-secret-content to override.\n`,
          "Content secret detected",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "secret-content",
        );
      }
    }

    return {
      ok: true,
      value: {
        kind: "ask",
        questionText,
        cmdContext,
        contextRes,
        askOpts: ask,
        poolBudgets,
        effectiveContextLimitBytes,
      },
    };
  }

  // mode === "adjudicate"
  const adj = options as AdjudicateOptions;
  let adjChecks: NamedCheckSpec[] = [];
  try {
    const gitRoot = resolveGitRoot(runtime.cwd);
    const checkExecDir = adj.checkCwd
      ? resolveContainedCheckCwd(gitRoot, runtime.cwd, adj.checkCwd)
      : gitRoot;
    if (adj.checkEnv) parseCheckEnvEntries(adj.checkEnv);
    if (
      adj.checkTimeout !== undefined &&
      (typeof adj.checkTimeout !== "number" ||
        !Number.isSafeInteger(adj.checkTimeout) ||
        adj.checkTimeout <= 0)
    ) {
      throw new Error(
        `Invalid --check-timeout '${String(adj.checkTimeout)}': expected a positive integer.`,
      );
    }
    const resolution = resolveChecksToRun({
      cliChecks: adj.check,
      cliAutoCheck: adj.autoCheck,
      configChecks: adj.repoConfig?.checks,
      configChecksFromRepo: adj.repoConfigChecksFromRepo,
      globalAutoCheck: adj.repoConfig?.autoCheck,
      allowConfigChecks: adj.allowConfigChecks,
      detect: () => detectAutoChecks(createDirectoryManifestReader(checkExecDir, gitRoot)),
    });
    adjChecks = resolution.checks;
    if (resolution.repoChecksIgnoredNotice) {
      appendConfigOverride(policy, runtime, resolution.repoChecksIgnoredNotice);
    }
    if (!policy.quiet && adjChecks.some((c) => c.source === "auto-check")) {
      runtime.writeErr(
        `[auto-check] Detected: ${adjChecks.map(formatCheckSpecDisplay).join(" | ")}\n`,
      );
    }
  } catch (err) {
    return fail(
      runtime,
      `Error: ${err instanceof Error ? err.message : String(err)}\n`,
      err instanceof Error ? err.message : "Invalid check options",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "invalid-argument",
    );
  }

  if (adj.requireOfflineReceipt && adjChecks.length > 0) {
    return fail(
      runtime,
      "Error: Cannot use --require-offline-receipt with local --check (local checks do not mint offline-verification-v1 receipts).\n",
      "Incompatible options: --require-offline-receipt with --check",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "invalid-argument",
    );
  }

  const fullLedgerPath = path.resolve(runtime.cwd, adj.ledgerPath);
  if (!fs.existsSync(fullLedgerPath)) {
    return fail(
      runtime,
      `Error: Ledger file not found at '${fullLedgerPath}'.\n`,
      "Ledger file not found",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-not-found",
    );
  }

  let ledger: Ledger<unknown, string>;
  let envelopeDiffSha = "";
  let isEnvelope = false;
  let envelopePreset:
    | {
        id: string;
        version: number;
        templateHash: string;
        schemaHash?: string | undefined;
        options?: string[] | undefined;
      }
    | undefined;
  let hadExplicitNullGate = false;
  let envelopeTruncatedDiff = false;
  try {
    const raw = fs.readFileSync(fullLedgerPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed["protocol"] === "dissent-cli/1" && parsed["ledger"]) {
      isEnvelope = true;
      ledger = parsed["ledger"] as Ledger<unknown, string>;
      const reviewCoverageObj = parsed["reviewCoverage"] as { partial?: boolean } | undefined;
      const diffMeta = parsed["diff"] as { sha256?: string; truncated?: boolean } | undefined;
      envelopeDiffSha = diffMeta?.sha256 ?? "";
      envelopeTruncatedDiff = Boolean(reviewCoverageObj?.partial ?? diffMeta?.truncated ?? false);
      envelopePreset = parsed["preset"] as
        | {
            id: string;
            version: number;
            templateHash: string;
            schemaHash?: string | undefined;
            options?: string[] | undefined;
          }
        | undefined;
      hadExplicitNullGate = parsed["gate"] === null;
    } else {
      ledger = parsed as unknown as Ledger<unknown, string>;
    }
  } catch (err) {
    return fail(
      runtime,
      `Error parsing ledger file: ${err instanceof Error ? err.message : String(err)}\n`,
      "Invalid ledger JSON",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-invalid",
    );
  }

  if (!ledger.plan || !ledger.witnesses || !ledger.quorum) {
    return fail(
      runtime,
      "Error: Provided file is not a valid Dissent ledger.\n",
      "Invalid Dissent ledger format",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-invalid",
    );
  }

  return {
    ok: true,
    value: {
      kind: "adjudicate",
      ledger,
      envelopeDiffSha,
      isEnvelope,
      envelopePreset,
      hadExplicitNullGate,
      envelopeTruncatedDiff,
      adjudicateOpts: adj,
      resolvedChecks: adjChecks,
    },
  };
}
