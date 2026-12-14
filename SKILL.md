---
name: dissent
description: Multi-model epistemic consensus, automated code review, and deterministic verification.
---

# Dissent: Epistemic Multi-Model Consensus & Verification

Use `dissent-cli` to obtain multi-model consensus, detect critical regressions or security vulnerabilities in code changes, and deterministically adjudicate code review findings using local test suites and linters.

## Core Rules

1. **Zero Target Repository Pollution:**
   - Never add `dissent` or `dissent-cli` to `package.json` of target repositories.
   - Run via `npx -y dissent-cli@<version>` or global installation (`dissent-cli`).

2. **Author Model Exclusion:**
   - Always pass `--author-model <your-model-id>` (e.g. `--author-model openai/gpt-4o` or `--author-model anthropic/claude-3-7-sonnet`).
   - `--exclude-author` is enabled by default whenever `--author-model` is supplied.
   - Always provide at least 3 independent witnesses (or use the verified default pool).

3. **Check & Worktree Safety:**
   - For working tree reviews, pass repeatable `--check "<cmd>"` (with optional `name=cmd` label) or opt-in `--auto-check` (auto-detects Node `typecheck`/`lint`/`test`, `pytest`, `cargo test`, `go test ./...`; preview first with `--auto-check --dry-run`) to deterministically adjudicate findings (`CliEnvelope.checks`).
   - Do **not** run `--auto-check` on untrusted local clones or fork PRs in CI without auditing the reviewed revision's scripts first. Missing `node_modules` or `.venv` in fresh `--worktree` checkouts fails cleanly as `env-missing` (exit `1` before LLM spend, never false exit `4`) unless a real check fails (`4`).
   - For PR diffs (`--pr <number>`), `--base <ref>` on a dirty tree, or patches, pass `--worktree` with `--check` / `--auto-check` so checks execute inside an isolated git worktree rather than dirtying the host workspace.

4. **Semantic Exit Codes & Partial-Review Honesty (Precedence: 1 -> 130/143 -> 3 -> 4 -> 2 -> 0):**
   - **`0`**: `clear`, `warnings`, `confirmed`, or `non-gating` (`ask`). Unreachable when `reviewCoverage.partial` is `true` unless `--no-epistemic-exit` is passed.
   - **`1`**: Configuration, safety, budget, or argument error (invalid flags, bad schemas, secret file or content pattern detected, token/cost cap exceeded, empty diff).
   - **`2`**: Epistemic / review attention required (`blocked` majority verdict gate hit, `review-required` from critical witness split, `>= 50%` insufficient context, or truncated diff, `insufficient-quorum`, or `uncertain`). Passing `--allow-truncate` permits partial-diff dispatch on whole `diff --git` file boundaries, but **always** caps `clear` / `warnings` / `confirmed` at `review-required` (exit `2`, suppressible only with `--no-epistemic-exit`). `blocked` (majority quorum by default, overridable via `--gate-quorum <any|majority|all>`) is **never** suppressed by `--no-epistemic-exit` and overrides `partial: true`. Default `maxOutputTokens` is `8192` (with `truncatedWitnesses` surfaced on `finishReason: "length"`).
   - **`3`**: All providers failed or network timeout with zero answers (`all-failed`).
   - **`4`**: Deterministic rejection (`rejected` — failed `--check` or `--evidence` refuted claims). **Never** suppressed by `--no-epistemic-exit` and overrides `partial: true`.
   - **`130` / `143`**: Interrupted (`SIGINT` `130` / `SIGTERM` `143`), flushing settled partial ledger when available.
   - **`adjudicate` continuity**: `dissent-cli adjudicate` (and MCP `dissent_adjudicate`) preserves `reviewCoverage.partial` / `diff.truncated` from the saved envelope so a partial review can never be upgraded to `confirmed` (exit `0`).

5. **Dynamic Pool Limits & Overrides:**
   - Diff and context limits scale dynamically to the smallest surviving (post-author-exclusion) witness context window, capped at `300,000` bytes (`300 KB`) for diffs, with context receiving remaining input budget.
   - Unknown context windows (including `direct:` local models) fall back to `120,000` bytes (`120 KB`) diff + `120,000` bytes (`120 KB`) context with a `[limits]` warning.
   - Known-window pools always clamp `--max-diff-bytes` / `--max-context-bytes` (even with `--allow-truncate`). Unknown-window pools honour explicit CLI overrides with a `[limits]` warning. Untrusted repo `.dissentrc.json` caps are always monotonically clamped unless `--trust-repo-config` is passed.

6. **`reviewCoverage` & Noise Reduction:**
   - Inspect `reviewCoverage` (`partial`, `totalBytes`, `reviewedBytes`, `limitBytes`, `limitingModel`, `limitingContextWindow`, `context`, `omitted`) on JSON envelopes: `lockfile`, `binary`, `ignore-pattern`, and `rename-only` are policy omissions (`partial: false`), while `budget` diff truncation sets `partial: true`.
   - Git diffs use `--find-renames=50%` by default; exact 100%-similarity renames keep their compact 4-line rename header in `CODE_DIFF`, skip attaching unchanged bodies in `CONTEXT_FILES` unless passed via `-f`, and record `reason: "rename-only"`. Pass `--no-noise-reduction` (`noNoiseReduction: true` in MCP) to pass `--no-renames` and disable `rename-only` skipping.

## Commands

### 1. Code Review
```bash
# Review uncommitted changes against default multi-model pool
dissent-cli review

# Review changes with repeatable named checks or opt-in stack auto-detection
dissent-cli review --check "typecheck=pnpm typecheck" --check "test=pnpm test"
dissent-cli review --auto-check --dry-run

# Review GitHub PR with isolated worktree check
dissent-cli review --pr 123 --worktree --check "pnpm test"

# Review a narrowed base diff or opt into a partial review (caps at review-required, exit 2)
dissent-cli review --base HEAD~1
dissent-cli review --allow-truncate --format json

# Disable git rename detection / pure-rename context skipping
dissent-cli review --no-noise-reduction

# Preview plan, pool limits, and witness routes with zero network calls (or --fetch-pricing for live $0 catalog pricing)
dissent-cli review --dry-run
dissent-cli review --dry-run --fetch-pricing --max-cost 0.50

# Write clean UTF-8 output (safe on Windows PowerShell 5.1)
dissent-cli review --format json --output review.json
```

### 2. Standalone Adjudication
```bash
# Reconcile external test evidence or check against a saved ledger
dissent-cli adjudicate path/to/ledger.json --check "pnpm test" --format json
```

### 3. Non-Gating Technical Consensus
```bash
# Ask questions across multiple models
dissent-cli ask "What are the tradeoffs between optimistic and pessimistic locking in our auth service?" -f src/auth.ts
```

### 4. Configuration
```bash
# Initialize global user config (~/.config/dissent/config.json) with default Gateway pool
dissent-cli init --yes
```

### 5. MCP Server
```bash
# Run stdio MCP server for agent hosts
dissent-cli mcp --workspace . --allow-check "pnpm test"
```
