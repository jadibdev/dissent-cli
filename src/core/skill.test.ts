import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runSkill, getBundledSkillContent } from "./skill.js";
import { main } from "../cli-app.js";
import { EXIT_CODES } from "./exit-codes.js";

describe("skill handler and CLI integration (Milestone 2)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-skill-test-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("locates and reads bundled SKILL.md", () => {
    const content = getBundledSkillContent();
    expect(content).toContain("name: dissent");
    expect(content).toContain("Dissent: Epistemic Multi-Model Consensus & Verification");
  });

  it("prints SKILL.md to stdout by default", () => {
    let out = "";
    const res = runSkill({}, { stdout: (m) => (out += m) });
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(out).toContain("name: dissent");
  });

  it("installs SKILL.md for claude target (project scope & user scope)", () => {
    let out = "";
    const res = runSkill(
      { install: "claude", scope: "project" },
      { cwd: tempDir, stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const dest = path.join(tempDir, ".claude", "skills", "dissent", "SKILL.md");
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.readFileSync(dest, "utf8")).toContain("name: dissent");

    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-skill-home-"));
    try {
      const userRes = runSkill(
        { install: "claude" },
        { cwd: tempDir, homeDir: userDir, stdout: (m) => (out += m) },
      );
      expect(userRes.exitCode).toBe(EXIT_CODES.CLEAN);
      expect(fs.existsSync(path.join(userDir, ".claude", "skills", "dissent", "SKILL.md"))).toBe(
        true,
      );
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  it("installs SKILL.md for codex target", () => {
    let out = "";
    const res = runSkill(
      { install: "codex", scope: "project" },
      { cwd: tempDir, stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const dest = path.join(tempDir, ".codex", "skills", "dissent", "SKILL.md");
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.readFileSync(dest, "utf8")).toContain("name: dissent");
  });

  it("integrates via main(['skill', ...]) CLI seam", async () => {
    let out = "";
    const code = await main(["skill", "--install", "codex", "--scope", "project"], {
      cwd: tempDir,
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const dest = path.join(tempDir, ".codex", "skills", "dissent", "SKILL.md");
    expect(fs.existsSync(dest)).toBe(true);
  });
});
