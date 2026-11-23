# dissent-cli

Agent-first CLI and MCP server for multi-model verification, code review, and epistemic consensus, built on [`dissent`](https://www.npmjs.com/package/dissent).

## Quick Start

Run without modifying the target repository:

```bash
npx -y dissent-cli@0.1.0 --help
```

Initialize global user configuration (`~/.config/dissent/config.json`) with the default Vercel AI Gateway pool (`openai/gpt-4o-mini`, `google/gemini-2.5-flash`, `zai/glm-4.7-flash`):

```bash
npx -y dissent-cli@0.1.0 init --yes
export AI_GATEWAY_API_KEY="your-key"
```

## Commands

| Command | Purpose |
|---|---|
| `dissent-cli review [target]` | Gating multi-model review on working-tree diff, `--staged`, `--base <ref>`, `--pr <number>`, patch file, or `-` (`--stdin`). Supports `--check <cmd>`, `--check-cwd <dir>`, `--check-timeout <ms>`, `--check-env KEY=VAL`, `--check-env-inherit`, `--show-check-output`, `--evidence <path>`, `--worktree`, `--preset <name>`, `--schema <json\|path>`, `--strict-coverage`, `--max-output-tokens <n>` (default `4096`), `--max-input-tokens <n>`, `--max-cost <usd>`, `--format json`. |
| `dissent-cli ask "<question>"` | Non-gating multi-model Q&A (`--prompt-file`, `--stdin`, `-f <path>`, `--cmd <cmd>`, `--max-output-tokens`, `--max-input-tokens`, `--max-cost`). Never exits `2` or `4`. |
| `dissent-cli adjudicate <ledger.json>` | Reconcile `--evidence` or `--check` against a saved `dissent-cli/1` envelope (or raw ledger with `--preset <name>`), re-evaluating the preset verdict gate and custom `--option` values. |
| `dissent-cli presets [name]` | List available versioned presets (`code-review`, `security-audit`, `bug-diagnosis`, `architecture-decision`, `ask-general`) or print a preset bundle. |
| `dissent-cli init` | Write global config (`~/.config/dissent/config.json`) by default, or non-sensitive project config (`.dissentrc.json`) with `--project`. |
| `dissent-cli mcp` | Start the hardened stdio MCP server (`dissent_review`, `dissent_ask`, `dissent_adjudicate`, `dissent_list_presets`) with `--workspace <dir>`, `--allow-check <cmd>`, and optional `--allow-client-evidence` (non-gating). |
| `dissent-cli skill` | Print or install the bundled `SKILL.md` (`--install claude\|codex\|antigravity\|print`, `--scope user\|project`). |

## Exit Codes

Precedence: `1` (argument/config/safety/budget error) -> `130`/`143` (`SIGINT`/`SIGTERM`) -> `3` (zero answered witnesses / unexpected runtime failure) -> `4` (`rejected`) -> `2` (`blocked` [never suppressed] / epistemic attention / truncated diff) -> `0` (clean).

| Code | Status | Meaning |
|---|---|---|
| `0` | `clear`, `warnings`, `confirmed`, `non-gating` | Clean completion within `--fail-on` threshold (or non-gating `ask` with `>= 1` answered witness). |
| `1` | `error` | Invalid CLI arguments, schema/config/coverage preflight error, missing API key, detected content secret (`--allow-secret-content`), budget exceeded (`--max-input-tokens`/`--max-cost`), empty diff after filtering, `< 2` witnesses after author exclusion, or unbound evidence pointers. |
| `2` | `blocked`, `review-required`, `insufficient-quorum`, `uncertain` | **Verdict gate hit** (`blocked`, e.g. `hasBlockingIssue`/`securityConcern`/`weakensTests` in `code-review`, or high/critical `hasVulnerability` in `security-audit`; **never** suppressed by `--no-epistemic-exit`), or epistemic attention (`review-required`, `answered === 1`, `uncertain`, truncated diff without `--allow-truncate`; suppressible via `--no-epistemic-exit`). |
| `3` | `all-failed` | All witnesses failed (`answered === 0`) or unexpected `corroborate()` runtime failure. |
| `4` | `rejected` | Deterministic `--check` or `--evidence` rejected witness claims. Never suppressed by `--no-epistemic-exit`. |
| `130` | `interrupted` | Interrupted by `SIGINT` (with partial settled ledger flushed when available). |
| `143` | `interrupted` | Interrupted by `SIGTERM` (with partial settled ledger flushed when available). |

## Error Codes (`error.code`)

Under `--format json` (and `CliEnvelope.error.code` in `handleReview` / `handleAdjudicate`), errors emit one of the following machine-readable `CliErrorCode` values:

| Code | Meaning |
|---|---|
| `invalid-argument` | Invalid CLI flag value, missing or unreadable input file, unsafe path escape, or invalid check options. |
| `mutually-exclusive-target` | Multiple diff target flags (`--staged`, `--base`, `--pr`, patch file, `--stdin`) specified together. |
| `check-target-unsafe` | `--check` requested against an external diff (PR/patch/stdin) or dirty working tree without `--worktree`. |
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

- **Untrusted repository configs:** Global config (`~/.config/dissent/config.json`) is trusted. A repository-local `.dissentrc.json` (contained via `git rev-parse --show-toplevel`) is **untrusted by default**: sensitive keys (`models`, `compare`, `schema`, `preset`, `ignorePatterns`) are ignored/logged under `configOverrides`, `failOn` can only tighten monotonically (never weaken from `clear`/`warnings`), and numeric caps (`maxDiffBytes`, `maxContextBytes`, `timeout`, `maxRetries`, `maxConcurrency`, `maxOutputTokens`) can only tighten below global ceilings unless `--trust-repo-config` is explicitly passed.
- **Direct vs. Gateway routing:** Routes default to Vercel AI Gateway (`AI_GATEWAY_API_KEY`). Direct routing (`direct:<provider>/<modelId>`) never falls back silently between keys; local OpenAI-compatible endpoints use `OLLAMA_API_KEY`, `VLLM_API_KEY`, and `OPENAI_COMPATIBLE_API_KEY`.
- **Path & content secret filtering:** `.env*` (excluding `.env.example`, `.env.sample`, `.env.template`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` (with optional extensions), `.npmrc`, `.netrc`, `credentials*`, `secrets*`, `.dockercfg`, and binary files (including both sides of git renames) are stripped before reading/sending prompts (`blockedFiles` in JSON output) unless matched by `--allow-secret-files`. Added diff lines, context files, prompts, and command outputs are also scanned for known credential/key patterns before dispatch (exit `1`, `error.code: "secret-content"`, override with `--allow-secret-content`).
- **Child check env scrubbing & containment:** `--check` runs with an allowlisted environment (`PATH`, `HOME`, `TMPDIR`, `CI=1`, `NODE_ENV`, plus standard language toolchain variables such as `NVM_DIR`, `FNM_DIR`, `VOLTA_HOME`, `PYENV_ROOT`, `VIRTUAL_ENV`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GOROOT`, `JAVA_HOME`, `PNPM_HOME`) unless `--check-env-inherit` is passed, and `--check-cwd` is strictly contained within the active repository/worktree root.
- **MCP adjudication hardening:** `dissent_adjudicate` rejects non-gating `ask` runs, re-verifies `diffSha` against the current diff, runs `base`/`pr` checks inside isolated temporary worktrees, refuses client-supplied `evidence` by default, and treats client evidence (including structural `offline-verification-v1` receipts) as non-gating (`exitCode != 0`) without a server-executed allowlisted `check`.

## Limits

- **Heuristic content secret scanning:** Pattern matching catches common key/token prefixes and assignments in reviewed content, but cannot guarantee detection of arbitrary high-entropy or custom-formatted secrets.
- **Prompt injection from reviewed diffs:** Untrusted diffs and context files are wrapped in random per-message `UNTRUSTED_DATA_<nonce>` delimiters and passed to model witnesses as data, yet adversarial content can still attempt to influence witness reasoning.
- **Single-witness blocking (`any` quorum):** In gating presets (`code-review`, `security-audit`), any single answered witness flagging a blocking condition triggers exit `2` (`blocked`), so noisy or cheap models can produce false-positive blocks.
