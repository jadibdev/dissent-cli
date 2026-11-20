import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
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

export interface DiffMetadata {
  sha256: string;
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
): {
  diffText: string;
  untrackedFiles: string[];
  blockedFiles: string[];
} {
  let statusOut: string;
  try {
    statusOut = execSync("git status --porcelain", {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  } catch {
    return { diffText: "", untrackedFiles: [], blockedFiles: [] };
  }

  const lines = statusOut.split(/\r?\n/);
  const untrackedFiles: string[] = [];
  const blockedFiles: string[] = [];
  let diffText = "";

  for (const line of lines) {
    if (line.startsWith("?? ")) {
      const filePath = line.slice(3).trim().replace(/^"|"$/g, "");
      const fullPath = path.resolve(repoRoot, filePath);
      if (!fs.existsSync(fullPath)) continue;

      const isAllowed = allowSecretFiles.some((g) => filePath === g || filePath.endsWith(g));
      if (!isAllowed && (isSecretPath(filePath) || isBinaryPath(filePath))) {
        blockedFiles.push(filePath);
        continue;
      }

      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) continue;
        const buf = fs.readFileSync(fullPath);
        if (isBinaryContent(buf)) {
          blockedFiles.push(filePath);
          continue;
        }
        const text = buf.toString("utf8");
        const textLines = text.split(/\r?\n/);

        untrackedFiles.push(filePath);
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
  }

  return { diffText, untrackedFiles, blockedFiles };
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
  const maxDiffBytes = options.maxDiffBytes ?? 120_000;
  const allowSecretFiles = options.allowSecretFiles ?? [];

  let rawDiff = "";
  let target: DiffMetadata["target"] = "working-tree";
  let untrackedIncluded = false;
  const baseSha: string | undefined = options.base;

  if (options.stdin) {
    target = "stdin";
    rawDiff = fs.readFileSync(0, "utf8");
  } else if (options.patchFile) {
    target = "patch-file";
    rawDiff = fs.readFileSync(path.resolve(cwd, options.patchFile), "utf8");
  } else if (options.pr) {
    target = "pr";
    rawDiff = execSync(`gh pr diff ${options.pr}`, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  } else if (options.base) {
    target = "base";
    rawDiff = execSync(`git diff ${options.base}...HEAD`, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  } else if (options.staged) {
    target = "staged";
    rawDiff = execSync("git diff --cached", { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString(
      "utf8",
    );
  } else {
    target = "working-tree";
    try {
      rawDiff = execSync("git diff HEAD", { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString(
        "utf8",
      );
    } catch {
      // Empty repo or unborn branch without commits
      rawDiff = "";
    }
    // Append untracked files
    const untracked = getUntrackedFilesDiff(cwd, allowSecretFiles);
    if (untracked.diffText) {
      rawDiff += `\n${untracked.diffText}`;
      untrackedIncluded = true;
    }
  }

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
  let truncated = false;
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
    meta: {
      sha256,
      base: baseSha,
      head: undefined,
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
}

export function loadContext(options: LoadContextOptions = {}): LoadedContextResult {
  const cwd = options.cwd ?? process.cwd();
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
    const fullPath = path.resolve(cwd, relPath);
    if (!fs.existsSync(fullPath)) continue;

    try {
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) continue;

      const buf = fs.readFileSync(fullPath);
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
