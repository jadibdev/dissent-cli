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
   - For working tree reviews, pass `--check "<test-or-lint-command>"` to deterministically adjudicate findings.
   - For PR diffs (`--pr <number>`), `--base <ref>` on a dirty tree, or patches, pass `--worktree` with `--check` so checks execute inside an isolated git worktree rather than dirtying the host workspace.

4. **Semantic Exit Codes (Precedence: 1 -> 130/143 -> 3 -> 4 -> 2 -> 0):**
   - **`0`**: Clean / confirmed (all checks pass, no critical splits).
   - **`1`**: Configuration, safety, budget, or argument error (invalid flags, bad schemas, secret file or content pattern detected, token/cost cap exceeded).
   - **`2`**: Epistemic / review attention required (`blocked` verdict gate hit, unanimous context insufficient, unresolved critical dissent, uncertain evidence, or truncated diff). Do NOT ignore exit 2 (`blocked` is never suppressed).
   - **`3`**: All providers failed or network timeout with zero answers.
   - **`4`**: Deterministic rejection (failed test suite or check evidence refuted claims). Never ignore exit 4.
   - **`130` / `143`**: Interrupted (`SIGINT` `130` / `SIGTERM` `143`), flushing settled partial ledger when available.

## Commands

### 1. Code Review
```bash
# Review uncommitted changes against default multi-model pool
dissent-cli review

# Review changes with deterministic test verification check
dissent-cli review --check "pnpm test"

# Review GitHub PR with isolated worktree check
dissent-cli review --pr 123 --worktree --check "pnpm test"

# Preview plan and witness routes with zero network calls
dissent-cli review --dry-run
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
# Initialize local .dissentrc.json with verified free-tier default pool
dissent-cli init --yes
```

### 5. MCP Server
```bash
# Run stdio MCP server for agent hosts
dissent-cli mcp --workspace . --allow-check "pnpm test"
```
