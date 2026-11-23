import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { isSecretPath, isBinaryPath, isBinaryContent, filterFiles } from "./secrets-filter.js";

export const LOCKFILE_NAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "Gemfile.lock",
  "bun.lockb",
  "bun.lock",
]);

const MAX_GIT_BUFFER = 50 * 1024 * 1024; // 50 MB
const MAX_UNTRACKED_FILE_BYTES = 1024 * 1024; // 1 MB per untracked file

function isUnbornHeadError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? "")}`
      : String(err);
  return (
    /unknown revision/i.test(msg) ||
    /bad revision 'HEAD'/i.test(msg) ||
    /ambiguous argument 'HEAD'/i.test(msg) ||
    /needed a single revision/i.test(msg)
  );
}

export function resolveGitRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return cwd;
  }
}

function resolveSafeRepoFile(rootDir: string, relPath: string): string | null {
  try {
    const rootReal = fs.realpathSync(rootDir);
    const candidate = path.resolve(rootDir, relPath);
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || lstat.isDirectory()) {
      return null;
    }
    const candidateReal = fs.realpathSync(candidate);
    const rel = path.relative(rootReal, candidateReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

export interface DiffMetadata {
  sha256: string;
  sourceSha256?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  target: "working-tree" | "staged" | "base" | "pr" | "patch-file" | "stdin";
  reviewedBytes: number;
  truncated: boolean;
  untrackedIncluded: boolean;
  omittedFiles: string[];
  blockedFiles: string[];
}

export interface LoadedDiffResult {
  diffText: string;
  rawPatchText: string;
  meta: DiffMetadata;
  changedFiles: string[];
}

export interface LoadedContextResult {
  contextText: string;
  contextFiles: string[];
  contextBytes: number;
  blockedFiles: string[];
}

export function stripLockfilesFromDiff(diffText: string): {
  stripped: string;
  omittedFiles: string[];
} {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const omittedFiles: string[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const match = chunk.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/m);
    if (match && match[1]) {
      const fileName = path.basename(match[1]);
      if (LOCKFILE_NAMES.has(fileName)) {
        omittedFiles.push(match[1]);
        continue;
      }
    }
    remaining.push(chunk);
  }

  return { stripped: remaining.join(""), omittedFiles };
}

export function filterSecretsFromDiff(
  diffText: string,
  allowSecretFiles: string[] = [],
): { filtered: string; blockedFiles: string[] } {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const blockedFiles: string[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const match = chunk.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/m);
    if (match && match[1]) {
      const filePath = match[1];
      const isAllowed = allowSecretFiles.some((g) => filePath === g || filePath.endsWith(g));
      if (!isAllowed && (isSecretPath(filePath) || isBinaryPath(filePath))) {
        blockedFiles.push(filePath);
        continue;
      }
    }
    remaining.push(chunk);
  }

  return { filtered: remaining.join(""), blockedFiles };
}

export function getUntrackedFilesDiff(
  repoRoot: string,
  allowSecretFiles: string[] = [],
  maxUntrackedTotalBytes = 5 * 1024 * 1024,
): {
  diffText: string;
  untrackedFiles: string[];
  blockedFiles: string[];
  truncated: boolean;
} {
  let lsOut: Buffer;
  try {
    lsOut = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repoRoot,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return { diffText: "", untrackedFiles: [], blockedFiles: [], truncated: false };
  }

  const filePaths = lsOut
    .toString("utf8")
    .split("\0")
    .map((p) => p.trim())
    .filter(Boolean);
  const untrackedFiles: string[] = [];
  const blockedFiles: string[] = [];
  let diffText = "";
  let totalBytes = 0;
  let truncated = false;

  for (const filePath of filePaths) {
    const safePath = resolveSafeRepoFile(repoRoot, filePath);
    if (!safePath) continue;

    const isAllowed = allowSecretFiles.some((g) => filePath === g || filePath.endsWith(g));
    if (!isAllowed && (isSecretPath(filePath) || isBinaryPath(filePath))) {
      blockedFiles.push(filePath);
      continue;
    }

    try {
      const stat = fs.lstatSync(safePath);
      if (stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
        blockedFiles.push(filePath);
        truncated = true;
        continue;
      }
      if (totalBytes + stat.size > maxUntrackedTotalBytes) {
        truncated = true;
        break;
      }

      const buf = fs.readFileSync(safePath);
      if (isBinaryContent(buf)) {
        blockedFiles.push(filePath);
        continue;
      }
      const text = buf.toString("utf8");
      const textLines = text.split(/\r?\n/);

      untrackedFiles.push(filePath);
      totalBytes += buf.length;
      diffText += `diff --git a/${filePath} b/${filePath}\n`;
      diffText += `new file mode 100644\n`;
      diffText += `--- /dev/null\n`;
      diffText += `+++ b/${filePath}\n`;
      diffText += `@@ -0,0 +1,${textLines.length} @@\n`;
      for (const l of textLines) {
        diffText += `+${l}\n`;
      }
    } catch {
      // Skip unreadable files
    }
  }

  return { diffText, untrackedFiles, blockedFiles, truncated };
}

export function extractChangedFilesFromDiff(diffText: string): string[] {
  const files = new Set<string>();
  const matches = diffText.matchAll(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/gm);
  for (const m of matches) {
    if (m[2]) {
      files.add(m[2]);
    }
  }
  return Array.from(files);
}

export interface LoadDiffOptions {
  cwd?: string | undefined;
  staged?: boolean | undefined;
  base?: string | undefined;
  pr?: string | undefined;
  patchFile?: string | undefined;
  stdin?: boolean | undefined;
  includeLockfiles?: boolean | undefined;
  maxDiffBytes?: number | undefined;
  allowSecretFiles?: string[] | undefined;
}

export function loadDiff(options: LoadDiffOptions = {}): LoadedDiffResult {
  const cwd = options.cwd ?? process.cwd();
  const gitRoot = resolveGitRoot(cwd);
  const maxDiffBytes = options.maxDiffBytes ?? 120_000;
  const allowSecretFiles = options.allowSecretFiles ?? [];

  let rawDiff = "";
  let target: DiffMetadata["target"] = "working-tree";
  let untrackedIncluded = false;
  let untrackedTruncated = false;
  let baseSha: string | undefined = options.base;
  let headSha: string | undefined;

  const tryRevParse = (ref: string): string | undefined => {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "--end-of-options", ref], {
        cwd: gitRoot,
        encoding: "utf8",
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      return undefined;
    }
  };

  if (options.stdin) {
    target = "stdin";
    rawDiff = fs.readFileSync(0, "utf8");
  } else if (options.patchFile) {
    target = "patch-file";
    rawDiff = fs.readFileSync(path.resolve(cwd, options.patchFile), "utf8");
  } else if (options.pr) {
    target = "pr";
    if (!/^[1-9]\d*$/.test(options.pr.trim())) {
      throw new Error(`Invalid PR number '${options.pr}': must be a positive integer.`);
    }
    rawDiff = execFileSync("gh", ["pr", "diff", options.pr], {
      cwd: gitRoot,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
    try {
      const prViewRaw = execFileSync(
        "gh",
        ["pr", "view", options.pr, "--json", "headRefOid,baseRefOid"],
        {
          cwd: gitRoot,
          encoding: "utf8",
          maxBuffer: MAX_GIT_BUFFER,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const prView = JSON.parse(prViewRaw) as { headRefOid?: string; baseRefOid?: string };
      headSha = prView.headRefOid;
      baseSha = prView.baseRefOid;
    } catch {
      // Optional metadata enrichment
    }
  } else if (options.base) {
    target = "base";
    if (options.base.startsWith("-") || !options.base.trim()) {
      throw new Error(
        `Invalid base ref '${options.base}': ref must not be empty or start with '-'.`,
      );
    }
    try {
      execFileSync(
        "git",
        ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`],
        {
          cwd: gitRoot,
          maxBuffer: MAX_GIT_BUFFER,
          stdio: "ignore",
        },
      );
    } catch {
      throw new Error(`Invalid or unknown base ref '${options.base}'.`);
    }
    rawDiff = execFileSync("git", ["diff", `${options.base}...HEAD`], {
      cwd: gitRoot,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
    baseSha = tryRevParse(`${options.base}^{commit}`) ?? options.base;
    headSha = tryRevParse("HEAD");
  } else if (options.staged) {
    target = "staged";
    rawDiff = execFileSync("git", ["diff", "--cached"], {
      cwd: gitRoot,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
    headSha = tryRevParse("HEAD");
    baseSha = headSha;
  } else {
    target = "working-tree";
    try {
      rawDiff = execFileSync("git", ["diff", "HEAD"], {
        cwd: gitRoot,
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      }).toString("utf8");
      headSha = tryRevParse("HEAD");
      baseSha = headSha;
    } catch (err) {
      if (!isUnbornHeadError(err)) {
        throw err;
      }
      // Empty repo or unborn branch without commits
      rawDiff = "";
    }
    // Append untracked files
    const untracked = getUntrackedFilesDiff(gitRoot, allowSecretFiles, maxDiffBytes);
    if (untracked.diffText) {
      rawDiff += `\n${untracked.diffText}`;
      untrackedIncluded = true;
    }
    if (untracked.truncated) {
      untrackedTruncated = true;
    }
  }

  const sourceSha256 = crypto.createHash("sha256").update(rawDiff).digest("hex");

  // 1. Filter secrets
  const { filtered: noSecretsDiff, blockedFiles } = filterSecretsFromDiff(
    rawDiff,
    allowSecretFiles,
  );

  // 2. Strip lockfiles
  let diffClean = noSecretsDiff;
  let omittedFiles: string[] = [];
  if (!options.includeLockfiles) {
    const lockResult = stripLockfilesFromDiff(noSecretsDiff);
    diffClean = lockResult.stripped;
    omittedFiles = lockResult.omittedFiles;
  }

  // 3. Measure against maxDiffBytes & truncate if necessary
  const reviewedBytes = Buffer.byteLength(diffClean, "utf8");
  let truncated = untrackedTruncated;
  let finalText = diffClean;

  if (reviewedBytes > maxDiffBytes) {
    truncated = true;
    const buf = Buffer.from(diffClean, "utf8");
    finalText = `${buf.subarray(0, maxDiffBytes).toString("utf8")}\n... [diff truncated: exceeded ${maxDiffBytes} bytes]`;
  }

  const sha256 = crypto.createHash("sha256").update(finalText).digest("hex");
  const changedFiles = extractChangedFilesFromDiff(finalText);

  return {
    diffText: finalText,
    rawPatchText: rawDiff,
    meta: {
      sha256,
      sourceSha256,
      base: baseSha,
      head: headSha,
      target,
      reviewedBytes,
      truncated,
      untrackedIncluded,
      omittedFiles,
      blockedFiles,
    },
    changedFiles,
  };
}

export interface LoadContextOptions {
  cwd?: string | undefined;
  contextMode?: "changed-files" | "diff-only" | undefined;
  files?: string[] | undefined;
  changedFiles?: string[] | undefined;
  maxContextBytes?: number | undefined;
  allowSecretFiles?: string[] | undefined;
  gitRev?: string | undefined;
}

export function loadContext(options: LoadContextOptions = {}): LoadedContextResult {
  const cwd = options.cwd ?? process.cwd();
  const gitRoot = resolveGitRoot(cwd);
  const mode = options.contextMode ?? "changed-files";
  const maxBytes = options.maxContextBytes ?? 120_000;
  const allowSecrets = options.allowSecretFiles ?? [];

  if (mode === "diff-only") {
    return { contextText: "", contextFiles: [], contextBytes: 0, blockedFiles: [] };
  }

  const candidateFiles = new Set<string>();

  // Add explicit files
  if (options.files) {
    for (const f of options.files) {
      candidateFiles.add(f);
    }
  }

  // Add changed files
  if (options.changedFiles) {
    for (const f of options.changedFiles) {
      candidateFiles.add(f);
    }
  }

  const { allowed, blocked } = filterFiles(Array.from(candidateFiles), {
    allowSecretFiles: allowSecrets,
  });

  let totalBytes = 0;
  const attachedFiles: string[] = [];
  const textBlocks: string[] = [];

  for (const relPath of allowed) {
    try {
      let buf: Buffer | undefined;

      if (options.gitRev !== undefined) {
        try {
          buf = execFileSync("git", ["show", `${options.gitRev}:${relPath}`], {
            cwd: gitRoot,
            maxBuffer: MAX_GIT_BUFFER,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch {
          // Fall through to safe working-tree read if revision object isn't present locally
        }
      }

      if (!buf) {
        const safePath = resolveSafeRepoFile(gitRoot, relPath);
        if (!safePath) continue;
        buf = fs.readFileSync(safePath);
      }

      if (isBinaryContent(buf)) {
        blocked.push(relPath);
        continue;
      }

      if (totalBytes + buf.length > maxBytes) {
        // Truncate file body to fit within bounds
        const available = Math.max(0, maxBytes - totalBytes);
        if (available > 200) {
          const slice = buf.subarray(0, available).toString("utf8");
          textBlocks.push(
            `--- File: ${relPath} (truncated) ---\n${slice}\n... [content truncated]`,
          );
          attachedFiles.push(relPath);
          totalBytes += available;
        }
        break;
      }

      totalBytes += buf.length;
      attachedFiles.push(relPath);
      textBlocks.push(`--- File: ${relPath} ---\n${buf.toString("utf8")}`);
    } catch {
      // Skip unreadable
    }
  }

  return {
    contextText: textBlocks.join("\n\n"),
    contextFiles: attachedFiles,
    contextBytes: totalBytes,
    blockedFiles: blocked,
  };
}
