import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runInit } from "./init.js";
import { main } from "../cli-app.js";
import { EXIT_CODES } from "./exit-codes.js";
import { DEFAULT_MODEL_POOL } from "./models.js";

describe("init handler and CLI integration (Milestone 1B)", () => {
  let tempDir: string;
  let homeDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-init-test-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-init-home-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("defaults to global config with $schema and default model pool", () => {
    let out = "";
    let err = "";
    const res = runInit(
      {},
      {
        cwd: tempDir,
        homeDir,
        env: { AI_GATEWAY_API_KEY: "dummy-key" },
        stdout: (m) => (out += m),
        stderr: (m) => (err += m),
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const targetPath = path.join(homeDir, ".config", "dissent", "config.json");
    expect(fs.existsSync(targetPath)).toBe(true);

    const content = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    expect(content.$schema).toContain("dissentrc.schema.json");
    expect(content.models).toEqual(DEFAULT_MODEL_POOL);
    expect(out).toContain("Initialized Dissent configuration");
    expect(err).toBe("");
  });

  it("supports --project flag writing only $schema and non-sensitive keys", async () => {
    let out = "";
    const res = runInit(
      { project: true },
      {
        cwd: tempDir,
        homeDir,
        env: { AI_GATEWAY_API_KEY: "dummy-key" },
        stdout: (m) => (out += m),
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const targetPath = path.join(tempDir, ".dissentrc.json");
    expect(fs.existsSync(targetPath)).toBe(true);

    const content = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    expect(content.$schema).toContain("dissentrc.schema.json");
    expect(content.format).toBe("text");
    expect(content.failOn).toBe("review-required");
    expect(content.models).toBeUndefined();

    // B1 regression: init --project output must be accepted by review --dry-run
    const patchPath = path.join(tempDir, "test.diff");
    fs.writeFileSync(
      patchPath,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    let revOut = "";
    let revErr = "";
    const revCode = await main(["review", patchPath, "--dry-run"], {
      cwd: tempDir,
      stdout: (m) => (revOut += m),
      stderr: (m) => (revErr += m),
    });
    expect(revCode, revErr).toBe(EXIT_CODES.CLEAN);
    expect(JSON.parse(revOut).dryRun).toBe(true);
  });

  it("warns on stderr during pre-flight check when AI_GATEWAY_API_KEY is missing without echoing key", () => {
    let err = "";
    const res = runInit(
      { project: true },
      {
        cwd: tempDir,
        homeDir,
        env: {}, // no AI_GATEWAY_API_KEY
        stderr: (m) => (err += m),
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(err).toContain("Notice: AI_GATEWAY_API_KEY is not set");
  });

  it("exits 1 if config file already exists and --force is not specified", () => {
    const targetPath = path.join(tempDir, ".dissentrc.json");
    fs.writeFileSync(targetPath, "{}", "utf8");

    let err = "";
    const res = runInit(
      { project: true },
      {
        cwd: tempDir,
        homeDir,
        stderr: (m) => (err += m),
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Configuration file already exists");
  });

  it("overwrites existing config file if --force is specified", () => {
    const targetPath = path.join(tempDir, ".dissentrc.json");
    fs.writeFileSync(targetPath, '{"old": true}', "utf8");

    const res = runInit(
      { project: true, force: true },
      {
        cwd: tempDir,
        homeDir,
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const content = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    expect(content.format).toBe("text");
  });

  it("integrates via main(['init', '--project', '--force']) CLI seam", async () => {
    let out = "";
    const code = await main(["init", "--project", "--force"], {
      cwd: tempDir,
      stdout: (m) => (out += m),
    });

    expect(code).toBe(EXIT_CODES.CLEAN);
    expect(out).toContain("Initialized Dissent configuration");
    const targetPath = path.join(tempDir, ".dissentrc.json");
    expect(fs.existsSync(targetPath)).toBe(true);
  });
});
