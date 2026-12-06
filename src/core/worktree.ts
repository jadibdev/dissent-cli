import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export interface WorktreeSession {
  worktreePath: string;
  cleanup: () => Promise<void>;
}

export interface CreateWorktreeOptions {
  cwd: string;
  baseRef?: string | undefined;
  pr?: string | undefined;
  headSha?: string | undefined;
  patchText?: string | undefined;
}

export interface FetchedPrRef {
  tempRef: string;
  cleanupRef: () => void;
}

function getRepoRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return cwd;
  }
}

function normalizeRemoteUrl(url: string): string {
  return url
    .trim()
    .replace(/\.git$/i, "")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/^ssh:\/\/git@([^/]+)\//, "https://$1/")
    .toLowerCase();
}

export function resolvePrRemoteName(gitRoot: string): string {
  const remoteListRaw = execFileSync("git", ["remote"], {
    cwd: gitRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const remotes = remoteListRaw
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.length === 0) {
    throw new Error("No git remotes configured in repository.");
  }

  try {
    const repoJsonRaw = execFileSync("gh", ["repo", "view", "--json", "url"], {
      cwd: gitRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(repoJsonRaw) as { url?: string };
    if (parsed.url) {
      const targetNorm = normalizeRemoteUrl(parsed.url);
      const verboseRaw = execFileSync("git", ["remote", "-v"], {
        cwd: gitRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const line of verboseRaw.split(/\r?\n/)) {
        const match = line.match(/^(\S+)\s+(\S+)\s+\((?:fetch|push)\)/);
        if (match?.[1] && match?.[2] && normalizeRemoteUrl(match[2]) === targetNorm) {
          return match[1];
        }
      }
    }
  } catch {
    // Fall through to configured git remotes when gh is unavailable
  }

  if (remotes.includes("origin")) {
    return "origin";
  }
  return remotes[0]!;
}

/**
 * Fetches PR head into an isolated unique temporary ref (`refs/dissent-tmp/pr-<n>-<uuid>`)
 * without ever mutating the host working tree or leaving `refs/remotes/origin/pr/<n>`.
 */
export function fetchPrHeadRef(
  gitRoot: string,
  prNumber: string,
  headSha?: string | undefined,
): FetchedPrRef {
  if (!/^[1-9]\d*$/.test(prNumber.trim())) {
    throw new Error(`Invalid PR number '${prNumber}': must be a positive integer.`);
  }
  const cleanPr = prNumber.trim();
  const tempRef = `refs/dissent-tmp/pr-${cleanPr}-${crypto.randomUUID()}`;
  const cleanupRef = () => {
    try {
      execFileSync("git", ["update-ref", "-d", tempRef], {
        cwd: gitRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Ignore already-deleted ref
    }
  };

  let fetched = false;
  let lastErr: unknown;
  try {
    const remote = resolvePrRemoteName(gitRoot);
    try {
      execFileSync("git", ["fetch", "--no-tags", remote, `pull/${cleanPr}/head:${tempRef}`], {
        cwd: gitRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      fetched = true;
    } catch (err) {
      lastErr = err;
      if (headSha && /^[0-9a-f]{7,64}$/i.test(headSha)) {
        try {
          execFileSync("git", ["fetch", "--no-tags", remote, `${headSha}:${tempRef}`], {
            cwd: gitRoot,
            stdio: ["ignore", "pipe", "pipe"],
          });
          fetched = true;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
  } catch (err) {
    lastErr = err;
  }

  if (!fetched && headSha && /^[0-9a-f]{7,64}$/i.test(headSha)) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${headSha}^{commit}`], {
        cwd: gitRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      execFileSync("git", ["update-ref", tempRef, headSha], {
        cwd: gitRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      fetched = true;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!fetched) {
    cleanupRef();
    throw new Error(
      `Failed to fetch PR #${cleanPr} head without mutating host checkout: ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`,
    );
  }

  return { tempRef, cleanupRef };
}

export async function createIsolatedWorktree(
  options: CreateWorktreeOptions,
): Promise<WorktreeSession> {
  const { cwd, baseRef, pr, headSha, patchText } = options;
  const gitRoot = getRepoRoot(cwd);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-worktree-"));
  let prFetch: FetchedPrRef | undefined;

  try {
    let commitOrBranch = baseRef ?? "HEAD";
    if (pr) {
      prFetch = fetchPrHeadRef(gitRoot, pr, headSha);
      commitOrBranch = prFetch.tempRef;
    }

    // Create detached worktree at target revision
    execFileSync("git", ["worktree", "add", "--detach", tempDir, commitOrBranch], {
      cwd: gitRoot,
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
          cwd: gitRoot,
          stdio: "pipe",
        });
      } catch {
        try {
          execFileSync("git", ["worktree", "prune"], { cwd: gitRoot, stdio: "pipe" });
        } catch {
          // ignore
        }
      }
      if (prFetch) {
        prFetch.cleanupRef();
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
    try {
      execFileSync("git", ["worktree", "remove", "--force", tempDir], {
        cwd: gitRoot,
        stdio: "pipe",
      });
    } catch {
      // ignore
    }
    if (prFetch) {
      prFetch.cleanupRef();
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
