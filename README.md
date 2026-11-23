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
| `dissent-cli review [target]` | Gating multi-model review on working-tree diff, `--staged`, `--base <ref>`, `--pr <number>`, patch file, or `-` (`--stdin`). Supports `--check <cmd>`, `--evidence <path>`, `--worktree`, `--preset <name>`, `--schema <json\|path>`, `--format json`. |
| `dissent-cli ask "<question>"` | Non-gating multi-model Q&A (`--prompt-file`, `--stdin`, `-f <path>`, `--cmd <cmd>`). Never exits `2` or `4`. |
| `dissent-cli adjudicate <ledger.json>` | Reconcile `--evidence` or `--check` against a saved `dissent-cli/1` envelope (or raw ledger with `--preset <name>`), re-evaluating the preset verdict gate. |
| `dissent-cli presets [name]` | List available versioned presets (`code-review`, `security-audit`, `bug-diagnosis`, `architecture-decision`, `ask-general`) or print a preset bundle. |
| `dissent-cli init` | Write global config (`~/.config/dissent/config.json`) by default, or non-sensitive project config (`.dissentrc.json`) with `--project`. |
| `dissent-cli mcp` | Start the hardened stdio MCP server (`dissent_review`, `dissent_ask`, `dissent_adjudicate`, `dissent_list_presets`) with `--workspace <dir>` and `--allow-check <cmd>`. |
| `dissent-cli skill` | Print or install the bundled `SKILL.md` (`--install claude\|codex\|antigravity\|print`, `--scope user\|project`). |

## Exit Codes

Precedence: `1` (argument/config/safety error) -> `130` (`SIGINT`/`SIGTERM`) -> `3` (zero answered witnesses / unexpected runtime failure) -> `4` (`rejected`) -> `2` (`blocked` [never suppressed] / epistemic attention) -> `0` (clean).

| Code | Status | Meaning |
|---|---|---|
| `0` | `clear`, `warnings`, `confirmed`, `non-gating` | Clean completion within `--fail-on` threshold (or non-gating `ask` with `>= 1` answered witness). |
| `1` | — | Invalid CLI arguments, schema/config error, missing API key, empty diff after filtering, `< 2` witnesses after author exclusion, or unbound evidence pointers. |
| `2` | `blocked`, `review-required`, `insufficient-quorum`, `uncertain` | **Verdict gate hit** (`blocked`, e.g. `hasBlockingIssue`/`securityConcern`/`weakensTests` in `code-review`, or high/critical `hasVulnerability` in `security-audit`; **never** suppressed by `--no-epistemic-exit`), or epistemic attention (`review-required`, `answered === 1`, `uncertain`, truncated diff; suppressible via `--no-epistemic-exit`). |
| `3` | `all-failed` | All witnesses failed (`answered === 0`) or unexpected `corroborate()` runtime failure. |
| `4` | `rejected` | Deterministic `--check` or `--evidence` rejected witness claims. Never suppressed by `--no-epistemic-exit`. |
| `130` | — | Interrupted by `SIGINT` / `SIGTERM`. |

## Trust & Secrets Model

- **Untrusted repository configs:** Global config (`~/.config/dissent/config.json`) is trusted. A repository-local `.dissentrc.json` (detected via `git rev-parse --show-toplevel` with path-separator containment) is **untrusted by default**: sensitive keys (`models`, `compare`, `schema`, `preset`, `ignorePatterns`, `checks`, `cmd`, `baseURL`) are blocked and logged under `configOverrides` unless `--trust-repo-config` is explicitly passed.
- **Direct vs. Gateway routing:** Routes default to Vercel AI Gateway (`AI_GATEWAY_API_KEY`). Direct routing (`direct:<provider>/<modelId>`) never falls back silently between keys; local OpenAI-compatible endpoints use `OLLAMA_API_KEY`, `VLLM_API_KEY`, and `OPENAI_COMPATIBLE_API_KEY`.
- **Secrets & binary deny list:** `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` (with optional extensions), `.npmrc`, `.netrc`, `credentials*`, `secrets*`, `.dockercfg`, and binary files are stripped before reading/sending prompts (`blockedFiles` in JSON output) unless matched by `--allow-secret-files`.
- **Child check env scrubbing:** `--check` runs with a minimal allowlisted environment (`PATH`, `HOME`, `TMPDIR`, `CI=1`, `NODE_ENV`) so API keys and tokens are not exposed to checked scripts.

## Limits

- **Path-only secret filtering:** The secrets filter inspects file paths and binary signatures, not secret patterns inside source file contents.
- **Prompt injection from reviewed diffs:** Untrusted diffs and context files are passed to model witnesses as text; adversarial comments or strings in a diff can attempt to influence witness outputs.
- **Single-witness blocking (`any` quorum):** In gating presets (`code-review`, `security-audit`), any single answered witness flagging a blocking condition triggers exit `2` (`blocked`), so noisy or cheap models can produce false-positive blocks.
