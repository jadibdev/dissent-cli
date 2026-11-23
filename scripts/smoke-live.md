# Live Smoke Run Guide (Free-Tier Gateway Pool)

Run these four checks manually against the built CLI (`dist/cli.js`) using your `AI_GATEWAY_API_KEY` and the default pool (`openai/gpt-4o-mini`, `google/gemini-2.5-flash`, `zai/glm-4.7-flash`).

## Prerequisites

1. Build the CLI and create `smoke/` (gitignored):
   ```powershell
   pnpm build
   New-Item -ItemType Directory -Force -Path smoke | Out-Null
   ```
2. Export your gateway key in your shell (never commit it):
   ```powershell
   $env:AI_GATEWAY_API_KEY = "<your-vercel-ai-gateway-key>"
   ```

## Smoke Commands (PowerShell 5.1 — UTF-8 via `cmd /c`)

PowerShell 5.1's `>` writes UTF-16LE, so wrap redirections in `cmd /c` to write valid UTF-8 JSON.

### (a) Known-clean diff -> expected exit `0`
```powershell
cmd /c "node dist/cli.js review scripts/smoke-fixtures/clean.diff --format json --max-output-tokens 4096 > smoke\run-a.json"
echo "exit=$LASTEXITCODE"
```

### (b) Known-bad diff -> expected exit `2` (`status: "blocked"`)
```powershell
cmd /c "node dist/cli.js review scripts/smoke-fixtures/bad.diff --format json --max-output-tokens 4096 > smoke\run-b.json"
echo "exit=$LASTEXITCODE"
```

### (c) Known-bad diff + failing deterministic `--check` -> expected exit `4` (`status: "rejected"`)
Uses `--worktree` and a committed helper (`scripts/smoke-fixtures/fail-check.js`) so `--check` runs cleanly inside the isolated worktree:
```powershell
cmd /c "node dist/cli.js review scripts/smoke-fixtures/bad.diff --worktree --check \"node scripts/smoke-fixtures/fail-check.js\" --format json --max-output-tokens 4096 > smoke\run-c.json"
echo "exit=$LASTEXITCODE"
```

### (d) Real known-good commit (`--base 2dd0c8e`) -> expected exit `0`
Reviews a small, real, known-good diff (`2dd0c8e...HEAD`, under 120 KB). Any `blocked` verdict here counts as a **false positive** from the `any` quorum:
```powershell
cmd /c "node dist/cli.js review --base 2dd0c8e --format json --max-output-tokens 4096 > smoke\run-d.json"
echo "exit=$LASTEXITCODE"
```

<details>
<summary>Git Bash equivalents (writes UTF-8 natively)</summary>

```bash
mkdir -p smoke
export AI_GATEWAY_API_KEY="<your-vercel-ai-gateway-key>"

node dist/cli.js review scripts/smoke-fixtures/clean.diff --format json --max-output-tokens 4096 > smoke/run-a.json; echo "exit=$?"
node dist/cli.js review scripts/smoke-fixtures/bad.diff --format json --max-output-tokens 4096 > smoke/run-b.json; echo "exit=$?"
node dist/cli.js review scripts/smoke-fixtures/bad.diff --worktree --check "node scripts/smoke-fixtures/fail-check.js" --format json --max-output-tokens 4096 > smoke/run-c.json; echo "exit=$?"
node dist/cli.js review --base 2dd0c8e --format json --max-output-tokens 4096 > smoke/run-d.json; echo "exit=$?"
```

</details>

## What to Inspect in `smoke/run-*.json`

1. **Per-witness `hasBlockingIssue` (and `securityConcern` / `weakensTests`):**
   - Check `ledger.witnesses.<label>.output` for each of the 3 witnesses.
   - Verify whether any witness **false-blocks** `smoke/run-a.json` or `smoke/run-d.json` (a block on `(a)` or `(d)` is a false positive under `any` quorum).
2. **`gate.triggeredBy` & `gate.blocked`:**
   - `run-a.json` & `run-d.json`: `gate.blocked` should be `false` and `gate.triggeredBy` should be `[]` (`exitCode: 0`).
   - `run-b.json`: `gate.blocked` should be `true`, `gate.triggeredBy` non-empty, `status: "blocked"`, `exitCode: 2`.
   - `run-c.json`: `adjudication.verdict` should be `"rejected"`, `status: "rejected"`, `exitCode: 4` (deterministic rejection beats `blocked`).
3. **`usage` tokens:**
   - Inspect `usage.totalTokens`, `usage.inputTokens`, and `usage.outputTokens` to confirm `--max-output-tokens 4096` keeps free-tier spend bounded.
