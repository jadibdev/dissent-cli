import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadConfig } from "./config.js";
import { loadPresetBundle } from "./presets.js";
import { isSecretPath, isBinaryPath, filterFiles } from "./secrets-filter.js";

describe("config.ts & secrets-filter.ts", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-config-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("loadConfig untrusted repo boundary", () => {
    it("blocks sensitive keys in repo config when trustRepoConfig is false", () => {
      const configPath = path.join(tempDir, ".dissentrc.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          format: "json",
          compare: { hasBlockingIssue: { onSplit: "info" } },
          schema: "./malicious-schema.json",
          ignorePatterns: ["dist/**"],
        }),
      );

      const loaded = loadConfig({
        cwd: tempDir,
        repoRoot: tempDir,
        trustRepoConfig: false,
      });

      expect(loaded.isRepoConfig).toBe(true);
      expect(loaded.trusted).toBe(false);
      expect(loaded.config.format).toBe("json");
      expect(loaded.config.compare).toBeUndefined();
      expect(loaded.config.schema).toBeUndefined();
      expect(loaded.config.ignorePatterns).toBeUndefined();
      expect(loaded.configOverrides.some((o) => o.includes("[BLOCKED] compare"))).toBe(true);
      expect(loaded.configOverrides.some((o) => o.includes("[BLOCKED] schema"))).toBe(true);
      expect(loaded.configOverrides.some((o) => o.includes("[BLOCKED] ignorePatterns"))).toBe(true);
    });

    it("permits sensitive keys when trustRepoConfig is true", () => {
      const configPath = path.join(tempDir, ".dissentrc.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          format: "text",
          compare: { changesPublicApi: { onSplit: "critical" } },
        }),
      );

      const loaded = loadConfig({
        cwd: tempDir,
        repoRoot: tempDir,
        trustRepoConfig: true,
      });

      expect(loaded.trusted).toBe(true);
      expect(loaded.config.compare).toEqual({ changesPublicApi: { onSplit: "critical" } });
      expect(loaded.configOverrides.some((o) => o.includes("[ALLOWED] compare"))).toBe(true);
    });

    it("throws security error if schema path escapes repository root", () => {
      const configPath = path.join(tempDir, ".dissentrc.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          schema: "../escaped-schema.json",
        }),
      );

      // Create escaped file outside tempDir
      const escapedDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-escape-"));
      const escapedSchema = path.join(escapedDir, "escaped-schema.json");
      fs.writeFileSync(escapedSchema, "{}");

      const relativeEscape = path.relative(tempDir, escapedSchema);
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          schema: relativeEscape,
        }),
      );

      expect(() =>
        loadConfig({
          cwd: tempDir,
          repoRoot: tempDir,
          trustRepoConfig: true,
        }),
      ).toThrow(/Security error: Schema path '.*' escapes repository root/);

      fs.rmSync(escapedDir, { recursive: true, force: true });
    });

    it("blocks models in untrusted repo config, validates with Zod, and merges global config", () => {
      const globalPath = path.join(tempDir, "global-config.json");
      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
          timeout: 45000,
        }),
      );

      const repoDir = path.join(tempDir, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".dissentrc.json"),
        JSON.stringify({
          models: ["evil/cheap-model"],
          format: "json",
        }),
      );

      const loaded = loadConfig({
        cwd: repoDir,
        repoRoot: repoDir,
        trustRepoConfig: false,
        globalConfigPath: globalPath,
      });

      expect(loaded.config.models).toEqual(["openai/gpt-4o-mini", "google/gemini-2.5-flash"]);
      expect(loaded.config.timeout).toBe(45000);
      expect(loaded.config.format).toBe("json");
      expect(loaded.configOverrides.some((o) => o.includes("[BLOCKED] models"))).toBe(true);

      // Invalid Zod schema throws
      fs.writeFileSync(path.join(repoDir, ".dissentrc.json"), JSON.stringify({ timeout: -5 }));
      expect(() =>
        loadConfig({ cwd: repoDir, repoRoot: repoDir, globalConfigPath: globalPath }),
      ).toThrow(/Invalid config/);
    });

    it("enforces path-separator boundary for repoRoot and validates preset IDs/versions", () => {
      const siblingDir = `${tempDir}-sibling`;
      fs.mkdirSync(siblingDir, { recursive: true });
      try {
        const siblingCfg = path.join(siblingDir, ".dissentrc.json");
        fs.writeFileSync(siblingCfg, JSON.stringify({ models: ["openai/gpt-4o-mini"] }));
        const loaded = loadConfig({
          cwd: siblingDir,
          repoRoot: tempDir,
          trustRepoConfig: false,
        });
        expect(loaded.isRepoConfig).toBe(false);
        expect(loaded.trusted).toBe(true);
        expect(loaded.config.models).toEqual(["openai/gpt-4o-mini"]);
      } finally {
        fs.rmSync(siblingDir, { recursive: true, force: true });
      }

      expect(() => loadPresetBundle("../secret")).toThrow(/Invalid preset identifier/);
      expect(() => loadPresetBundle("code-review@999")).toThrow(/version mismatch/);
      expect(loadPresetBundle("code-review@1").id).toBe("code-review");
    });

    it("blocks repo checks without trust, tracks checksFromRepo with trust, and always blocks repo autoCheck", () => {
      const repoDir = path.join(tempDir, "repo-checks");
      const globalPath = path.join(tempDir, "global-cfg.json");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          checks: { lint: "pnpm lint" },
          autoCheck: true,
        }),
      );
      fs.writeFileSync(
        path.join(repoDir, ".dissentrc.json"),
        JSON.stringify({
          checks: { test: "vitest run" },
          autoCheck: true,
        }),
      );

      // Untrusted repo config keeps global checks (checksFromRepo: false) and global autoCheck, blocks repo overrides
      const untrusted = loadConfig({
        cwd: repoDir,
        repoRoot: repoDir,
        trustRepoConfig: false,
        globalConfigPath: globalPath,
      });
      expect(untrusted.checksFromRepo).toBe(false);
      expect(untrusted.config.checks).toEqual({ lint: "pnpm lint" });
      expect(untrusted.configOverrides.some((o) => o.includes("[BLOCKED] checks"))).toBe(true);
      expect(untrusted.configOverrides.some((o) => o.includes("[BLOCKED] autoCheck"))).toBe(true);

      // Even with trustRepoConfig: true, repo autoCheck is STILL blocked; repo checks sets checksFromRepo: true
      const trustedNoGlobal = loadConfig({
        cwd: repoDir,
        repoRoot: repoDir,
        trustRepoConfig: true,
        globalConfigPath: path.join(tempDir, "missing-global.json"),
      });
      expect(trustedNoGlobal.checksFromRepo).toBe(true);
      expect(trustedNoGlobal.config.checks).toEqual({ test: "vitest run" });
      expect(trustedNoGlobal.config.autoCheck).toBeUndefined();
      expect(trustedNoGlobal.configOverrides.some((o) => o.includes("[ALLOWED] checks"))).toBe(
        true,
      );
      expect(trustedNoGlobal.configOverrides.some((o) => o.includes("[BLOCKED] autoCheck"))).toBe(
        true,
      );

      // Global config alone permits autoCheck and checksFromRepo: false
      const globalOnly = loadConfig({
        cwd: tempDir,
        repoRoot: tempDir,
        globalConfigPath: globalPath,
      });
      expect(globalOnly.checksFromRepo).toBe(false);
      expect(globalOnly.config.autoCheck).toBe(true);
      expect(globalOnly.config.checks).toEqual({ lint: "pnpm lint" });
    });
  });

  describe("secrets-filter.ts", () => {
    it("identifies secret files by pattern", () => {
      expect(isSecretPath(".env")).toBe(true);
      expect(isSecretPath(".env.local")).toBe(true);
      expect(isSecretPath(".env.production")).toBe(true);
      expect(isSecretPath("id_rsa")).toBe(true);
      expect(isSecretPath("id_ed25519.pub")).toBe(true);
      expect(isSecretPath("server.key")).toBe(true);
      expect(isSecretPath("cert.pem")).toBe(true);
      expect(isSecretPath(".npmrc")).toBe(true);
      expect(isSecretPath(".netrc")).toBe(true);
      expect(isSecretPath("credentials.json")).toBe(true);

      // Non-secret paths
      expect(isSecretPath("src/index.ts")).toBe(false);
      expect(isSecretPath("package.json")).toBe(false);
      expect(isSecretPath("README.md")).toBe(false);
    });

    it("identifies binary files by extension", () => {
      expect(isBinaryPath("image.png")).toBe(true);
      expect(isBinaryPath("logo.jpg")).toBe(true);
      expect(isBinaryPath("archive.zip")).toBe(true);
      expect(isBinaryPath("bundle.tar.gz")).toBe(true);
      expect(isBinaryPath("binary.exe")).toBe(true);

      expect(isBinaryPath("code.ts")).toBe(false);
      expect(isBinaryPath("doc.md")).toBe(false);
    });

    it("filters secret and binary files unless explicitly allowed", () => {
      const files = [
        "src/auth.ts",
        ".env.local",
        "keys/server.key",
        "docs/logo.png",
        "tests/auth.test.ts",
      ];

      const { allowed, blocked } = filterFiles(files);
      expect(allowed).toEqual(["src/auth.ts", "tests/auth.test.ts"]);
      expect(blocked).toEqual([".env.local", "keys/server.key", "docs/logo.png"]);

      // With specific allowSecretFiles glob
      const overridden = filterFiles(files, {
        allowSecretFiles: [".env.local"],
      });
      expect(overridden.allowed).toContain(".env.local");
      expect(overridden.blocked).not.toContain(".env.local");
    });
  });
});
