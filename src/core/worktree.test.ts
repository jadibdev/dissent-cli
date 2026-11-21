import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createIsolatedWorktree } from "./worktree.js";
import { main } from "../cli-app.js";
import { EXIT_CODES } from "./exit-codes.js";

describe("isolated worktree materialization (Milestone 1B)", () => {
  let tempRepo: string;

  beforeEach(() => {
    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-worktree-test-"));
    // Initialize a dummy git repo with an initial commit
    execFileSync("git", ["init", "-b", "main"], { cwd: tempRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tempRepo,
      stdio: "pipe",
    });

    fs.writeFileSync(path.join(tempRepo, "file.txt"), "initial content\n", "utf8");
    execFileSync("git", ["add", "file.txt"], { cwd: tempRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: tempRepo, stdio: "pipe" });
  });

  afterEach(() => {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: tempRepo, stdio: "pipe" });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempRepo, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("creates an isolated worktree at HEAD and applies a patch cleanly without mutating main repo", async () => {
    const patchContent =
      "diff --git a/file.txt b/file.txt\n" +
      "--- a/file.txt\n" +
      "+++ b/file.txt\n" +
      "@@ -1 +1 @@\n" +
      "-initial content\n" +
      "+patched content\n";

    const session = await createIsolatedWorktree({
      cwd: tempRepo,
      patchText: patchContent,
    });

    expect(fs.existsSync(session.worktreePath)).toBe(true);
    // In isolated worktree: file.txt has patched content
    const worktreeFile = fs.readFileSync(path.join(session.worktreePath, "file.txt"), "utf8");
    expect(worktreeFile.trim()).toBe("patched content");

    // In original repo: file.txt remains untouched
    const originalFile = fs.readFileSync(path.join(tempRepo, "file.txt"), "utf8");
    expect(originalFile.trim()).toBe("initial content");

    // Cleanup session
    await session.cleanup();
    expect(fs.existsSync(session.worktreePath)).toBe(false);
  });

  it("review CLI with patch target and --check refuses without --worktree and succeeds with --worktree", async () => {
    const patchPath = path.join(tempRepo, "test.patch");
    fs.writeFileSync(
      patchPath,
      "diff --git a/file.txt b/file.txt\n" +
        "--- a/file.txt\n" +
        "+++ b/file.txt\n" +
        "@@ -1 +1 @@\n" +
        "-initial content\n" +
        "+patched content\n",
      "utf8",
    );

    // 1. Without --worktree: exits 1 with actionable error
    let err = "";
    const code1 = await main(["review", patchPath, "--check", 'node -e "process.exit(0)"'], {
      cwd: tempRepo,
      stderr: (m) => (err += m),
    });
    expect(code1).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain(
      "without an isolated worktree checkout. Pass --worktree to run in a temporary worktree",
    );

    // 2. With --worktree: passes revision guard
    const code2 = await main(
      ["review", patchPath, "--worktree", "--check", 'node -e "process.exit(0)"', "--dry-run"],
      {
        cwd: tempRepo,
      },
    );
    expect(code2).toBe(EXIT_CODES.CLEAN);
  });
});
