import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { runCheckCommand, buildSafeChildEnv } from "./check-runner.js";
import {
  stripLockfilesFromDiff,
  filterSecretsFromDiff,
  loadDiff,
  loadContext,
  getUntrackedFilesDiff,
} from "./context-loader.js";
import { parsePointer, normalizePath, validateEvidenceAgainstPlan } from "./evidence-loader.js";
import { main } from "../cli-app.js";
import { EXIT_CODES } from "./exit-codes.js";

describe("context-loader.ts, check-runner.ts & evidence-loader.ts", () => {
  describe("check-runner.ts", () => {
    it("buildSafeChildEnv scrubs API keys and secret tokens", () => {
      const originalEnv = { ...process.env };
      try {
        process.env["AI_GATEWAY_API_KEY"] = "secret-gateway-key";
        process.env["OPENAI_API_KEY"] = "secret-openai-key";
        process.env["GH_TOKEN"] = "secret-gh-token";
        process.env["MY_SECRET_AUTH"] = "super-secret";
        process.env["SAFE_VAR"] = "allowed-value";
        process.env["CI"] = "true";
        process.env["NODE_ENV"] = "production";

        const childEnv = buildSafeChildEnv({});
        expect(childEnv["AI_GATEWAY_API_KEY"]).toBeUndefined();
        expect(childEnv["OPENAI_API_KEY"]).toBeUndefined();
        expect(childEnv["GH_TOKEN"]).toBeUndefined();
        expect(childEnv["MY_SECRET_AUTH"]).toBeUndefined();
        expect(childEnv["CI"]).toBe("1");
        expect(childEnv["NODE_ENV"]).toBe("test");
      } finally {
        process.env = originalEnv;
      }
    });

    it("runs successful command and captures pass outcome", async () => {
      const res = await runCheckCommand('node -e "process.exit(0)"');
      expect(res.outcome).toBe("pass");
      expect(res.exitCode).toBe(0);
    });

    it("runs failing command and captures fail outcome", async () => {
      const res = await runCheckCommand('node -e "process.exit(1)"');
      expect(res.outcome).toBe("fail");
      expect(res.exitCode).toBe(1);
    });

    it("maps non-existent command to outcome: unknown", async () => {
      const res = await runCheckCommand("this-command-does-not-exist-xyz-12345");
      expect(res.outcome).toBe("unknown");
    });

    it("caps output to 4 KB and marks truncated", async () => {
      const res = await runCheckCommand("node -e \"console.log('a'.repeat(8192))\"");
      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(4096);
    });
  });

  describe("context-loader.ts diff cleaning", () => {
    it("strips lockfile diff chunks while preserving code diffs", () => {
      const diff = `diff --git a/src/index.ts b/src/index.ts
--- a/src/index.ts
+++ b/src/index.ts
@@ -1 +1 @@
-old
+new
diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -1 +1 @@
-lockold
+locknew
`;

      const { stripped, omittedFiles } = stripLockfilesFromDiff(diff);
      expect(stripped).toContain("src/index.ts");
      expect(stripped).not.toContain("pnpm-lock.yaml");
      expect(omittedFiles).toContain("pnpm-lock.yaml");
    });

    it("strips secret file diff chunks", () => {
      const diff = `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1 +1 @@
+code
diff --git a/.env.local b/.env.local
--- a/.env.local
+++ b/.env.local
@@ -1 +1 @@
+SECRET=123
`;

      const { filtered, blockedFiles } = filterSecretsFromDiff(diff);
      expect(filtered).toContain("src/auth.ts");
      expect(filtered).not.toContain(".env.local");
      expect(blockedFiles).toContain(".env.local");
    });
  });

  describe("evidence-loader.ts RFC 6901 pointer validator", () => {
    it("parses and normalizes RFC 6901 JSON pointers", () => {
      expect(parsePointer("")).toEqual([]);
      expect(parsePointer("/")).toEqual([]);
      expect(parsePointer("/hasBlockingIssue")).toEqual(["hasBlockingIssue"]);
      expect(parsePointer("/deep/nested~1path/key~0value")).toEqual([
        "deep",
        "nested/path",
        "key~value",
      ]);

      expect(normalizePath("/hasBlockingIssue")).toBe("/hasBlockingIssue");
      expect(normalizePath("/foo~1bar")).toBe("/foo~1bar");
    });

    it("rejects invalid JSON pointers without leading slash", () => {
      expect(() => parsePointer("hasBlockingIssue")).toThrow(/must start with leading '\/'/);
    });

    it("validates evidence pointers against ledger plan fields", () => {
      const planFields = {
        "/hasBlockingIssue": {},
        "/weakensTests": {},
      };

      const evidence = [
        {
          source: "unit-test",
          outcome: "pass" as const,
          claim: { path: "/hasBlockingIssue", value: false },
        },
        {
          source: "bad-evidence",
          outcome: "fail" as const,
          claim: { path: "/unknownField", value: true },
        },
      ];

      const { valid, unbound } = validateEvidenceAgainstPlan(evidence, planFields);
      expect(valid.length).toBe(1);
      expect(unbound.length).toBe(1);
      expect(unbound[0]?.reason).toContain("unknown-path: pointer '/unknownField'");
    });
  });

  describe("git, diff, and symlink integrity (Phase 3)", () => {
    it("handles untracked filenames with spaces, records sourceSha256 vs sha256, and reads staged context via gitRev", () => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-p3-"));
      try {
        execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.com"], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });

        fs.writeFileSync(path.join(tmpRepo, "app.ts"), "export const v = 1;\n", "utf8");
        execFileSync("git", ["add", "app.ts"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "ignore" });

        // Untracked file with spaces
        fs.writeFileSync(path.join(tmpRepo, "my file.ts"), "export const s = 1;\n", "utf8");
        const untracked = getUntrackedFilesDiff(tmpRepo);
        expect(untracked.untrackedFiles).toContain("my file.ts");

        // Stage a change + lockfile, then leave an unstaged edit in working tree
        fs.writeFileSync(path.join(tmpRepo, "app.ts"), "export const v = 2; // staged\n", "utf8");
        fs.writeFileSync(
          path.join(tmpRepo, "package-lock.json"),
          '{"lockfileVersion":3}\n',
          "utf8",
        );
        execFileSync("git", ["add", "app.ts", "package-lock.json"], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        fs.writeFileSync(
          path.join(tmpRepo, "app.ts"),
          "export const v = 999; // unstaged dirty\n",
          "utf8",
        );

        const diffRes = loadDiff({ cwd: tmpRepo, staged: true });
        expect(diffRes.meta.head).toMatch(/^[0-9a-f]{40}$/);
        expect(diffRes.meta.sourceSha256).not.toBe(diffRes.meta.sha256);
        expect(diffRes.rawPatchText).toContain("package-lock.json");
        expect(diffRes.diffText).not.toContain("package-lock.json");

        // H7: gitRev: "" reads staged index content, not unstaged working tree edit
        const ctxRes = loadContext({
          cwd: tmpRepo,
          changedFiles: ["app.ts"],
          gitRev: "",
        });
        expect(ctxRes.contextText).toContain("v = 2; // staged");
        expect(ctxRes.contextText).not.toContain("v = 999; // unstaged dirty");
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });

    it("refuses --staged --check when working tree has unstaged modifications without --worktree", async () => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-staged-dirty-"));
      try {
        execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.com"], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });

        fs.writeFileSync(path.join(tmpRepo, "a.ts"), "export const x = 1;\n", "utf8");
        execFileSync("git", ["add", "a.ts"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "ignore" });

        fs.writeFileSync(path.join(tmpRepo, "a.ts"), "export const x = 2;\n", "utf8");
        execFileSync("git", ["add", "a.ts"], { cwd: tmpRepo, stdio: "ignore" });
        fs.writeFileSync(path.join(tmpRepo, "a.ts"), "export const x = 3;\n", "utf8");

        const origCwd = process.cwd();
        process.chdir(tmpRepo);
        let err = "";
        try {
          const code = await main(["review", "--staged", "--check", "node -e 'process.exit(0)'"], {
            stdout: () => {},
            stderr: (m) => (err += m),
            modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          });
          expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
          expect(err).toContain("unstaged working-tree modifications");
        } finally {
          process.chdir(origCwd);
        }
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });

    it("skips path-escaping files in loadContext (H8)", () => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-escape-"));
      try {
        const outside = path.join(os.tmpdir(), `outside-secret-${Date.now()}.txt`);
        fs.writeFileSync(outside, "TOP_SECRET_DATA", "utf8");
        try {
          const relOutside = path.relative(tmpRepo, outside);
          const ctx = loadContext({ cwd: tmpRepo, files: [relOutside] });
          expect(ctx.contextFiles).toEqual([]);
          expect(ctx.contextText).not.toContain("TOP_SECRET_DATA");
        } finally {
          fs.rmSync(outside, { force: true });
        }
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });

    it("sets truncated: true when untracked files exceed total maxDiffBytes cap", () => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-untracked-cap-"));
      try {
        execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.com"], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });

        fs.writeFileSync(path.join(tmpRepo, "init.ts"), "export const a = 1;\n", "utf8");
        execFileSync("git", ["add", "init.ts"], { cwd: tmpRepo, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "ignore" });

        fs.writeFileSync(path.join(tmpRepo, "big1.ts"), "x".repeat(600), "utf8");
        fs.writeFileSync(path.join(tmpRepo, "big2.ts"), "y".repeat(600), "utf8");

        const diffRes = loadDiff({ cwd: tmpRepo, maxDiffBytes: 700 });
        expect(diffRes.meta.truncated).toBe(true);
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });
  });
});
