import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { CliError } from "./errors.js";
import {
  globMatch,
  isSecretPath,
  isBinaryPath,
  isBinaryContent,
  matchesAllowSecretGlob,
  filterFiles,
} from "./secrets-filter.js";
import { fetchPrHeadRef, type FetchedPrRef } from "./worktree.js";
import { EXIT_CODES } from "./exit-codes.js";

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
export const MAX_RAW_PATCH_BYTES = 10 * 1024 * 1024; // 10 MB

export function truncateUtf8Buffer(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  let walked = 0;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80 && walked < 4) {
    end--;
    walked++;
  }
  return buf.subarray(0, end);
}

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
    const rootReal = fs.realpathSync.native(rootDir);
    const candidate = path.resolve(rootDir, relPath);
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || lstat.isDirectory()) {
      return null;
    }
    const candidateReal = fs.realpathSync.native(candidate);
    const rel = path.relative(rootReal, candidateReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

export function resolveRealPathWithFallback(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync.native(abs);
  }
  const missingParts: string[] = [];
  let current = abs;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return abs;
    }
    missingParts.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...missingParts);
}

function toRepoRelativePosix(rootDir: string, cwd: string, rawPath: string): string | null {
  const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
  const resolved = resolveRealPathWithFallback(candidate);
  const rootReal = resolveRealPathWithFallback(rootDir);
  const rel = path.relative(rootReal, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, "/");
}

function isGlobPattern(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

function matchesAnyGlob(relPath: string, patterns: string[] = []): boolean {
  if (patterns.length === 0) return false;
  return patterns.some((pat) => globMatch(relPath, pat));
}

function listRepoFilesForGlob(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(rootDir, "");
  return results;
}

export function extractDiffChunkPaths(chunk: string): string[] {
  const paths = new Set<string>();
  const diffHeader = chunk.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/m);
  if (diffHeader) {
    if (diffHeader[1] && diffHeader[1] !== "/dev/null") paths.add(diffHeader[1]);
    if (diffHeader[2] && diffHeader[2] !== "/dev/null") paths.add(diffHeader[2]);
  }
  for (const m of chunk.matchAll(/^(?:rename|copy) (?:from|to) (.+?)(?:\r?\n|$)/gm)) {
    if (m[1] && m[1] !== "/dev/null") paths.add(m[1].trim());
  }
  for (const m of chunk.matchAll(/^(?:---|\+\+\+) [ab]\/(.+?)(?:\r?\n|$)/gm)) {
    if (m[1] && m[1] !== "/dev/null") paths.add(m[1].trim());
  }
  return Array.from(paths);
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
  omittedFiles: string[];
  unavailableContextFiles: string[];
}

export function stripLockfilesFromDiff(
  diffText: string,
  ignorePatterns: string[] = [],
): {
  stripped: string;
  omittedFiles: string[];
} {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const omittedFiles: string[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const chunkPaths = extractDiffChunkPaths(chunk);
    const matchedLockfile = chunkPaths.find((p) => LOCKFILE_NAMES.has(path.posix.basename(p)));
    if (matchedLockfile) {
      omittedFiles.push(matchedLockfile);
      continue;
    }
    const matchedIgnored = chunkPaths.find((p) => matchesAnyGlob(p, ignorePatterns));
    if (matchedIgnored) {
      omittedFiles.push(matchedIgnored);
      continue;
    }
    remaining.push(chunk);
  }

  return { stripped: remaining.join(""), omittedFiles };
}

export function filterSecretsFromDiff(
  diffText: string,
  allowSecretFiles: string[] = [],
): { filtered: string; blockedFiles: string[]; binaryOmittedFiles: string[] } {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const blockedFiles: string[] = [];
  const binaryOmittedFiles: string[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const chunkPaths = extractDiffChunkPaths(chunk);

    const secretPath = chunkPaths.find(
      (p) => isSecretPath(p) && !matchesAllowSecretGlob(p, allowSecretFiles),
    );
    if (secretPath) {
      blockedFiles.push(secretPath);
      continue;
    }

    const binPath = chunkPaths.find(
      (p) => isBinaryPath(p) && !matchesAllowSecretGlob(p, allowSecretFiles),
    );
    if (binPath) {
      binaryOmittedFiles.push(binPath);
      continue;
    }

    remaining.push(chunk);
  }

  return { filtered: remaining.join(""), blockedFiles, binaryOmittedFiles };
}

export function getUntrackedFilesDiff(
  repoRoot: string,
  allowSecretFiles: string[] = [],
  maxUntrackedTotalBytes = 5 * 1024 * 1024,
  ignorePatterns: string[] = [],
): {
  diffText: string;
  untrackedFiles: string[];
  blockedFiles: string[];
  omittedFiles: string[];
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
    return {
      diffText: "",
      untrackedFiles: [],
      blockedFiles: [],
      omittedFiles: [],
      truncated: false,
    };
  }

  const filePaths = lsOut
    .toString("utf8")
    .split("\0")
    .map((p) => p.trim())
    .filter(Boolean);
  const untrackedFiles: string[] = [];
  const blockedFiles: string[] = [];
  const omittedFiles: string[] = [];
  let diffText = "";
  let totalBytes = 0;
  let truncated = false;

  for (const filePath of filePaths) {
    const safePath = resolveSafeRepoFile(repoRoot, filePath);
    if (!safePath) continue;

    if (matchesAnyGlob(filePath, ignorePatterns)) {
      omittedFiles.push(filePath);
      continue;
    }

    const isAllowed = matchesAllowSecretGlob(filePath, allowSecretFiles);
    if (!isAllowed && isSecretPath(filePath)) {
      blockedFiles.push(filePath);
      continue;
    }
    if (!isAllowed && isBinaryPath(filePath)) {
      omittedFiles.push(filePath);
      continue;
    }

    try {
      const stat = fs.lstatSync(safePath);
      if (stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
        omittedFiles.push(filePath);
        truncated = true;
        continue;
      }
      if (totalBytes + stat.size > maxUntrackedTotalBytes) {
        omittedFiles.push(filePath);
        truncated = true;
        break;
      }

      const buf = fs.readFileSync(safePath);
      if (isBinaryContent(buf)) {
        omittedFiles.push(filePath);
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

  return { diffText, untrackedFiles, blockedFiles, omittedFiles, truncated };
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
  ignorePatterns?: string[] | undefined;
}

export function loadDiff(options: LoadDiffOptions = {}): LoadedDiffResult {
  const cwd = options.cwd ?? process.cwd();
  const gitRoot = resolveGitRoot(cwd);
  const maxDiffBytes = options.maxDiffBytes ?? 120_000;
  const allowSecretFiles = options.allowSecretFiles ?? [];
  const ignorePatterns = options.ignorePatterns ?? [];

  let rawDiff = "";
  let target: DiffMetadata["target"] = "working-tree";
  let untrackedIncluded = false;
  let untrackedTruncated = false;
  let untrackedBlocked: string[] = [];
  let untrackedOmitted: string[] = [];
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
    const stdinBuf = fs.readFileSync(0);
    if (stdinBuf.length > MAX_RAW_PATCH_BYTES) {
      throw new Error(
        `Stdin patch exceeds maximum allowed raw input of ${MAX_RAW_PATCH_BYTES} bytes.`,
      );
    }
    rawDiff = stdinBuf.toString("utf8");
  } else if (options.patchFile) {
    target = "patch-file";
    const resolvedPatch = path.resolve(cwd, options.patchFile);
    if (!fs.existsSync(resolvedPatch)) {
      throw new Error(`Patch file not found: '${resolvedPatch}'.`);
    }
    const stat = fs.statSync(resolvedPatch);
    if (stat.isDirectory()) {
      throw new Error(`Patch path '${resolvedPatch}' is a directory, expected a diff file.`);
    }
    if (stat.size > MAX_RAW_PATCH_BYTES) {
      throw new Error(
        `Patch file '${resolvedPatch}' exceeds maximum allowed size of ${MAX_RAW_PATCH_BYTES} bytes (${stat.size} bytes).`,
      );
    }
    rawDiff = fs.readFileSync(resolvedPatch, "utf8");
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
    const untracked = getUntrackedFilesDiff(
      gitRoot,
      allowSecretFiles,
      maxDiffBytes,
      ignorePatterns,
    );
    if (untracked.diffText) {
      rawDiff += `\n${untracked.diffText}`;
      untrackedIncluded = true;
    }
    if (untracked.truncated) {
      untrackedTruncated = true;
    }
    untrackedBlocked = untracked.blockedFiles;
    untrackedOmitted = untracked.omittedFiles;
  }

  const sourceSha256 = crypto.createHash("sha256").update(rawDiff).digest("hex");

  // 1. Filter secrets (both a/ and b/ rename/copy paths)
  const {
    filtered: noSecretsDiff,
    blockedFiles: diffSecretBlocked,
    binaryOmittedFiles,
  } = filterSecretsFromDiff(rawDiff, allowSecretFiles);
  const blockedFiles = Array.from(new Set([...diffSecretBlocked, ...untrackedBlocked]));

  // 2. Strip lockfiles & trusted ignorePatterns
  let diffClean = noSecretsDiff;
  let omittedFiles: string[] = [...binaryOmittedFiles, ...untrackedOmitted];
  if (!options.includeLockfiles) {
    const lockResult = stripLockfilesFromDiff(noSecretsDiff, ignorePatterns);
    diffClean = lockResult.stripped;
    omittedFiles = Array.from(new Set([...omittedFiles, ...lockResult.omittedFiles]));
  } else if (ignorePatterns.length > 0) {
    const ignoreResult = stripLockfilesFromDiff("", []);
    void ignoreResult;
    const chunks = noSecretsDiff.split(/(?=^diff --git )/m);
    const kept: string[] = [];
    for (const chunk of chunks) {
      if (!chunk.trim()) continue;
      const hit = extractDiffChunkPaths(chunk).find((p) => matchesAnyGlob(p, ignorePatterns));
      if (hit) {
        omittedFiles.push(hit);
      } else {
        kept.push(chunk);
      }
    }
    diffClean = kept.join("");
    omittedFiles = Array.from(new Set(omittedFiles));
  }

  // 3. Measure against maxDiffBytes & truncate UTF-8 cleanly
  const reviewedBytes = Buffer.byteLength(diffClean, "utf8");
  let truncated = untrackedTruncated;
  let finalText = diffClean;

  if (reviewedBytes > maxDiffBytes) {
    truncated = true;
    const buf = Buffer.from(diffClean, "utf8");
    const safeSlice = truncateUtf8Buffer(buf, maxDiffBytes);
    finalText = `${safeSlice.toString("utf8")}\n... [diff truncated: exceeded ${maxDiffBytes} bytes]`;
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
  ignorePatterns?: string[] | undefined;
  gitRev?: string | undefined;
  prNumber?: string | undefined;
  patchOrStdinTarget?: boolean | undefined;
  strictExplicitFiles?: boolean | undefined;
}

export function loadContext(options: LoadContextOptions = {}): LoadedContextResult {
  const cwd = options.cwd ?? process.cwd();
  const gitRoot = resolveGitRoot(cwd);
  const mode = options.contextMode ?? "changed-files";
  const maxBytes = options.maxContextBytes ?? 120_000;
  const allowSecrets = options.allowSecretFiles ?? [];
  const ignorePatterns = options.ignorePatterns ?? [];

  if (mode === "diff-only") {
    return {
      contextText: "",
      contextFiles: [],
      contextBytes: 0,
      blockedFiles: [],
      omittedFiles: [],
      unavailableContextFiles: [],
    };
  }

  const candidateFiles = new Set<string>();
  const displayPathMap = new Map<string, string>();
  const explicitFiles = new Set<string>();
  const omittedFiles: string[] = [];

  if (options.files) {
    let cachedRepoFiles: string[] | undefined;
    for (const f of options.files) {
      if (isGlobPattern(f)) {
        if (!cachedRepoFiles) {
          cachedRepoFiles = listRepoFilesForGlob(gitRoot);
        }
        const normPat = f.replace(/\\/g, "/").replace(/^\.\//, "");
        for (const rel of cachedRepoFiles) {
          if (globMatch(rel, normPat)) {
            const safe = resolveSafeRepoFile(gitRoot, rel);
            if (safe) {
              candidateFiles.add(rel);
            }
          }
        }
      } else {
        const rel = toRepoRelativePosix(gitRoot, cwd, f);
        if (!rel) {
          if (options.strictExplicitFiles) {
            throw new CliError(
              "invalid-argument",
              `Explicit context file '${f}' escapes repository root '${gitRoot}'.`,
              EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            );
          }
          continue;
        }
        candidateFiles.add(rel);
        displayPathMap.set(rel, f);
        explicitFiles.add(rel);
      }
    }
  }

  if (options.changedFiles) {
    for (const f of options.changedFiles) {
      if (matchesAnyGlob(f, ignorePatterns)) {
        omittedFiles.push(f);
        continue;
      }
      candidateFiles.add(f);
    }
  }

  const { allowed, secretBlocked, binaryBlocked } = filterFiles(Array.from(candidateFiles), {
    allowSecretFiles: allowSecrets,
  });

  if (options.strictExplicitFiles) {
    const explicitSecrets = secretBlocked.filter((f) => explicitFiles.has(f));
    if (explicitSecrets.length > 0) {
      throw new CliError(
        "secret-blocked",
        `Explicit -f context file(s) blocked by secret policy: ${explicitSecrets.join(", ")}. Pass --allow-secret-files to override.`,
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      );
    }
    const explicitBinaries = binaryBlocked.filter((f) => explicitFiles.has(f));
    if (explicitBinaries.length > 0) {
      throw new CliError(
        "invalid-argument",
        `Explicit -f context file(s) appear to be binary: ${explicitBinaries.join(", ")}.`,
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      );
    }
  }

  omittedFiles.push(...binaryBlocked);
  const blockedSecrets = [...secretBlocked];

  let totalBytes = 0;
  const attachedFiles: string[] = [];
  const textBlocks: string[] = [];
  const unavailableContextFiles: string[] = [];

  let activeRev = options.gitRev;
  let prFetchAttempted = false;
  let fetchedPrRef: FetchedPrRef | undefined;

  try {
    for (const relPath of allowed) {
      const isExplicit = explicitFiles.has(relPath);
      try {
        let buf: Buffer | undefined;

        if (activeRev !== undefined) {
          const readRev = (rev: string): Buffer | undefined => {
            try {
              return execFileSync("git", ["show", `${rev}:${relPath}`], {
                cwd: gitRoot,
                maxBuffer: MAX_GIT_BUFFER,
                stdio: ["ignore", "pipe", "pipe"],
              });
            } catch {
              return undefined;
            }
          };

          buf = readRev(activeRev);
          if (!buf && options.prNumber && !prFetchAttempted) {
            prFetchAttempted = true;
            try {
              fetchedPrRef = fetchPrHeadRef(gitRoot, options.prNumber, options.gitRev || undefined);
              activeRev = fetchedPrRef.tempRef;
              buf = readRev(activeRev);
            } catch {
              // Offline or unreachable remote: leave unavailable instead of leaking working tree
            }
          }

          // Strict revision isolation: NEVER fall back to host disk when gitRev is set
          if (!buf) {
            if (isExplicit && options.strictExplicitFiles) {
              throw new CliError(
                "invalid-argument",
                `Explicit -f context file '${relPath}' not found at target git revision.`,
                EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
              );
            }
            unavailableContextFiles.push(relPath);
            omittedFiles.push(relPath);
            continue;
          }
        } else {
          if (options.patchOrStdinTarget && !isExplicit) {
            unavailableContextFiles.push(relPath);
            omittedFiles.push(relPath);
            continue;
          }
          const safePath = resolveSafeRepoFile(gitRoot, relPath);
          if (!safePath) {
            if (isExplicit && options.strictExplicitFiles) {
              throw new CliError(
                "invalid-argument",
                `Explicit -f context file not found: '${relPath}'.`,
                EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
              );
            }
            continue;
          }
          const stat = fs.lstatSync(safePath);
          const remaining = maxBytes - totalBytes;
          if (stat.size > remaining && remaining <= 200) {
            omittedFiles.push(relPath);
            break;
          }
          buf = fs.readFileSync(safePath);
        }

        if (isBinaryContent(buf)) {
          omittedFiles.push(relPath);
          continue;
        }

        if (totalBytes + buf.length > maxBytes) {
          const available = Math.max(0, maxBytes - totalBytes);
          const label = displayPathMap.get(relPath) ?? relPath;
          if (available > 200) {
            const slice = truncateUtf8Buffer(buf, available);
            textBlocks.push(
              `--- File: ${label} (truncated) ---\n${slice.toString("utf8")}\n... [content truncated]`,
            );
            attachedFiles.push(label);
            totalBytes += slice.length;
          } else {
            omittedFiles.push(relPath);
          }
          break;
        }

        const label = displayPathMap.get(relPath) ?? relPath;
        totalBytes += buf.length;
        attachedFiles.push(label);
        textBlocks.push(`--- File: ${label} ---\n${buf.toString("utf8")}`);
      } catch (err) {
        if (err instanceof CliError) {
          throw err;
        }
        // Skip unreadable
      }
    }
  } finally {
    if (fetchedPrRef) {
      fetchedPrRef.cleanupRef();
    }
  }

  return {
    contextText: textBlocks.join("\n\n"),
    contextFiles: attachedFiles,
    contextBytes: totalBytes,
    blockedFiles: Array.from(new Set(blockedSecrets)),
    omittedFiles: Array.from(new Set(omittedFiles)),
    unavailableContextFiles: Array.from(new Set(unavailableContextFiles)),
  };
}
