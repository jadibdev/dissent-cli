# dissent-cli

Agent-first CLI and MCP server for multi-model verification, code review, and epistemic consensus, built on [`dissent`](https://www.npmjs.com/package/dissent).

## Quick Start

Run without modifying the target repository:

```bash
npx -y dissent-cli@0.1.0 --help
```

Initialize global user configuration (`~/.config/dissent/config.json`) with the default low-cost Vercel AI Gateway pool (`openai/gpt-4.1-mini`, `google/gemini-2.5-flash`, `alibaba/qwen3-coder-next`):

```bash
npx -y dissent-cli@0.1.0 init --yes
export AI_GATEWAY_API_KEY="your-key"
```

### Choosing Your Model Pool (`2` to `16` Witnesses)

The shipped default pool is a **low-cost starting point** (fast, under a penny per review, no bill shock) — not what `dissent-cli` is tuned for. Override it anytime via `--models` (or globally in `~/.config/dissent/config.json` / `DISSENT_MODELS`) using any `2` to `16` models across Vercel AI Gateway or `direct:` providers. Pick **4 distinct providers** if you use `--author-model` so 3 independent witnesses still vote:

| Tier | Example `--models` Pool | Best For |
|---|---|---|
| **Low-cost (default)** | `openai/gpt-4.1-mini,google/gemini-2.5-flash,alibaba/qwen3-coder-next` | Fast out-of-the-box reviews & CI smoke checks |
| **Mid-tier** | `anthropic/claude-haiku-5.5,openai/gpt-5.4-mini,google/gemini-3-flash,alibaba/qwen3-coder-next` | Everyday PRs with 4-provider independence |
| **Frontier** | `anthropic/claude-sonnet-5.5,openai/gpt-5.4,google/gemini-4-hydrogen,alibaba/qwen3-coder-next` | High-stakes security, architecture, & release PRs |

## Commands

| Command | Purpose |
|---|---|
| `dissent-cli review [target]` | Gating multi-model review on working-tree diff, `--staged`, `--base <ref>`, `--pr <number>`, patch file, or `-` (`--stdin`). Supports repeatable `--check <cmd>` (optional `name=cmd` label), `--auto-check` / `--no-auto-check`, `--check-cwd <dir>`, `--check-timeout <ms>`, `--check-env KEY=VAL`, `--check-env-inherit`, `--show-check-output`, `--evidence <path>`, `--worktree`, `--preset <name>`, `--gate-quorum <any\|majority\|all>`, `--schema <json\|path>`, `--strict-fill-required`, `--strict-coverage`, `--author-model <id>`, `--fail-on <severity>`, `--no-epistemic-exit`, `--max-diff-bytes <bytes>`, `--max-context-bytes <bytes>`, `--allow-truncate`, `--include-lockfiles`, `--no-noise-reduction`, `--max-output-tokens <n>` (default `8192`), `--max-input-tokens <n>`, `--max-cost <usd>`, `--fetch-pricing`, `--trust-repo-config`, `--dry-run`, `--format json`, `--output <path>` (UTF-8). |
| `dissent-cli ask "<question>"` | Non-gating multi-model Q&A (`--prompt-file`, `--stdin`, `-f <path>`, `--cmd <cmd>`, `--max-output-tokens`, `--max-input-tokens`, `--max-cost`, `--fetch-pricing`, `--trust-repo-config`, `--dry-run`, `--format json`, `--output <path>`). Never exits `2` or `4`. |
| `dissent-cli adjudicate <ledger.json>` | Reconcile `--evidence`, repeatable `--check`, or `--auto-check` against a saved `dissent-cli/1` envelope (or raw ledger with `--preset <name>`), re-evaluating the preset verdict gate (supports `--gate-quorum`), propagating `reviewCoverage.partial` / `diff.truncated`, supporting custom `--option` values, and writing UTF-8 output via `--output <path>`. |
| `dissent-cli presets [name]` | List available versioned presets (`code-review`, `security-audit`, `bug-diagnosis`, `architecture-decision`, `ask-general`) or print a preset bundle. |
| `dissent-cli init` | Write global config (`~/.config/dissent/config.json`) by default, or non-sensitive project config (`.dissentrc.json`) with `--project`. |
| `dissent-cli mcp` | Start the hardened stdio MCP server (`dissent_review`, `dissent_ask`, `dissent_adjudicate`, `dissent_list_presets`) with `--workspace <dir>`, `--allow-check <cmd>`, optional `--allow-client-evidence` (non-gating), and per-call `noNoiseReduction` parity. |
| `dissent-cli skill` | Print or install the bundled `SKILL.md` (`--install claude\|codex\|antigravity\|print`, `--scope user\|project`). |

## Exit Codes

Precedence: `1` (argument/config/safety/budget error) -> `130`/`143` (`SIGINT`/`SIGTERM`) -> `3` (zero answered witnesses / unexpected runtime failure) -> `4` (`rejected`) -> `2` (`blocked` [never suppressed] / epistemic attention / `reviewCoverage.partial: true` truncated diff) -> `0` (clean).

| Code | Status | Meaning |
|---|---|---|
| `0` | `clear`, `warnings`, `confirmed`, `non-gating` | Clean completion within `--fail-on` threshold (or non-gating `ask` with `>= 1` answered witness). Unreachable on gating runs when `reviewCoverage.partial` is `true` unless `--no-epistemic-exit` suppresses epistemic exit `2`. |
| `1` | `error` | Invalid CLI arguments, schema/config/coverage preflight error, missing API key, blocked secret path (`--allow-secret-files`), detected content secret (`--allow-secret-content`), budget exceeded (`--max-input-tokens`/`--max-cost`), empty diff after filtering, `< 2` witnesses after author exclusion, or unbound evidence pointers. |
| `2` | `blocked`, `review-required`, `insufficient-quorum`, `uncertain` | **Verdict gate hit** (`blocked`, e.g. `hasBlockingIssue`/`securityConcern`/`weakensTests` in `code-review`, or high/critical `hasVulnerability` in `security-audit`; **never** suppressed by `--no-epistemic-exit`), or epistemic attention (`review-required`, `answered === 1`, `uncertain`, or any truncated diff with or without `--allow-truncate`; suppressible via `--no-epistemic-exit`). |
| `3` | `all-failed` | All witnesses failed (`answered === 0`) or unexpected `corroborate()` runtime failure. |
| `4` | `rejected` | Deterministic `--check` or `--evidence` rejected witness claims. Never suppressed by `--no-epistemic-exit`. |
| `130` | `interrupted` | Interrupted by `SIGINT` (with partial settled ledger flushed when available). |
| `143` | `interrupted` | Interrupted by `SIGTERM` (with partial settled ledger flushed when available). |

## Partial-Review Verdict Honesty Matrix

When a diff exceeds `limitBytes`, `dissent-cli` cuts strictly on whole `diff --git` file boundaries (sending `0` bytes and aborting before witness calls if even the first file exceeds the limit). Passing `--allow-truncate` permits dispatching the partial prefix, **caps clean/advisory/confirmed outcomes at `review-required` (`exitCode: 2`)**, and never emits `clear`, `warnings`, `confirmed`, or exit `0` by default. `adjudicate` (CLI and MCP `dissent_adjudicate`) preserves `reviewCoverage.partial` / `diff.truncated` from the saved envelope so a partial review can never be upgraded to `confirmed`:

| Underlying Outcome under `partial: true` | `--no-epistemic-exit` | Resulting `status` | `exitCode` |
|---|---|---|---|
| `clear` | off | `review-required` | `2` |
| `warnings` | off | `review-required` | `2` |
| `warnings` | on | `review-required` | `0` |
| `confirmed` (via `adjudicate`) | off | `review-required` | `2` |
| `blocked` (verdict gate hit) | off or on | `blocked` | `2` |
| `rejected` (`--check` / `--evidence` failed) | off or on | `rejected` | `4` |

## `reviewCoverage` & Noise Reduction

Every `review` JSON envelope (`dissent-cli/1`) includes a `reviewCoverage` object separating true budget truncation from policy/noise omissions:

- `partial` (`boolean`): `true` only when in-scope review diff bytes were dropped due to budget (`reason: "budget"`) or untracked size caps; `false` for policy omissions (`lockfile`, `binary`, `ignore-pattern`, `rename-only`).
- `totalBytes`, `reviewedBytes`, `limitBytes`, `limitingModel`, `limitingContextWindow`: exact reviewed vs. total diff byte counts and the bottleneck witness determining the diff limit.
- `context`: `{ attachedBytes, truncated, unavailableFiles }`. Context truncation sets `context.truncated: true` and `context_truncated: true` inside `[DETERMINISTIC FACTS (ENGINE-VERIFIED)]` outside the nonce fence without injecting markers into untrusted data. Under `--staged`, `--base`, `--pr`, patch, or `--stdin`, `loadContext` never falls back to host working-tree files if a file is missing at the target revision; skipped paths are listed in `unavailableFiles`.
- `omitted`: deduplicated `{ path, reason, bytes? }[]` entries using `OmissionReason`:
  - `budget`: file omitted on a `diff --git` boundary or context budget cut.
  - `lockfile`: lockfile stripped by default unless `--include-lockfiles` is passed (`partial: false`).
  - `binary`: binary path or binary file content omitted (`partial: false`).
  - `secret-path`: path matching the default secret deny list (aborts with `secret-blocked` exit `1` unless overridden via `--allow-secret-files`).
  - `ignore-pattern`: path matched by trusted `.dissentrc.json` `ignorePatterns` (`partial: false`).
  - `rename-only`: exact 100%-similarity git rename (`--find-renames=50%` default) with no content hunks, binary patch, or mode changes (`partial: false`). Its compact 4-line rename header remains visible in `CODE_DIFF` (catching test-disabling renames), while attaching its unchanged file body in `CONTEXT_FILES` is skipped unless requested with `-f`. Pass `--no-noise-reduction` (or MCP `noNoiseReduction: true`) to run git with `--no-renames` and disable `rename-only` context skipping.

Pure newly added files (`--- /dev/null` / `new file mode` header) are already 100% present in `CODE_DIFF` and are not duplicated in `CONTEXT_FILES` unless explicitly requested via `-f`. Every review prompt renders engine-verified counts under `[DETERMINISTIC FACTS (ENGINE-VERIFIED)]` outside the untrusted nonce fence (counts only—never repo filenames).

## Dynamic Pool Limits & Clamping

`runPipeline` computes pool budgets after resolving routes (post-author-exclusion) and normalizing schemas, using a conservative 3 bytes/token estimate:

- **Known-window pools:** Finds the smallest `contextWindowTokens` among surviving witnesses, reserves `instructionsTokens + schemaTokens + maxOutputTokens + max(1024, ceil(0.1 * minWindow))`, and sets `diffLimitBytes = min(inputBudgetBytes, 300,000)` (`SOFT_SINGLE_PROMPT_CAP_BYTES`, 300 KB). Context receives the remainder (`max(0, inputBudgetBytes - reviewedBytes)`).
- **Unknown-window / local (`direct:`) models:** When any surviving route lacks a known context window, `dissent-cli` falls back to `120,000` bytes (`120 KB`) for diff (`FALLBACK_MAX_DIFF_BYTES`) plus an independent `120,000` bytes (`120 KB`) for context (`FALLBACK_MAX_CONTEXT_BYTES`) and emits a `[limits]` warning.
- **CLI & config clamping rules:**
  - Known-window pools always clamp `--max-diff-bytes` and `--max-context-bytes` (and trusted config caps) to the pool input budget, even when `--allow-truncate` is set (`--allow-truncate` means strictly "partial review is OK").
  - Unknown-window pools (`fallbackUsed: true`) honour an explicit CLI `--max-diff-bytes` or `--max-context-bytes` flag with a `[limits]` warning so local large-window models can raise limits past 120 KB.
  - Untrusted repo `.dissentrc.json` caps remain monotonically clamped (`Math.min(repoValue, ceiling)`) unless `--trust-repo-config` is passed.

## Error Codes (`error.code`)

Under `--format json` (and `CliEnvelope.error.code` in `handleReview` / `handleAdjudicate`), errors emit one of the following machine-readable `CliErrorCode` values:

| Code | Meaning |
|---|---|
| `invalid-argument` | Invalid CLI flag value, missing or unreadable input file, unsafe path escape, or invalid check options. |
| `mutually-exclusive-target` | Multiple diff target flags (`--staged`, `--base`, `--pr`, patch file, `--stdin`) specified together. |
| `check-target-unsafe` | `--check` / `--auto-check` requested against an external diff (PR/patch/stdin) or dirty working tree without `--worktree`. |
| `check-env-missing` | Structural runtime dependency check failed (`node_modules` or `.venv` absent when required), aborting before LLM spend with exit `1`. |
| `auto-check-mismatch` | Worktree `--auto-check` resolution differed from the reviewed-revision `--dry-run` preview. |
| `diff-load-error` | Failed to load or parse the target git diff, patch file, or stdin patch. |
| `empty-diff` | Target diff contains zero reviewable changes after secret and lockfile filtering. |
| `preset-error` | Preset resolution, bundle validation, `--option` application, or envelope `schemaHash` verification failed. |
| `schema-invalid` | Custom JSON Schema failed loading, normalization, or coverage preflight setup. |
| `strict-coverage` | Schema contains fields unsupported by Dissent comparison while `--strict-coverage` is enabled. |
| `model-resolution-error` | Witness route strings or `DISSENT_MODELS` configuration could not be resolved. |
| `missing-api-key` | Required gateway or provider API key environment variable is missing for a configured route. |
| `model-init-error` | Failed to instantiate one or more configured witness language models. |
| `quorum-precheck` | Author exclusion leaves fewer than the minimum 2 required witness models. |
| `author-match` | `--author-model` did not match any requested witness route under `--strict-author-match`. |
| `budget` | Estimated input tokens or worst-case cost exceeded `--max-input-tokens` or `--max-cost` (or pricing is unknown under `--max-cost`). |
| `secret-blocked` | Diff or explicit `-f` context file targets a path on the secret deny list without `--allow-secret-files`. |
| `secret-content` | Credential or private key pattern detected in reviewed diff, context, prompt, or `--cmd` output without `--allow-secret-content`. |
| `evidence-invalid` | Evidence JSON failed loading, pointer binding against the ledger plan, or `--require-offline-receipt` check. |
| `ledger-not-found` | Input ledger or envelope JSON file was not found at the resolved path. |
| `ledger-invalid` | Input ledger file is malformed JSON or missing required `plan`, `witnesses`, or `quorum` fields. |
| `worktree-error` | Failed to create or check out an isolated temporary git worktree for `--check`. |
| `corroborate-failed` | Unexpected runtime failure returned by `corroborate()` during witness dispatch. |
| `adjudicate-failed` | Underlying `adjudicate()` reconciliation call failed. |
| `skill-error` | Reserved error code for `skill` command installation or bundle failures. |
| `init-error` | Reserved error code for `init` configuration creation failures. |
| `unexpected-error` | Unhandled exception caught at the CLI entrypoint boundary. |

## Trust & Secrets Model

- **Untrusted repository configs:** Global config (`~/.config/dissent/config.json`) is trusted. A repository-local `.dissentrc.json` (contained via `git rev-parse --show-toplevel`) is **untrusted by default**: sensitive keys (`models`, `compare`, `schema`, `preset`, `gateQuorum`, `checks`, `ignorePatterns`) are ignored/logged under `configOverrides`, `failOn` can only tighten monotonically (never weaken from `clear`/`warnings`), and numeric caps (`maxDiffBytes`, `maxContextBytes`, `timeout`, `maxRetries`, `maxConcurrency`, `maxOutputTokens`) can only tighten below global ceilings unless `--trust-repo-config` is explicitly passed. `autoCheck` is **never** read from repo-local `.dissentrc.json` even with `--trust-repo-config` (CLI or global config only), and repo-local `checks` only executes when both `--trust-repo-config` and `--auto-check` are passed. MCP ignores both global `autoCheck` and config `checks`, enforcing `--allow-check` per command.
- **Warning on `--auto-check` trust & fresh worktrees:** `--auto-check` executes repo-authored script bodies (such as `package.json` `"typecheck"`, `"lint"`, and `"test"`, skipping `watch`/`interactive`/`dev` names and the `npm init` placeholder); opting in chooses to run them, it does **not** make them safe on **untrusted local clones** or **fork PRs in CI**. Inspect the reviewed-revision preview with `--auto-check --dry-run` first. Because isolated `--worktree` checkouts do not install dependencies (`node_modules`, `.venv`, `target/`), `--auto-check --worktree` will typically report `env-missing` (exit `1`, before LLM spend, unless another check fails with a real code error -> exit `4`) for Node and Python repos until an opt-in setup step is added. Multi-check results appear in `CliEnvelope.checks` and `Evidence[]`.
- **Direct vs. Gateway routing & pre-flight:** Routes default to Vercel AI Gateway (`AI_GATEWAY_API_KEY`). Direct routing (`direct:<provider>/<modelId>`) never falls back silently between keys; local OpenAI-compatible endpoints use `OLLAMA_API_KEY`, `VLLM_API_KEY`, and `OPENAI_COMPATIBLE_API_KEY`. On live runs with gateway routes and `AI_GATEWAY_API_KEY` set, `dissent-cli` automatically fetches the public `/v1/models` catalog (cached with a 24-hour TTL; default `--dry-run` remains offline unless `--fetch-pricing` is passed). Gateway capability pre-flight warns (never hard-fails) if gateway metadata lacks `structured-output` or for `direct:` routes without gateway metadata. Tiered gateway models (`input_tiers` / `output_tiers`) are priced at their highest tier for worst-case `--max-cost` enforcement, while `OFFLINE_MODEL_PRICING` remains the zero-network fallback. HTTP `403` stays fatal and surfaces a paid-credit/billing hint distinguishing it from HTTP `401` auth failures. Use `--output <path>` on `review`, `ask`, or `adjudicate` to write UTF-8 output cleanly without Windows PowerShell 5.1 `>` UTF-16LE BOM corruption.
- **Path & content secret filtering:** `.env*` (excluding `.env.example`, `.env.sample`, `.env.template`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` (with optional extensions), `.npmrc`, `.netrc`, `credentials*`, `secrets*`, `.dockercfg`, and binary files (including both sides of git renames) are stripped before reading/sending prompts (`blockedFiles` in JSON output) unless matched by `--allow-secret-files`. Raw diffs, context files, prompts, and command outputs are scanned for known credential/key patterns before truncation/filtering (exit `1`, `error.code: "secret-content"`, override with `--allow-secret-content`), after blocked secret paths abort with `secret-blocked`.
- **Child check env scrubbing & containment:** `--check` runs with an allowlisted environment (`PATH`, `HOME`, `TMPDIR`, `CI=1`, `NODE_ENV`, plus standard language toolchain variables such as `NVM_DIR`, `FNM_DIR`, `VOLTA_HOME`, `PYENV_ROOT`, `VIRTUAL_ENV`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GOROOT`, `JAVA_HOME`, `PNPM_HOME`) unless `--check-env-inherit` is passed, and `--check-cwd` is strictly contained within the active repository/worktree root.
- **MCP adjudication hardening:** `dissent_adjudicate` rejects non-gating `ask` runs, re-verifies `diffSha` against the current diff (reloading with the original `includeLockfiles`, `maxDiffBytes`, and `noNoiseReduction` options), runs `base`/`pr` checks inside isolated temporary worktrees, refuses client-supplied `evidence` by default, propagates `truncated` / `partial`, and treats client evidence (including structural `offline-verification-v1` receipts) as non-gating (`exitCode != 0`) without a server-executed allowlisted `check`.

## Limits

- **Heuristic content secret scanning:** Pattern matching catches common key/token prefixes and assignments in reviewed content, but cannot guarantee detection of arbitrary high-entropy or custom-formatted secrets.
- **Prompt injection from reviewed diffs:** Untrusted diffs and context files are wrapped in random per-message `UNTRUSTED_DATA_<nonce>` delimiters and passed to model witnesses as data, yet adversarial content can still attempt to influence witness reasoning.
- **Minority dissent vs. majority blocking (`majority` default quorum):** Gating presets (`code-review`, `security-audit`) default to `majority` quorum (`> N/2` triggers hard unsuppressible `blocked`, exit `2`; override via `--gate-quorum <any|majority|all>`). A minority or 50/50 split on a critical field still exits `2` with `status: "review-required"` (suppressible via `--no-epistemic-exit`), and `>= 50%` `contextSufficient: false` escalates to `review-required`. Self-contradictory witness outputs never lose a blocking vote, are excluded from clearing quorum, and are surfaced in `consistencyWarnings`. Witnesses hitting `finishReason: "length"` report output-budget exhaustion (`outputTokens`, `reasoningTokens`, `maxOutputTokens`) in `truncatedWitnesses` (default `maxOutputTokens: 8192`), and lowering `--max-output-tokens` below `8192` on a reasoning model emits a budget warning.
