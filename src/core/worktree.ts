import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface WorktreeSession {
  worktreePath: string;
  cleanup: () => Promise<void>;
}

export interface CreateWorktreeOptions {
  cwd: string;
  baseRef?: string | undefined;
  pr?: string | undefined;
  patchText?: string | undefined;
}

export async function createIsolatedWorktree(
  options: CreateWorktreeOptions,
): Promise<WorktreeSession> {
  const { cwd, baseRef, pr, patchText } = options;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-worktree-"));

  try {
    let commitOrBranch = baseRef ?? "HEAD";
    if (pr) {
      // Fetch PR ref into a local temporary ref
      try {
        execFileSync("git", ["fetch", "origin", `pull/${pr}/head:refs/remotes/origin/pr/${pr}`], {
          cwd,
          stdio: "pipe",
        });
        commitOrBranch = `origin/pr/${pr}`;
      } catch {
        // Fallback: try gh pr checkout or view if git fetch fails
        try {
          execFileSync("gh", ["pr", "checkout", pr, "--detach"], {
            cwd,
            stdio: "pipe",
          });
          commitOrBranch = "HEAD";
        } catch (e) {
          throw new Error(
            `Failed to fetch PR #${pr} for worktree checkout: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }

    // Create detached worktree
    execFileSync("git", ["worktree", "add", "--detach", tempDir, commitOrBranch], {
      cwd,
      stdio: "pipe",
    });

    // If patchText provided, apply it inside the isolated worktree
    if (patchText && patchText.trim().length > 0) {
      const patchFilePath = path.join(tempDir, ".dissent-applied.patch");
      fs.writeFileSync(patchFilePath, patchText, "utf8");
      try {
        execFileSync("git", ["apply", "--whitespace=nowarn", patchFilePath], {
          cwd: tempDir,
          stdio: "pipe",
        });
      } finally {
        try {
          fs.unlinkSync(patchFilePath);
        } catch {
          // ignore
        }
      }
    }

    const cleanup = async () => {
      try {
        execFileSync("git", ["worktree", "remove", "--force", tempDir], {
          cwd,
          stdio: "pipe",
        });
      } catch {
        // Fallback cleanup
        try {
          execFileSync("git", ["worktree", "prune"], { cwd, stdio: "pipe" });
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    };

    return {
      worktreePath: tempDir,
      cleanup,
    };
  } catch (err) {
    // Cleanup if failure during setup
    try {
      execFileSync("git", ["worktree", "remove", "--force", tempDir], {
        cwd,
        stdio: "pipe",
      });
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
    throw err;
  }
}
