import { describe, it, expect } from "vitest";
import { runCheckCommand, buildSafeChildEnv } from "./check-runner.js";
import { stripLockfilesFromDiff, filterSecretsFromDiff } from "./context-loader.js";
import { parsePointer, normalizePath, validateEvidenceAgainstPlan } from "./evidence-loader.js";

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
});
