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
  scanContentForSecrets,
  type SecretContentFinding,
} from "./secrets-filter.js";
import { fetchPrHeadRef, type FetchedPrRef } from "./worktree.js";
import { EXIT_CODES } from "./exit-codes.js";

const HARDENED_GIT_DIFF_PREFIX = [
  "-c",
  "core.quotepath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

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

export type OmissionReason =
  | "budget"
  | "lockfile"
  | "secret-path"
  | "ignore-pattern"
  | "binary"
  | "rename-only";

export interface OmittedFileEntry {
  path: string;
  reason: OmissionReason;
  bytes?: number | undefined;
}

export interface DiffMetadata {
  sha256: string;
  sourceSha256?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  target: "working-tree" | "staged" | "base" | "pr" | "patch-file" | "stdin";
  totalBytes: number;
  reviewedBytes: number;
  limitBytes: number;
  truncated: boolean;
  untrackedIncluded: boolean;
  omittedFiles: string[];
  omittedEntries?: OmittedFileEntry[] | undefined;
  blockedFiles: string[];
}

export interface LoadedDiffResult {
  diffText: string;
  rawPatchText: string;
  meta: DiffMetadata;
  changedFiles: string[];
  addedFiles: string[];
  renameOnlyFiles: string[];
}

export interface LoadedContextResult {
  contextText: string;
  contextFiles: string[];
  contextBytes: number;
  truncated: boolean;
  blockedFiles: string[];
  omittedFiles: string[];
  omittedEntries: OmittedFileEntry[];
  unavailableContextFiles: string[];
  secretContentFindings: SecretContentFinding[];
}

export function stripLockfilesFromDiff(
  diffText: string,
  ignorePatterns: string[] = [],
): {
  stripped: string;
  omittedFiles: string[];
  omittedEntries: OmittedFileEntry[];
} {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const omittedFiles: string[] = [];
  const omittedEntries: OmittedFileEntry[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const chunkPaths = extractDiffChunkPaths(chunk);
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    const matchedLockfile = chunkPaths.find((p) => LOCKFILE_NAMES.has(path.posix.basename(p)));
    if (matchedLockfile) {
      omittedFiles.push(matchedLockfile);
      omittedEntries.push({ path: matchedLockfile, reason: "lockfile", bytes: chunkBytes });
      continue;
    }
    const matchedIgnored = chunkPaths.find((p) => matchesAnyGlob(p, ignorePatterns));
    if (matchedIgnored) {
      omittedFiles.push(matchedIgnored);
      omittedEntries.push({ path: matchedIgnored, reason: "ignore-pattern", bytes: chunkBytes });
      continue;
    }
    remaining.push(chunk);
  }

  return { stripped: remaining.join(""), omittedFiles, omittedEntries };
}

export function isPureRenameChunk(chunk: string): boolean {
  if (!/^diff --git /m.test(chunk)) return false;
  // Any content hunk, binary patch, or file mode/permission change is NOT a pure rename.
  if (/^@@ /m.test(chunk)) return false;
  if (/^(?:old|new) mode /m.test(chunk)) return false;
  if (/^(?:GIT binary patch|Binary files )/m.test(chunk)) return false;
  return (
    /^similarity index 100%\r?$/m.test(chunk) &&
    /^rename from .+/m.test(chunk) &&
    /^rename to .+/m.test(chunk)
  );
}

export function extractPureRenamesFromDiff(diffText: string): {
  renameOnlyFiles: string[];
  omittedEntries: OmittedFileEntry[];
} {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const renameOnlyFiles: string[] = [];
  const omittedEntries: OmittedFileEntry[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    if (isPureRenameChunk(chunk)) {
      const renameToMatch = chunk.match(/^rename to (.+?)(?:\r?\n|$)/m);
      const chunkPaths = extractDiffChunkPaths(chunk);
      const targetPath =
        renameToMatch?.[1]?.trim() ?? chunkPaths[chunkPaths.length - 1] ?? chunkPaths[0];
      if (targetPath) {
        renameOnlyFiles.push(targetPath);
        omittedEntries.push({
          path: targetPath,
          reason: "rename-only",
          bytes: Buffer.byteLength(chunk, "utf8"),
        });
      }
    }
  }

  return { renameOnlyFiles: Array.from(new Set(renameOnlyFiles)), omittedEntries };
}

export function filterSecretsFromDiff(
  diffText: string,
  allowSecretFiles: string[] = [],
): {
  filtered: string;
  blockedFiles: string[];
  binaryOmittedFiles: string[];
  omittedEntries: OmittedFileEntry[];
} {
  const fileDiffs = diffText.split(/(?=^diff --git )/m);
  const remaining: string[] = [];
  const blockedFiles: string[] = [];
  const binaryOmittedFiles: string[] = [];
  const omittedEntries: OmittedFileEntry[] = [];

  for (const chunk of fileDiffs) {
    if (!chunk.trim()) continue;
    const chunkPaths = extractDiffChunkPaths(chunk);
    const chunkBytes = Buffer.byteLength(chunk, "utf8");

    const secretPath = chunkPaths.find(
      (p) => isSecretPath(p) && !matchesAllowSecretGlob(p, allowSecretFiles),
    );
    if (secretPath) {
      blockedFiles.push(secretPath);
      omittedEntries.push({ path: secretPath, reason: "secret-path", bytes: chunkBytes });
      continue;
    }

    const binPath = chunkPaths.find(
      (p) => isBinaryPath(p) && !matchesAllowSecretGlob(p, allowSecretFiles),
    );
    if (binPath) {
      binaryOmittedFiles.push(binPath);
      omittedEntries.push({ path: binPath, reason: "binary", bytes: chunkBytes });
      continue;
    }

    remaining.push(chunk);
  }

  return { filtered: remaining.join(""), blockedFiles, binaryOmittedFiles, omittedEntries };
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
  omittedEntries: OmittedFileEntry[];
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
      omittedEntries: [],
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
  const omittedEntries: OmittedFileEntry[] = [];
  let diffText = "";
  let totalBytes = 0;
  let truncated = false;

  for (const filePath of filePaths) {
    const safePath = resolveSafeRepoFile(repoRoot, filePath);
    if (!safePath) continue;

    if (matchesAnyGlob(filePath, ignorePatterns)) {
      omittedFiles.push(filePath);
      omittedEntries.push({ path: filePath, reason: "ignore-pattern" });
      continue;
    }

    const isAllowed = matchesAllowSecretGlob(filePath, allowSecretFiles);
    if (!isAllowed && isSecretPath(filePath)) {
      blockedFiles.push(filePath);
      omittedEntries.push({ path: filePath, reason: "secret-path" });
      continue;
    }
    if (!isAllowed && isBinaryPath(filePath)) {
      omittedFiles.push(filePath);
      omittedEntries.push({ path: filePath, reason: "binary" });
      continue;
    }

    try {
      const stat = fs.lstatSync(safePath);
      if (stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
        omittedFiles.push(filePath);
        omittedEntries.push({ path: filePath, reason: "budget", bytes: stat.size });
        truncated = true;
        continue;
      }
      if (totalBytes + stat.size > maxUntrackedTotalBytes) {
        omittedFiles.push(filePath);
        omittedEntries.push({ path: filePath, reason: "budget", bytes: stat.size });
        truncated = true;
        break;
      }

      const buf = fs.readFileSync(safePath);
      if (isBinaryContent(buf)) {
        omittedFiles.push(filePath);
        omittedEntries.push({ path: filePath, reason: "binary", bytes: buf.length });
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

  return { diffText, untrackedFiles, blockedFiles, omittedFiles, omittedEntries, truncated };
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

export function extractAddedFilesFromDiff(diffText: string): string[] {
  const added = new Set<string>();
  const chunks = diffText.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    if (!/^diff --git /m.test(chunk)) continue;
    const diffHeader = chunk.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/m);
    const targetPath = diffHeader?.[2];
    if (!targetPath || targetPath === "/dev/null") continue;
    // Inspect only the file header before the first hunk (@@ ...) so a deleted
    // line "-- /dev/null" inside a modified file's hunk body cannot spoof a pure addition.
    const hunkIdx = chunk.search(/^@@ /m);
    const header = hunkIdx >= 0 ? chunk.slice(0, hunkIdx) : chunk;
    if (/^--- \/dev\/null\r?$/m.test(header) || /^new file mode \d+\r?$/m.test(header)) {
      added.add(targetPath);
    }
  }
  return Array.from(added);
}

export interface LoadDiffOptions {
  cwd?: string | undefined;
  staged?: boolean | undefined;
  base?: string | undefined;
  pr?: string | undefined;
  patchFile?: string | undefined;
  stdin?: boolean | undefined;
  includeLockfiles?: boolean | undefined;
  noNoiseReduction?: boolean | undefined;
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
  const renameFlag = options.noNoiseReduction ? "--no-renames" : "--find-renames=50%";

  let rawDiff = "";
  let target: DiffMetadata["target"] = "working-tree";
  let untrackedIncluded = false;
  let untrackedTruncated = false;
  let untrackedBlocked: string[] = [];
  let untrackedOmitted: string[] = [];
  let untrackedOmittedEntries: OmittedFileEntry[] = [];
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
    rawDiff = execFileSync(
      "git",
      [...HARDENED_GIT_DIFF_PREFIX, renameFlag, `${options.base}...HEAD`],
      {
        cwd: gitRoot,
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).toString("utf8");
    baseSha = tryRevParse(`${options.base}^{commit}`) ?? options.base;
    headSha = tryRevParse("HEAD");
  } else if (options.staged) {
    target = "staged";
    rawDiff = execFileSync("git", [...HARDENED_GIT_DIFF_PREFIX, renameFlag, "--cached"], {
      cwd: gitRoot,
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
    headSha = tryRevParse("HEAD");
    baseSha = headSha;
  } else {
    target = "working-tree";
    try {
      rawDiff = execFileSync("git", [...HARDENED_GIT_DIFF_PREFIX, renameFlag, "HEAD"], {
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
    untrackedOmittedEntries = untracked.omittedEntries;
  }

  const sourceSha256 = crypto.createHash("sha256").update(rawDiff).digest("hex");

  // 1. Filter secrets (both a/ and b/ rename/copy paths)
  const {
    filtered: noSecretsDiff,
    blockedFiles: diffSecretBlocked,
    binaryOmittedFiles,
    omittedEntries: secretAndBinaryOmittedEntries,
  } = filterSecretsFromDiff(rawDiff, allowSecretFiles);
  const blockedFiles = Array.from(new Set([...diffSecretBlocked, ...untrackedBlocked]));

  // 2. Strip lockfiles & trusted ignorePatterns
  let diffClean = noSecretsDiff;
  let omittedFiles: string[] = [...binaryOmittedFiles, ...untrackedOmitted];
  const omittedEntries: OmittedFileEntry[] = [
    ...secretAndBinaryOmittedEntries,
    ...untrackedOmittedEntries,
  ];
  if (!options.includeLockfiles) {
    const lockResult = stripLockfilesFromDiff(noSecretsDiff, ignorePatterns);
    diffClean = lockResult.stripped;
    omittedFiles = Array.from(new Set([...omittedFiles, ...lockResult.omittedFiles]));
    omittedEntries.push(...lockResult.omittedEntries);
  } else if (ignorePatterns.length > 0) {
    const chunks = noSecretsDiff.split(/(?=^diff --git )/m);
    const kept: string[] = [];
    for (const chunk of chunks) {
      if (!chunk.trim()) continue;
      const hit = extractDiffChunkPaths(chunk).find((p) => matchesAnyGlob(p, ignorePatterns));
      if (hit) {
        omittedFiles.push(hit);
        omittedEntries.push({
          path: hit,
          reason: "ignore-pattern",
          bytes: Buffer.byteLength(chunk, "utf8"),
        });
      } else {
        kept.push(chunk);
      }
    }
    diffClean = kept.join("");
    omittedFiles = Array.from(new Set(omittedFiles));
  }

  // 2b. Record pure rename-only entries (similarity index 100%, no hunks or mode changes).
  // Keep the compact 4-line rename header in CODE_DIFF (already collapsed by --find-renames=50%),
  // record reason: "rename-only" (partial: false), and skip attaching their unchanged bodies in loadContext.
  if (!options.noNoiseReduction) {
    const renameResult = extractPureRenamesFromDiff(diffClean);
    omittedFiles = Array.from(new Set([...omittedFiles, ...renameResult.renameOnlyFiles]));
    omittedEntries.push(...renameResult.omittedEntries);
  }

  // 3. Measure against maxDiffBytes & truncate on diff --git file boundaries
  const totalBytes = Buffer.byteLength(diffClean, "utf8");
  let truncated = untrackedTruncated;
  let finalText = diffClean;

  if (totalBytes > maxDiffBytes) {
    truncated = true;
    const chunks = diffClean.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
    if (chunks.length > 0 && /^diff --git /m.test(chunks[0]!)) {
      const keptChunks: string[] = [];
      let usedBytes = 0;
      let cutIndex = chunks.length;

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (usedBytes + chunkBytes <= maxDiffBytes) {
          keptChunks.push(chunk);
          usedBytes += chunkBytes;
        } else {
          cutIndex = i;
          break;
        }
      }

      if (keptChunks.length === 0) {
        // Send nothing of a diff --git chunk that alone exceeds maxDiffBytes;
        // never present a chopped partial file as reviewed or let loadContext re-attach it.
        finalText = "";
        cutIndex = 0;
      } else {
        finalText = keptChunks.join("");
      }

      for (let i = cutIndex; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        const chunkPaths = extractDiffChunkPaths(chunk);
        const omittedPath = chunkPaths[chunkPaths.length - 1] ?? chunkPaths[0] ?? `<chunk-${i}>`;
        omittedFiles.push(omittedPath);
        omittedEntries.push({
          path: omittedPath,
          reason: "budget",
          bytes: chunkBytes,
        });
      }
      omittedFiles = Array.from(new Set(omittedFiles));
    } else {
      // Non-git unified diff fallback: slice cleanly on a UTF-8 line boundary.
      const buf = Buffer.from(diffClean, "utf8");
      const safeSlice = truncateUtf8Buffer(buf, maxDiffBytes);
      const slicedStr = safeSlice.toString("utf8");
      const lastNewline = slicedStr.lastIndexOf("\n");
      finalText = lastNewline > 0 ? slicedStr.slice(0, lastNewline + 1) : slicedStr;
      omittedEntries.push({
        path: "<diff>",
        reason: "budget",
        bytes: Math.max(0, totalBytes - Buffer.byteLength(finalText, "utf8")),
      });
    }
  }

  const reviewedBytes = Buffer.byteLength(finalText, "utf8");
  const sha256 = crypto.createHash("sha256").update(finalText).digest("hex");
  const changedFiles = extractChangedFilesFromDiff(finalText);
  const addedFiles = extractAddedFilesFromDiff(finalText);
  const finalRenameOnlyFiles = options.noNoiseReduction
    ? []
    : extractPureRenamesFromDiff(finalText).renameOnlyFiles;

  return {
    diffText: finalText,
    rawPatchText: rawDiff,
    meta: {
      sha256,
      sourceSha256,
      base: baseSha,
      head: headSha,
      target,
      totalBytes,
      reviewedBytes,
      limitBytes: maxDiffBytes,
      truncated,
      untrackedIncluded,
      omittedFiles,
      omittedEntries,
      blockedFiles,
    },
    changedFiles,
    addedFiles,
    renameOnlyFiles: finalRenameOnlyFiles,
  };
}

export interface LoadContextOptions {
  cwd?: string | undefined;
  contextMode?: "changed-files" | "diff-only" | undefined;
  files?: string[] | undefined;
  changedFiles?: string[] | undefined;
  addedFiles?: string[] | undefined;
  renameOnlyFiles?: string[] | undefined;
  maxContextBytes?: number | undefined;
  allowSecretFiles?: string[] | undefined;
  allowSecretContent?: boolean | undefined;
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
      truncated: false,
      blockedFiles: [],
      omittedFiles: [],
      omittedEntries: [],
      unavailableContextFiles: [],
      secretContentFindings: [],
    };
  }

  const candidateFiles = new Set<string>();
  const displayPathMap = new Map<string, string>();
  const explicitFiles = new Set<string>();
  const omittedFiles: string[] = [];
  const omittedEntries: OmittedFileEntry[] = [];
  const secretContentFindings: SecretContentFinding[] = [];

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

  const addedSet = new Set(options.addedFiles ?? []);
  const renameOnlySet = new Set(options.renameOnlyFiles ?? []);
  if (options.changedFiles) {
    for (const f of options.changedFiles) {
      if ((addedSet.has(f) || renameOnlySet.has(f)) && !explicitFiles.has(f)) {
        // Pure addition (--- /dev/null) is already 100% in CODE_DIFF;
        // pure rename-only (similarity index 100%) has no content edits.
        // Skip implicit attachment unless explicitly requested via -f / --files.
        continue;
      }
      if (matchesAnyGlob(f, ignorePatterns)) {
        omittedFiles.push(f);
        omittedEntries.push({ path: f, reason: "ignore-pattern" });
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
  for (const binFile of binaryBlocked) {
    omittedEntries.push({ path: binFile, reason: "binary" });
  }
  const blockedSecrets = [...secretBlocked];

  let totalBytes = 0;
  let contextTruncated = false;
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
            contextTruncated = true;
            omittedFiles.push(relPath);
            omittedEntries.push({ path: relPath, reason: "budget", bytes: stat.size });
            break;
          }
          buf = fs.readFileSync(safePath);
        }

        if (isBinaryContent(buf)) {
          omittedFiles.push(relPath);
          omittedEntries.push({ path: relPath, reason: "binary", bytes: buf.length });
          continue;
        }

        const label = displayPathMap.get(relPath) ?? relPath;
        const fullText = buf.toString("utf8");
        if (!options.allowSecretContent) {
          secretContentFindings.push(...scanContentForSecrets(fullText, `context:${label}`));
        }

        if (totalBytes + buf.length > maxBytes) {
          contextTruncated = true;
          const available = Math.max(0, maxBytes - totalBytes);
          if (available > 200) {
            const slice = truncateUtf8Buffer(buf, available);
            textBlocks.push(`--- File: ${label} ---\n${slice.toString("utf8")}`);
            attachedFiles.push(label);
            totalBytes += slice.length;
            omittedEntries.push({
              path: relPath,
              reason: "budget",
              bytes: Math.max(0, buf.length - slice.length),
            });
          } else {
            omittedFiles.push(relPath);
            omittedEntries.push({ path: relPath, reason: "budget", bytes: buf.length });
          }
          break;
        }

        totalBytes += buf.length;
        attachedFiles.push(label);
        textBlocks.push(`--- File: ${label} ---\n${fullText}`);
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
    truncated: contextTruncated,
    blockedFiles: Array.from(new Set(blockedSecrets)),
    omittedFiles: Array.from(new Set(omittedFiles)),
    omittedEntries,
    unavailableContextFiles: Array.from(new Set(unavailableContextFiles)),
    secretContentFindings,
  };
}
