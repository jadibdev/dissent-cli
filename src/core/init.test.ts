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

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-init-test-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("creates .dissentrc.json non-interactively with default model pool and exits 0", () => {
    let out = "";
    let err = "";
    const res = runInit(
      {},
      {
        cwd: tempDir,
        env: { AI_GATEWAY_API_KEY: "dummy-key" },
        stdout: (m) => (out += m),
        stderr: (m) => (err += m),
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const targetPath = path.join(tempDir, ".dissentrc.json");
    expect(fs.existsSync(targetPath)).toBe(true);

    const content = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    expect(content.models).toEqual(DEFAULT_MODEL_POOL);
    expect(out).toContain("Initialized Dissent configuration");
    expect(err).toBe("");
  });

  it("warns on stderr during pre-flight check when AI_GATEWAY_API_KEY is missing without echoing key", () => {
    let err = "";
    const res = runInit(
      {},
      {
        cwd: tempDir,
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
      {},
      {
        cwd: tempDir,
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
      { force: true },
      {
        cwd: tempDir,
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const content = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    expect(content.models).toEqual(DEFAULT_MODEL_POOL);
  });

  it("supports --global flag writing into user config directory", () => {
    const res = runInit(
      { global: true },
      {
        cwd: tempDir,
        isTTY: false,
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(res.configPath).toBeDefined();
    expect(res.configPath).toContain("dissent");
    expect(fs.existsSync(res.configPath!)).toBe(true);

    // Cleanup global test file
    try {
      fs.unlinkSync(res.configPath!);
    } catch {
      // ignore
    }
  });

  it("integrates via main(['init', ...]) CLI seam", async () => {
    let out = "";
    const code = await main(["init", "--force"], {
      cwd: tempDir,
      stdout: (m) => (out += m),
    });

    expect(code).toBe(EXIT_CODES.CLEAN);
    expect(out).toContain("Initialized Dissent configuration");
    const targetPath = path.join(tempDir, ".dissentrc.json");
    expect(fs.existsSync(targetPath)).toBe(true);
  });
});
