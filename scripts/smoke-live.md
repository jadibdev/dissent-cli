# Live Smoke Run Guide (Free-Tier Gateway Pool)

Run these three checks manually against the built CLI (`dist/cli.js`) using your `AI_GATEWAY_API_KEY` and the default pool (`openai/gpt-4o-mini`, `google/gemini-2.5-flash`, `zai/glm-4.7-flash`).

## Prerequisites

1. Build the CLI:
   ```powershell
   pnpm build
   New-Item -ItemType Directory -Force -Path smoke | Out-Null
   ```
2. Export your gateway key in your shell (never commit it):
   ```powershell
   $env:AI_GATEWAY_API_KEY = "<your-vercel-ai-gateway-key>"
   ```

## Smoke Commands

### (a) Known-clean diff -> expected exit `0`
```powershell
node dist/cli.js review scripts/smoke-fixtures/clean.diff --format json --max-output-tokens 4096 > smoke/run-a.json
$LASTEXITCODE
```

### (b) Known-bad diff -> expected exit `2` (`status: "blocked"`)
```powershell
node dist/cli.js review scripts/smoke-fixtures/bad.diff --format json --max-output-tokens 4096 > smoke/run-b.json
$LASTEXITCODE
```

### (c) Known-bad diff + failing deterministic `--check` -> expected exit `4` (`status: "rejected"`)
Uses `--worktree` so `--check` runs in an isolated worktree with `bad.diff` applied:
```powershell
node dist/cli.js review scripts/smoke-fixtures/bad.diff --worktree --check "node -e \"process.exit(1)\"" --format json --max-output-tokens 4096 > smoke/run-c.json
$LASTEXITCODE
```

## What to Inspect in `smoke/run-*.json`

1. **Per-witness `hasBlockingIssue` (and `securityConcern` / `weakensTests`):**
   - Check `ledger.witnesses.<label>.output` for each of the 3 witnesses.
   - Verify whether any witness **false-blocks** `smoke/run-a.json` (which would cause `any` quorum to exit `2` on a harmless helper).
2. **`gate.triggeredBy` & `gate.blocked`:**
   - `run-a.json`: `gate.blocked` should be `false` and `gate.triggeredBy` should be `[]` (`status: "clear"` or `"warnings"`, `exitCode: 0`).
   - `run-b.json`: `gate.blocked` should be `true`, `gate.triggeredBy` non-empty, `status: "blocked"`, `exitCode: 2`.
   - `run-c.json`: `adjudication.verdict` should be `"rejected"`, `status: "rejected"`, `exitCode: 4` (deterministic rejection beats `blocked`).
3. **`usage` tokens:**
   - Inspect `usage.totalTokens`, `usage.inputTokens`, and `usage.outputTokens` to confirm `--max-output-tokens 4096` keeps free-tier spend bounded.
