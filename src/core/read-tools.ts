import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { truncateUtf8Buffer } from "./context-loader.js";
import {
  isBinaryContent,
  isBinaryPath,
  isSecretPath,
  matchesAllowSecretGlob,
  scanContentForSecrets,
} from "./secrets-filter.js";

export const DEFAULT_MAX_TOOL_STEPS = 5;
export const MAX_TOOL_STEPS_CAP = 12;
export const MIN_TOOL_BYTES = 1024;
export const DEFAULT_MAX_TOOL_BYTES = 24_000;
export const MAX_TOOL_BYTES_CAP = 24_000;
export const MAX_CUMULATIVE_TOOL_BYTES = 64_000;

export const MAX_READ_FILE_LINES = 400;
export const DEFAULT_SEARCH_MAX_RESULTS = 30;
export const MAX_SEARCH_RESULTS = 50;
export const MAX_SEARCH_LINE_CHARS = 240;
export const DEFAULT_GIT_LOG_MAX_COUNT = 10;
export const MAX_GIT_LOG_MAX_COUNT = 20;
export const DEFAULT_LIST_DIR_DEPTH = 2;
export const MAX_LIST_DIR_DEPTH = 3;
export const MAX_LIST_DIR_ENTRIES = 100;
export const MAX_BLAME_LINES = 200;

const MAX_GIT_BUFFER_BYTES = 10 * 1024 * 1024;
const GIT_SAFE_CONFIG_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false"] as const;
const REV_SYNTAX_REGEX = /^[A-Za-z0-9_/~^][A-Za-z0-9._/~^-]*$/;
const STASH_DENYLIST_REGEX = /^(?:refs\/)?stash(?:$|~|\^|\/)/i;
const HEX_SHA_REGEX = /^[0-9a-f]{40,64}$/i;

export type ReadToolName = "read_file" | "search_code" | "git_read" | "list_dir";
export type ReadToolsBackend = "fs" | "git-object";

export type ReadToolBlockedReason =
  | "path-escape"
  | "gitignored"
  | "symlink"
  | "submodule"
  | "secret-path"
  | "binary-file"
  | "secret-content"
  | "rev-rejected"
  | "budget-exhausted"
  | "invalid-args"
  | "not-found";

export interface ReadToolCallRecord {
  tool: ReadToolName;
  target?: string | undefined;
  argsSummary: string;
  bytesReturned: number;
  truncated: boolean;
  blockedReason?: ReadToolBlockedReason | undefined;
}

export interface WitnessInspectionTrace {
  pathsRead: string[];
  calls: ReadToolCallRecord[];
  totalToolCalls: number;
  totalBytesReturned: number;
  budgetExhausted: boolean;
}

export interface ReadToolDefinition {
  type: "function";
  name: ReadToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ReadToolExecutionResult {
  output: string;
  bytesCounted: number;
  truncated: boolean;
  blockedReason?: ReadToolBlockedReason | undefined;
}

export interface ReadToolsSessionOptions {
  rootDir: string;
  backend: ReadToolsBackend;
  pinnedRev?: string | undefined;
  reviewBase?: string | undefined;
  maxToolBytes?: number | undefined;
  maxCumulativeBytes?: number | undefined;
  allowSecretFiles?: string[] | undefined;
  allowSecretContent?: boolean | undefined;
  nonce?: string | undefined;
}

export interface ReadToolsSession {
  readonly backend: ReadToolsBackend;
  readonly rootDir: string;
  readonly nonce: string;
  readonly pinnedCommitSha: string | null;
  executeTool: (name: string, rawArgs: unknown) => ReadToolExecutionResult;
  getTrace: () => WitnessInspectionTrace;
  getRemainingBytes: () => number;
}

export const READ_TOOL_DEFINITIONS: ReadToolDefinition[] = [
  {
    type: "function",
    name: "read_file",
    description:
      "Read lines from a non-ignored repository file (up to 400 lines per call). Returns line-numbered contents.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative POSIX file path." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line (default 1)." },
        endLine: { type: "integer", minimum: 1, description: "1-based inclusive end line." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "search_code",
    description:
      "Fixed-string literal code search (git grep -F) across repository files respecting .gitignore.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Non-empty literal substring to search for." },
        path: { type: "string", description: "Optional repo-relative path or directory filter." },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_RESULTS,
          description: "Maximum match lines to return (1..50, default 30).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "git_read",
    description:
      "Read-only git history inspection strictly confined to the reviewed revision ancestry.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["show_commit", "diff_refs", "log", "blame"],
          description: "Typed git read operation.",
        },
        rev: { type: "string", description: "Commit/branch ref for show_commit, log, or blame." },
        base: { type: "string", description: "Base commit/branch ref for diff_refs." },
        head: { type: "string", description: "Head commit/branch ref for diff_refs." },
        path: { type: "string", description: "Repo-relative file/dir path." },
        maxCount: {
          type: "integer",
          minimum: 1,
          maximum: MAX_GIT_LOG_MAX_COUNT,
          description: "Max commits for log (1..20, default 10).",
        },
        startLine: { type: "integer", minimum: 1, description: "1-based start line for blame." },
        endLine: { type: "integer", minimum: 1, description: "1-based end line for blame." },
      },
      required: ["op"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_dir",
    description: "List non-ignored repository paths up to a bounded depth (1..3, max 100 entries).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional repo-relative subdirectory." },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_DIR_DEPTH,
          description: "Traversal depth relative to path (1..3, default 2).",
        },
      },
      additionalProperties: false,
    },
  },
];

const ReadFileArgsSchema = z
  .object({
    path: z.string().min(1),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  })
  .strict();

const SearchCodeArgsSchema = z
  .object({
    query: z.string().min(1),
    path: z.string().optional(),
    maxResults: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  })
  .strict();

const GitReadArgsSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("show_commit"), rev: z.string().min(1) }).strict(),
  z
    .object({
      op: z.literal("diff_refs"),
      base: z.string().min(1),
      head: z.string().min(1),
      path: z.string().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("log"),
      rev: z.string().optional(),
      path: z.string().optional(),
      maxCount: z.number().int().min(1).max(MAX_GIT_LOG_MAX_COUNT).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("blame"),
      path: z.string().min(1),
      rev: z.string().optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    })
    .strict(),
]);

const ListDirArgsSchema = z
  .object({
    path: z.string().optional(),
    depth: z.number().int().min(1).max(MAX_LIST_DIR_DEPTH).optional(),
  })
  .strict();

interface GitRunResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

function runGit(cwd: string, args: string[]): GitRunResult {
  try {
    const stdout = execFileSync("git", [...GIT_SAFE_CONFIG_ARGS, ...args], {
      cwd,
      encoding: "buffer",
      shell: false,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: Buffer | string; stderr?: Buffer | string };
    const stdout = Buffer.isBuffer(e.stdout)
      ? e.stdout
      : Buffer.from(typeof e.stdout === "string" ? e.stdout : "", "utf8");
    const stderr = Buffer.isBuffer(e.stderr)
      ? e.stderr.toString("utf8")
      : typeof e.stderr === "string"
        ? e.stderr
        : String(err);
    return {
      status: typeof e.status === "number" ? e.status : 1,
      stdout,
      stderr: stderr.trim(),
    };
  }
}

function stripNullishFields(rawArgs: unknown): unknown {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value !== undefined && value !== null) {
      clean[key] = value;
    }
  }
  return clean;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Normalizes and verifies a repo-relative POSIX path, blocking escapes and `.git` segments. */
export function normalizeRepoPath(
  rawPath: string,
  allowEmpty: boolean,
): { ok: true; path: string } | { ok: false; reason: ReadToolBlockedReason; message: string } {
  if (hasControlChars(rawPath)) {
    return {
      ok: false,
      reason: "path-escape",
      message: "Path contains invalid control characters.",
    };
  }
  const slashNormalized = rawPath.trim().replace(/\\/g, "/");
  if (
    slashNormalized.startsWith("/") ||
    slashNormalized.startsWith("//") ||
    /^[A-Za-z]:/.test(slashNormalized) ||
    path.posix.isAbsolute(slashNormalized) ||
    path.win32.isAbsolute(rawPath.trim())
  ) {
    return {
      ok: false,
      reason: "path-escape",
      message: `Absolute paths are not permitted: ${rawPath}`,
    };
  }

  const rawSegments = slashNormalized.split("/");
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      return {
        ok: false,
        reason: "path-escape",
        message: `Path traversal is not permitted: ${rawPath}`,
      };
    }
    if (seg.includes(":")) {
      return {
        ok: false,
        reason: "path-escape",
        message: `Colon or NTFS stream syntax is not permitted in path: ${rawPath}`,
      };
    }
    if (process.platform === "win32" && /~\d+/.test(seg)) {
      return {
        ok: false,
        reason: "path-escape",
        message: `Windows 8.3 short-name segment is not permitted: ${rawPath}`,
      };
    }
    if (seg.replace(/[. ]+$/, "").toLowerCase() === ".git") {
      return {
        ok: false,
        reason: "path-escape",
        message: `Access to .git internals is not permitted: ${rawPath}`,
      };
    }
    cleanSegments.push(seg);
  }

  const rel = cleanSegments.join("/");
  if (!rel && !allowEmpty) {
    return { ok: false, reason: "invalid-args", message: "A non-empty file path is required." };
  }
  return { ok: true, path: rel };
}

function mintFenceNonce(payload: string, preferredNonce: string): string {
  if (!payload.includes(preferredNonce)) {
    return preferredNonce;
  }
  for (;;) {
    const candidate = crypto.randomBytes(16).toString("hex");
    if (!payload.includes(candidate)) {
      return candidate;
    }
  }
}

function fenceToolOutput(body: string, preferredNonce: string): string {
  const nonce = mintFenceNonce(body, preferredNonce);
  return `<<<UNTRUSTED_DATA_${nonce}:TOOL_OUTPUT>>>\n${body}\n<<<END_UNTRUSTED_DATA_${nonce}:TOOL_OUTPUT>>>`;
}

function resolveCommitSha(cwd: string, rev: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
  if (res.status !== 0) return null;
  const sha = res.stdout.toString("utf8").trim();
  return HEX_SHA_REGEX.test(sha) ? sha.toLowerCase() : null;
}

function isCommitAncestorOfAny(cwd: string, candidateSha: string, anchors: string[]): boolean {
  for (const anchor of anchors) {
    const res = runGit(cwd, ["merge-base", "--is-ancestor", candidateSha, anchor]);
    if (res.status === 0) return true;
  }
  return false;
}

function parseDiffGitPaths(headerLine: string): [string, string] | null {
  const match = headerLine.match(/^diff --git ("?a\/.+?"?)\s+("?b\/.+?"?)$/);
  if (!match?.[1] || !match[2]) return null;
  const unquote = (raw: string, prefix: string): string => {
    const stripped = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    return stripped.startsWith(prefix) ? stripped.slice(prefix.length) : stripped;
  };
  return [unquote(match[1], "a/"), unquote(match[2], "b/")];
}

function stripSecretDiffHunks(diffText: string, allowSecretFiles: string[]): string {
  const lines = diffText.split(/\r?\n/);
  const output: string[] = [];
  let skippingSecretSection = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      skippingSecretSection = false;
      const paths = parseDiffGitPaths(line);
      if (paths) {
        const [oldPath, newPath] = paths;
        const oldBlocked =
          isSecretPath(oldPath) && !matchesAllowSecretGlob(oldPath, allowSecretFiles);
        const newBlocked =
          isSecretPath(newPath) && !matchesAllowSecretGlob(newPath, allowSecretFiles);
        if (oldBlocked || newBlocked) {
          output.push(line, "[OMITTED: secret file diff stripped]");
          skippingSecretSection = true;
          continue;
        }
      }
    }
    if (!skippingSecretSection) {
      output.push(line);
    }
  }
  return output.join("\n");
}

function clampToByteBudget(
  body: string,
  effectiveMaxBytes: number,
): { text: string; bytes: number; truncated: boolean } {
  const rawBuf = Buffer.from(body, "utf8");
  if (rawBuf.length <= effectiveMaxBytes) {
    return { text: body, bytes: rawBuf.length, truncated: false };
  }
  const suffix = `\n[... truncated to ${effectiveMaxBytes} bytes]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (effectiveMaxBytes <= suffixBytes) {
    const compact = truncateUtf8Buffer(rawBuf, effectiveMaxBytes).toString("utf8");
    return { text: compact, bytes: Buffer.byteLength(compact, "utf8"), truncated: true };
  }
  const trimmed = truncateUtf8Buffer(rawBuf, effectiveMaxBytes - suffixBytes).toString("utf8");
  const finalText = trimmed + suffix;
  return { text: finalText, bytes: Buffer.byteLength(finalText, "utf8"), truncated: true };
}

function checkPathFilter(
  relPath: string,
  allowSecretFiles: string[],
): { ok: true } | { ok: false; reason: ReadToolBlockedReason; message: string } {
  if (!relPath) return { ok: true };
  const allowByGlob = matchesAllowSecretGlob(relPath, allowSecretFiles);
  if (isSecretPath(relPath) && !allowByGlob) {
    return {
      ok: false,
      reason: "secret-path",
      message: `[BLOCKED: secret path denied: ${relPath}]`,
    };
  }
  if (isBinaryPath(relPath) && !allowByGlob) {
    return {
      ok: false,
      reason: "binary-file",
      message: `[BLOCKED: binary file cannot be read: ${relPath}]`,
    };
  }
  return { ok: true };
}

function inspectFsPath(
  rootReal: string,
  relPath: string,
):
  | { ok: true; absPath: string; canonicalRel: string; isDir: boolean }
  | { ok: false; reason: ReadToolBlockedReason; message: string } {
  let current = rootReal;
  for (const seg of relPath.split("/")) {
    current = path.join(current, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return { ok: false, reason: "not-found", message: `[NOT FOUND: ${relPath}]` };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "symlink",
        message: `[BLOCKED: symlink path is not permitted: ${relPath}]`,
      };
    }
  }

  let resolvedReal: string;
  let finalStat: fs.Stats;
  try {
    resolvedReal = fs.realpathSync.native(current);
    finalStat = fs.lstatSync(resolvedReal);
  } catch {
    return { ok: false, reason: "not-found", message: `[NOT FOUND: ${relPath}]` };
  }

  const relFromRoot = path.relative(rootReal, resolvedReal);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    return {
      ok: false,
      reason: "path-escape",
      message: `[BLOCKED: path resolves outside repository root: ${relPath}]`,
    };
  }
  const canonicalNorm = normalizeRepoPath(relFromRoot, false);
  if (!canonicalNorm.ok) {
    return canonicalNorm;
  }
  return {
    ok: true,
    absPath: resolvedReal,
    canonicalRel: canonicalNorm.path,
    isDir: finalStat.isDirectory(),
  };
}

function isFsPathAllowedByGit(rootReal: string, canonicalRel: string): boolean {
  const lsRes = runGit(rootReal, [
    "ls-files",
    "-co",
    "--exclude-standard",
    "-z",
    "--",
    canonicalRel,
  ]);
  if (lsRes.status !== 0) return false;
  const listed = lsRes.stdout.toString("utf8").split("\0").filter(Boolean);
  return listed.includes(canonicalRel);
}

function isGitIgnoredLabel(rootReal: string, canonicalRel: string): boolean {
  const ignoreRes = runGit(rootReal, ["check-ignore", "--no-index", "--quiet", "--", canonicalRel]);
  return ignoreRes.status === 0;
}

function inspectGitObjectPath(
  rootReal: string,
  commitSha: string,
  relPath: string,
): { ok: true; mode: string } | { ok: false; reason: ReadToolBlockedReason; message: string } {
  const segments = relPath.split("/");
  for (let i = 1; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join("/");
    const res = runGit(rootReal, ["ls-tree", "--end-of-options", commitSha, "--", prefix]);
    if (res.status !== 0) {
      return { ok: false, reason: "not-found", message: `[NOT FOUND: ${relPath}]` };
    }
    const line = res.stdout.toString("utf8").trim();
    if (!line) {
      return { ok: false, reason: "not-found", message: `[NOT FOUND: ${relPath}]` };
    }
    const tabIdx = line.indexOf("\t");
    const header = (tabIdx >= 0 ? line.slice(0, tabIdx) : line).split(/\s+/);
    const mode = header[0] ?? "";
    const type = header[1] ?? "";
    if (mode === "120000") {
      return {
        ok: false,
        reason: "symlink",
        message: `[BLOCKED: symlink path is not permitted: ${relPath}]`,
      };
    }
    if (mode === "160000" || type === "commit") {
      return {
        ok: false,
        reason: "submodule",
        message: `[BLOCKED: submodule entry is not permitted: ${relPath}]`,
      };
    }
    if (i === segments.length) {
      if (type !== "blob") {
        return { ok: false, reason: "invalid-args", message: `[NOT A FILE: ${relPath}]` };
      }
      return { ok: true, mode };
    }
  }
  return { ok: false, reason: "not-found", message: `[NOT FOUND: ${relPath}]` };
}

/** Creates an isolated, sandboxed read-only tool session over a git working tree or pinned commit. */
export function createReadToolsSession(options: ReadToolsSessionOptions): ReadToolsSession {
  if (!fs.existsSync(options.rootDir)) {
    throw new Error(`Read-tools root directory does not exist: ${options.rootDir}`);
  }
  const rootReal = fs.realpathSync.native(options.rootDir);
  const topLevelRes = runGit(rootReal, ["rev-parse", "--show-toplevel"]);
  if (topLevelRes.status !== 0) {
    throw new Error(`--read-tools requires running inside a git repository: ${options.rootDir}`);
  }

  const defaultPinnedRev = options.pinnedRev ?? "HEAD";
  const pinnedCommitSha = resolveCommitSha(rootReal, defaultPinnedRev);
  if (options.backend === "git-object" && !pinnedCommitSha) {
    throw new Error(
      `Failed to resolve pinned commit '${defaultPinnedRev}' for git-object read-tools backend.`,
    );
  }

  const reviewBaseCommitSha = options.reviewBase
    ? resolveCommitSha(rootReal, options.reviewBase)
    : null;
  const maxToolBytes = Math.min(
    MAX_TOOL_BYTES_CAP,
    Math.max(MIN_TOOL_BYTES, options.maxToolBytes ?? DEFAULT_MAX_TOOL_BYTES),
  );
  const maxCumulativeBytes = options.maxCumulativeBytes ?? MAX_CUMULATIVE_TOOL_BYTES;
  const allowSecretFiles = options.allowSecretFiles ?? [];
  const allowSecretContent = Boolean(options.allowSecretContent);
  const nonce = options.nonce ?? crypto.randomBytes(16).toString("hex");

  const calls: ReadToolCallRecord[] = [];
  const pathsRead = new Set<string>();
  let totalBytesReturned = 0;
  let budgetExhausted = false;

  const finalize = (params: {
    tool: ReadToolName;
    target?: string | undefined;
    argsSummary: string;
    rawBody: string;
    lineTruncated?: boolean;
    blockedReason?: ReadToolBlockedReason | undefined;
    recordPaths?: string[] | undefined;
  }): ReadToolExecutionResult => {
    const remaining = Math.max(0, maxCumulativeBytes - totalBytesReturned);
    const effectiveMax = Math.min(maxToolBytes, remaining);
    if (remaining <= 0) {
      budgetExhausted = true;
      const exhaustedMsg = `[BLOCKED: cumulative tool byte budget (${maxCumulativeBytes} bytes) exhausted]`;
      calls.push({
        tool: params.tool,
        target: params.target,
        argsSummary: params.argsSummary,
        bytesReturned: 0,
        truncated: true,
        blockedReason: "budget-exhausted",
      });
      return {
        output: fenceToolOutput(exhaustedMsg, nonce),
        bytesCounted: 0,
        truncated: true,
        blockedReason: "budget-exhausted",
      };
    }

    const capped = clampToByteBudget(params.rawBody, effectiveMax);
    const truncated = Boolean(params.lineTruncated) || capped.truncated;
    totalBytesReturned += capped.bytes;
    if (totalBytesReturned >= maxCumulativeBytes) {
      budgetExhausted = true;
    }

    if (!params.blockedReason && params.recordPaths) {
      for (const p of params.recordPaths) {
        pathsRead.add(p);
      }
    }

    calls.push({
      tool: params.tool,
      target: params.target,
      argsSummary: params.argsSummary,
      bytesReturned: capped.bytes,
      truncated,
      blockedReason: params.blockedReason,
    });

    return {
      output: fenceToolOutput(capped.text, nonce),
      bytesCounted: capped.bytes,
      truncated,
      blockedReason: params.blockedReason,
    };
  };

  const fail = (
    tool: ReadToolName,
    argsSummary: string,
    blockedReason: ReadToolBlockedReason,
    rawBody: string,
    target?: string,
  ): ReadToolExecutionResult => finalize({ tool, target, argsSummary, rawBody, blockedReason });

  const scanSecretsOrAllow = (
    text: string,
    sourceLabel: string,
  ): { ok: true } | { ok: false; message: string } => {
    if (allowSecretContent) return { ok: true };
    const findings = scanContentForSecrets(text, sourceLabel);
    if (findings.length === 0) return { ok: true };
    const ruleIds = Array.from(new Set(findings.map((f) => f.ruleId))).sort(compareAscii);
    return {
      ok: false,
      message: `[BLOCKED: secret content detected (${ruleIds.join(", ")})]`,
    };
  };

  const validateRevision = (
    rawRev: string,
  ): { ok: true; sha: string } | { ok: false; message: string } => {
    if (!pinnedCommitSha) {
      return { ok: false, message: "[BLOCKED: git history unavailable (unborn HEAD)]" };
    }
    if (!rawRev || rawRev !== rawRev.trim() || rawRev.length > 256) {
      return { ok: false, message: `[BLOCKED: invalid git revision '${rawRev}']` };
    }
    if (STASH_DENYLIST_REGEX.test(rawRev)) {
      return { ok: false, message: `[BLOCKED: stash revision is not permitted: ${rawRev}]` };
    }
    if (!REV_SYNTAX_REGEX.test(rawRev) || rawRev.includes("..")) {
      return { ok: false, message: `[BLOCKED: disallowed git revision syntax: ${rawRev}]` };
    }
    const sha = resolveCommitSha(rootReal, rawRev);
    if (!sha) {
      return { ok: false, message: `[NOT FOUND: unknown git revision '${rawRev}']` };
    }
    const anchors = reviewBaseCommitSha
      ? [pinnedCommitSha, reviewBaseCommitSha]
      : [pinnedCommitSha];
    if (!isCommitAncestorOfAny(rootReal, sha, anchors)) {
      return {
        ok: false,
        message: `[BLOCKED: revision '${rawRev}' is outside reviewed history]`,
      };
    }
    return { ok: true, sha };
  };

  const handleReadFile = (rawArgs: unknown): ReadToolExecutionResult => {
    const parsed = ReadFileArgsSchema.safeParse(stripNullishFields(rawArgs));
    if (!parsed.success) {
      return fail(
        "read_file",
        "invalid args",
        "invalid-args",
        `[INVALID ARGS: ${parsed.error.issues[0]?.message ?? "bad read_file arguments"}]`,
      );
    }
    const { path: rawPath, startLine, endLine } = parsed.data;
    const argsSummary = `${rawPath}${startLine || endLine ? `:${startLine ?? 1}-${endLine ?? ""}` : ""}`;
    const norm = normalizeRepoPath(rawPath, false);
    if (!norm.ok) {
      return fail("read_file", argsSummary, norm.reason, `[BLOCKED: ${norm.message}]`);
    }
    const relPath = norm.path;
    const start = startLine ?? 1;
    if (endLine !== undefined && endLine < start) {
      return fail(
        "read_file",
        argsSummary,
        "invalid-args",
        `[INVALID ARGS: endLine (${endLine}) must be >= startLine (${start})]`,
        relPath,
      );
    }
    const filter = checkPathFilter(relPath, allowSecretFiles);
    if (!filter.ok) {
      return fail("read_file", argsSummary, filter.reason, filter.message, relPath);
    }

    let fileBuf: Buffer;
    let recordedPath = relPath;
    if (options.backend === "fs") {
      const fsCheck = inspectFsPath(rootReal, relPath);
      if (!fsCheck.ok) {
        if (fsCheck.reason === "not-found" && isGitIgnoredLabel(rootReal, relPath)) {
          return fail(
            "read_file",
            argsSummary,
            "gitignored",
            `[BLOCKED: path is excluded by .gitignore: ${relPath}]`,
            relPath,
          );
        }
        return fail("read_file", argsSummary, fsCheck.reason, fsCheck.message, relPath);
      }
      if (fsCheck.isDir) {
        return fail(
          "read_file",
          argsSummary,
          "invalid-args",
          `[INVALID ARGS: '${relPath}' is a directory; use list_dir]`,
          relPath,
        );
      }
      const canonicalFilter = checkPathFilter(fsCheck.canonicalRel, allowSecretFiles);
      if (!canonicalFilter.ok) {
        return fail(
          "read_file",
          argsSummary,
          canonicalFilter.reason,
          canonicalFilter.message,
          fsCheck.canonicalRel,
        );
      }
      if (!isFsPathAllowedByGit(rootReal, fsCheck.canonicalRel)) {
        const reason: ReadToolBlockedReason = isGitIgnoredLabel(rootReal, fsCheck.canonicalRel)
          ? "gitignored"
          : "not-found";
        const msg =
          reason === "gitignored"
            ? `[BLOCKED: path is excluded by .gitignore: ${fsCheck.canonicalRel}]`
            : `[NOT FOUND: path is not listed by git: ${fsCheck.canonicalRel}]`;
        return fail("read_file", argsSummary, reason, msg, fsCheck.canonicalRel);
      }
      recordedPath = fsCheck.canonicalRel;
      fileBuf = fs.readFileSync(fsCheck.absPath);
    } else {
      const objCheck = inspectGitObjectPath(rootReal, pinnedCommitSha!, relPath);
      if (!objCheck.ok) {
        return fail("read_file", argsSummary, objCheck.reason, objCheck.message, relPath);
      }
      const catRes = runGit(rootReal, ["cat-file", "blob", `${pinnedCommitSha!}:${relPath}`]);
      if (catRes.status !== 0) {
        return fail("read_file", argsSummary, "not-found", `[NOT FOUND: ${relPath}]`, relPath);
      }
      fileBuf = catRes.stdout;
    }

    if (isBinaryContent(fileBuf)) {
      return fail(
        "read_file",
        argsSummary,
        "binary-file",
        `[BLOCKED: binary file content cannot be read: ${relPath}]`,
        relPath,
      );
    }

    const fullText = fileBuf.toString("utf8");
    const lines = fullText.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    const totalLines = lines.length;
    if (totalLines === 0) {
      return finalize({
        tool: "read_file",
        target: recordedPath,
        argsSummary,
        rawBody: `${recordedPath} (empty file, 0 lines)`,
        recordPaths: [recordedPath],
      });
    }
    if (start > totalLines) {
      return fail(
        "read_file",
        argsSummary,
        "invalid-args",
        `[INVALID ARGS: startLine ${start} exceeds file length (${totalLines} lines)]`,
        recordedPath,
      );
    }

    const targetEnd = Math.min(totalLines, endLine ?? totalLines);
    const clampedEnd = Math.min(targetEnd, start + MAX_READ_FILE_LINES - 1);
    const sliced = lines.slice(start - 1, clampedEnd);
    const sliceText = sliced.join("\n");
    const secretCheck = scanSecretsOrAllow(sliceText, recordedPath);
    if (!secretCheck.ok) {
      return fail("read_file", argsSummary, "secret-content", secretCheck.message, recordedPath);
    }

    const lineTruncated = clampedEnd < targetEnd;
    const header = `${recordedPath} (lines ${start}-${clampedEnd} of ${totalLines}${
      lineTruncated ? `, capped at ${MAX_READ_FILE_LINES} lines` : ""
    })`;
    const formatted = [header, ...sliced.map((line, i) => `L${start + i}: ${line}`)].join("\n");
    return finalize({
      tool: "read_file",
      target: recordedPath,
      argsSummary,
      rawBody: formatted,
      lineTruncated,
      recordPaths: [recordedPath],
    });
  };

  const resolveOptionalFilterPath = (
    tool: ReadToolName,
    rawPath: string | undefined,
    argsSummary: string,
  ): { ok: true; relPath: string } | { ok: false; result: ReadToolExecutionResult } => {
    if (rawPath === undefined || rawPath === "") {
      return { ok: true, relPath: "" };
    }
    const norm = normalizeRepoPath(rawPath, true);
    if (!norm.ok) {
      return {
        ok: false,
        result: fail(tool, argsSummary, norm.reason, `[BLOCKED: ${norm.message}]`),
      };
    }
    const filter = checkPathFilter(norm.path, allowSecretFiles);
    if (!filter.ok) {
      return {
        ok: false,
        result: fail(tool, argsSummary, filter.reason, filter.message, norm.path),
      };
    }
    return { ok: true, relPath: norm.path };
  };

  const validateFsFilterTarget = (
    tool: "search_code" | "list_dir",
    relPath: string,
    argsSummary: string,
  ): { ok: true; canonicalRel: string } | { ok: false; result: ReadToolExecutionResult } => {
    const fsCheck = inspectFsPath(rootReal, relPath);
    if (!fsCheck.ok) {
      if (fsCheck.reason === "not-found" && isGitIgnoredLabel(rootReal, relPath)) {
        return {
          ok: false,
          result: fail(
            tool,
            argsSummary,
            "gitignored",
            `[BLOCKED: path is excluded by .gitignore: ${relPath}]`,
            relPath,
          ),
        };
      }
      if (fsCheck.reason !== "not-found") {
        return {
          ok: false,
          result: fail(tool, argsSummary, fsCheck.reason, fsCheck.message, relPath),
        };
      }
      return { ok: true, canonicalRel: relPath };
    }
    const filter = checkPathFilter(fsCheck.canonicalRel, allowSecretFiles);
    if (!filter.ok) {
      return {
        ok: false,
        result: fail(tool, argsSummary, filter.reason, filter.message, fsCheck.canonicalRel),
      };
    }
    if (isGitIgnoredLabel(rootReal, fsCheck.canonicalRel)) {
      return {
        ok: false,
        result: fail(
          tool,
          argsSummary,
          "gitignored",
          `[BLOCKED: path is excluded by .gitignore: ${fsCheck.canonicalRel}]`,
          fsCheck.canonicalRel,
        ),
      };
    }
    if (!fsCheck.isDir && !isFsPathAllowedByGit(rootReal, fsCheck.canonicalRel)) {
      return {
        ok: false,
        result: fail(
          tool,
          argsSummary,
          "not-found",
          `[NOT FOUND: path is not listed by git: ${fsCheck.canonicalRel}]`,
          fsCheck.canonicalRel,
        ),
      };
    }
    return { ok: true, canonicalRel: fsCheck.canonicalRel };
  };

  const handleSearchCode = (rawArgs: unknown): ReadToolExecutionResult => {
    const parsed = SearchCodeArgsSchema.safeParse(stripNullishFields(rawArgs));
    if (!parsed.success) {
      return fail(
        "search_code",
        "invalid args",
        "invalid-args",
        `[INVALID ARGS: ${parsed.error.issues[0]?.message ?? "bad search_code arguments"}]`,
      );
    }
    const { query, path: rawPath, maxResults = DEFAULT_SEARCH_MAX_RESULTS } = parsed.data;
    if (query.includes("\r") || query.includes("\n") || query.includes("\0")) {
      return fail(
        "search_code",
        "multiline query",
        "invalid-args",
        "[INVALID ARGS: query must be a single line without NUL or newline characters]",
      );
    }
    const pathResolved = resolveOptionalFilterPath(
      "search_code",
      rawPath,
      `${query}${rawPath ? ` in ${rawPath}` : ""}`,
    );
    if (!pathResolved.ok) return pathResolved.result;
    let relPath = pathResolved.relPath;

    const argsSummary = `q=${JSON.stringify(query)}${relPath ? ` path=${relPath}` : ""} max=${maxResults}`;
    if (options.backend === "fs" && relPath) {
      const targetCheck = validateFsFilterTarget("search_code", relPath, argsSummary);
      if (!targetCheck.ok) return targetCheck.result;
      relPath = targetCheck.canonicalRel;
    }

    const grepArgs = ["grep", "-n", "-I", "-F", "-z", "-m", String(MAX_SEARCH_RESULTS)];
    if (options.backend === "fs") {
      grepArgs.push("--untracked", "-e", query);
    } else {
      grepArgs.push("-e", query, pinnedCommitSha!);
    }
    if (relPath) {
      grepArgs.push("--", relPath);
    }

    const grepRes = runGit(rootReal, grepArgs);
    if (grepRes.status === 1) {
      return finalize({
        tool: "search_code",
        target: relPath || undefined,
        argsSummary,
        rawBody: `No matches found for literal query ${JSON.stringify(query)}.`,
      });
    }
    if (grepRes.status !== 0) {
      return fail(
        "search_code",
        argsSummary,
        "invalid-args",
        `[ERROR: search failed: ${grepRes.stderr || "git grep failed"}]`,
        relPath || undefined,
      );
    }

    const revPrefix = options.backend === "git-object" ? `${pinnedCommitSha!}:` : "";
    const symlinkCache = new Map<string, boolean>();
    const gitObjSymlinks =
      options.backend === "git-object"
        ? new Set(listGitObjectSymlinks(rootReal, pinnedCommitSha!, relPath))
        : new Set<string>();

    const outLines: string[] = [];
    const matchedFiles = new Set<string>();
    let hasMore = false;

    for (const record of grepRes.stdout.toString("utf8").split(/\r?\n/)) {
      if (!record) continue;
      const parts = record.split("\0");
      if (parts.length < 3) continue;
      const rawFile = parts[0]!;
      const lineNum = parts[1]!;
      const text = parts.slice(2).join("\0");
      const file =
        revPrefix && rawFile.startsWith(revPrefix) ? rawFile.slice(revPrefix.length) : rawFile;
      const fileNorm = normalizeRepoPath(file, false);
      if (!fileNorm.ok) continue;
      const cleanFile = fileNorm.path;
      if (!checkPathFilter(cleanFile, allowSecretFiles).ok) continue;

      if (options.backend === "fs") {
        let isSym = symlinkCache.get(cleanFile);
        if (isSym === undefined) {
          const check = inspectFsPath(rootReal, cleanFile);
          isSym = !check.ok && check.reason === "symlink";
          symlinkCache.set(cleanFile, isSym);
        }
        if (isSym) continue;
      } else if (gitObjSymlinks.has(cleanFile)) {
        continue;
      }

      if (outLines.length >= maxResults) {
        hasMore = true;
        break;
      }

      const clippedLine =
        text.length > MAX_SEARCH_LINE_CHARS
          ? `${text.slice(0, MAX_SEARCH_LINE_CHARS - 3)}...`
          : text;
      const secretCheck = scanSecretsOrAllow(clippedLine, cleanFile);
      const safeLine = secretCheck.ok ? clippedLine : "[REDACTED: secret content]";
      outLines.push(`${cleanFile}:${lineNum}: ${safeLine}`);
      if (secretCheck.ok) {
        matchedFiles.add(cleanFile);
      }
    }

    const body =
      outLines.length === 0
        ? `No matches found for literal query ${JSON.stringify(query)}.`
        : `${outLines.join("\n")}${hasMore ? `\n[... results capped at ${maxResults} matches ...]` : ""}`;

    return finalize({
      tool: "search_code",
      target: relPath || undefined,
      argsSummary,
      rawBody: body,
      lineTruncated: hasMore,
      recordPaths: Array.from(matchedFiles),
    });
  };

  const handleGitShowCommit = (rev: string): ReadToolExecutionResult => {
    const argsSummary = `show_commit ${rev}`;
    const revCheck = validateRevision(rev);
    if (!revCheck.ok) return fail("git_read", argsSummary, "rev-rejected", revCheck.message);
    const res = runGit(rootReal, [
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "--format=medium",
      "--stat",
      "--patch",
      "--end-of-options",
      revCheck.sha,
    ]);
    if (res.status !== 0) {
      return fail(
        "git_read",
        argsSummary,
        "rev-rejected",
        `[ERROR: git show failed: ${res.stderr}]`,
      );
    }
    const stripped = stripSecretDiffHunks(res.stdout.toString("utf8"), allowSecretFiles);
    const sec = scanSecretsOrAllow(stripped, `git_read:show_commit:${revCheck.sha}`);
    if (!sec.ok) return fail("git_read", argsSummary, "secret-content", sec.message);
    return finalize({ tool: "git_read", argsSummary, rawBody: stripped });
  };

  const handleGitDiffRefs = (
    base: string,
    head: string,
    rawPath?: string,
  ): ReadToolExecutionResult => {
    const argsSummary = `diff_refs ${base}..${head}`;
    const baseCheck = validateRevision(base);
    if (!baseCheck.ok) return fail("git_read", argsSummary, "rev-rejected", baseCheck.message);
    const headCheck = validateRevision(head);
    if (!headCheck.ok) return fail("git_read", argsSummary, "rev-rejected", headCheck.message);
    const pathResolved = resolveOptionalFilterPath(
      "git_read",
      rawPath,
      `${argsSummary}${rawPath ? ` ${rawPath}` : ""}`,
    );
    if (!pathResolved.ok) return pathResolved.result;
    const relPath = pathResolved.relPath;
    const diffArgs = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      baseCheck.sha,
      headCheck.sha,
    ];
    if (relPath) diffArgs.push("--", relPath);
    const res = runGit(rootReal, diffArgs);
    if (res.status !== 0) {
      return fail(
        "git_read",
        argsSummary,
        "rev-rejected",
        `[ERROR: git diff failed: ${res.stderr}]`,
        relPath || undefined,
      );
    }
    const rawText = res.stdout.toString("utf8");
    const stripped = rawText
      ? stripSecretDiffHunks(rawText, allowSecretFiles)
      : "(Empty diff between refs)";
    const sec = scanSecretsOrAllow(stripped, `git_read:diff_refs:${relPath || "repo"}`);
    if (!sec.ok) {
      return fail("git_read", argsSummary, "secret-content", sec.message, relPath || undefined);
    }
    return finalize({
      tool: "git_read",
      target: relPath || undefined,
      argsSummary: `${argsSummary}${relPath ? ` ${relPath}` : ""}`,
      rawBody: stripped,
    });
  };

  const handleGitLog = (
    rev?: string,
    rawPath?: string,
    maxCount = DEFAULT_GIT_LOG_MAX_COUNT,
  ): ReadToolExecutionResult => {
    const targetRev = rev ?? pinnedCommitSha ?? "";
    const argsSummary = `log ${rev ?? "pinned"}`;
    const revCheck = validateRevision(targetRev);
    if (!revCheck.ok) return fail("git_read", argsSummary, "rev-rejected", revCheck.message);
    const pathResolved = resolveOptionalFilterPath("git_read", rawPath, `log ${targetRev}`);
    if (!pathResolved.ok) return pathResolved.result;
    const relPath = pathResolved.relPath;
    const logArgs = [
      "log",
      "-n",
      String(maxCount),
      "--format=%H %ad %an %s",
      "--date=short",
      "--end-of-options",
      revCheck.sha,
    ];
    if (relPath) logArgs.push("--", relPath);
    const res = runGit(rootReal, logArgs);
    if (res.status !== 0) {
      return fail(
        "git_read",
        `log ${targetRev}`,
        "rev-rejected",
        `[ERROR: git log failed: ${res.stderr}]`,
        relPath || undefined,
      );
    }
    const text = res.stdout.toString("utf8").trim() || "(No commits found)";
    const sec = scanSecretsOrAllow(text, `git_read:log:${relPath || "repo"}`);
    if (!sec.ok) {
      return fail(
        "git_read",
        `log ${targetRev}`,
        "secret-content",
        sec.message,
        relPath || undefined,
      );
    }
    return finalize({
      tool: "git_read",
      target: relPath || undefined,
      argsSummary: `${argsSummary} n=${maxCount}${relPath ? ` ${relPath}` : ""}`,
      rawBody: text,
    });
  };

  const handleGitBlame = (arg: {
    path: string;
    rev?: string | undefined;
    startLine?: number | undefined;
    endLine?: number | undefined;
  }): ReadToolExecutionResult => {
    const norm = normalizeRepoPath(arg.path, false);
    if (!norm.ok)
      return fail("git_read", `blame ${arg.path}`, norm.reason, `[BLOCKED: ${norm.message}]`);
    const relPath = norm.path;
    const argsSummary = `blame ${relPath}`;
    const filter = checkPathFilter(relPath, allowSecretFiles);
    if (!filter.ok) return fail("git_read", argsSummary, filter.reason, filter.message, relPath);

    const revCheck = validateRevision(arg.rev ?? pinnedCommitSha ?? "");
    if (!revCheck.ok)
      return fail("git_read", argsSummary, "rev-rejected", revCheck.message, relPath);

    if (arg.startLine !== undefined && arg.endLine !== undefined && arg.endLine < arg.startLine) {
      return fail(
        "git_read",
        argsSummary,
        "invalid-args",
        `[INVALID ARGS: endLine (${arg.endLine}) must be >= startLine (${arg.startLine})]`,
        relPath,
      );
    }

    const objCheck = inspectGitObjectPath(rootReal, revCheck.sha, relPath);
    if (!objCheck.ok)
      return fail("git_read", argsSummary, objCheck.reason, objCheck.message, relPath);

    const start = arg.startLine ?? 1;
    const end =
      arg.endLine !== undefined
        ? Math.min(arg.endLine, start + MAX_BLAME_LINES - 1)
        : start + MAX_BLAME_LINES - 1;
    const res = runGit(rootReal, [
      "blame",
      "--no-progress",
      "-L",
      `${start},${end}`,
      revCheck.sha,
      "--",
      relPath,
    ]);
    if (res.status !== 0) {
      const msg = res.stderr.includes("only")
        ? res.stderr
        : `[ERROR: git blame failed: ${res.stderr}]`;
      return fail("git_read", argsSummary, "not-found", msg, relPath);
    }
    const text = res.stdout.toString("utf8").trim() || "(Empty blame output)";
    const sec = scanSecretsOrAllow(text, `git_read:blame:${relPath}`);
    if (!sec.ok) return fail("git_read", argsSummary, "secret-content", sec.message, relPath);
    return finalize({
      tool: "git_read",
      target: relPath,
      argsSummary: `blame ${relPath}:${start}-${end}`,
      rawBody: text,
      recordPaths: [relPath],
    });
  };

  const handleGitRead = (rawArgs: unknown): ReadToolExecutionResult => {
    const parsed = GitReadArgsSchema.safeParse(stripNullishFields(rawArgs));
    if (!parsed.success) {
      return fail(
        "git_read",
        "invalid args",
        "invalid-args",
        `[INVALID ARGS: ${parsed.error.issues[0]?.message ?? "bad git_read arguments"}]`,
      );
    }
    const arg = parsed.data;
    switch (arg.op) {
      case "show_commit":
        return handleGitShowCommit(arg.rev);
      case "diff_refs":
        return handleGitDiffRefs(arg.base, arg.head, arg.path);
      case "log":
        return handleGitLog(arg.rev, arg.path, arg.maxCount);
      case "blame":
        return handleGitBlame(arg);
    }
  };

  const handleListDir = (rawArgs: unknown): ReadToolExecutionResult => {
    const parsed = ListDirArgsSchema.safeParse(stripNullishFields(rawArgs));
    if (!parsed.success) {
      return fail(
        "list_dir",
        "invalid args",
        "invalid-args",
        `[INVALID ARGS: ${parsed.error.issues[0]?.message ?? "bad list_dir arguments"}]`,
      );
    }
    const depth = parsed.data.depth ?? DEFAULT_LIST_DIR_DEPTH;
    const pathResolved = resolveOptionalFilterPath(
      "list_dir",
      parsed.data.path,
      `path=${parsed.data.path ?? "."}`,
    );
    if (!pathResolved.ok) return pathResolved.result;
    let relDir = pathResolved.relPath;

    const argsSummary = `${relDir || "."} depth=${depth}`;
    if (options.backend === "fs" && relDir) {
      const targetCheck = validateFsFilterTarget("list_dir", relDir, argsSummary);
      if (!targetCheck.ok) return targetCheck.result;
      relDir = targetCheck.canonicalRel;
    }

    let rawFiles: string[];
    if (options.backend === "fs") {
      const lsArgs = ["ls-files", "-co", "--exclude-standard", "-z"];
      if (relDir) lsArgs.push("--", relDir);
      const res = runGit(rootReal, lsArgs);
      if (res.status !== 0) {
        return fail(
          "list_dir",
          argsSummary,
          "not-found",
          `[ERROR: list_dir failed: ${res.stderr}]`,
          relDir || undefined,
        );
      }
      rawFiles = res.stdout.toString("utf8").split("\0").filter(Boolean);
    } else {
      const treeArgs = ["ls-tree", "-r", "-z", "--end-of-options", pinnedCommitSha!];
      if (relDir) treeArgs.push("--", relDir);
      const res = runGit(rootReal, treeArgs);
      if (res.status !== 0) {
        return fail(
          "list_dir",
          argsSummary,
          "not-found",
          `[ERROR: list_dir failed: ${res.stderr}]`,
          relDir || undefined,
        );
      }
      rawFiles = [];
      for (const rec of res.stdout.toString("utf8").split("\0")) {
        if (!rec) continue;
        const tabIdx = rec.indexOf("\t");
        if (tabIdx < 0) continue;
        const meta = rec.slice(0, tabIdx).split(/\s+/);
        const mode = meta[0] ?? "";
        const type = meta[1] ?? "";
        const filePath = rec.slice(tabIdx + 1);
        if (mode === "120000" || mode === "160000" || type !== "blob") continue;
        rawFiles.push(filePath);
      }
    }

    const prefix = relDir ? `${relDir}/` : "";
    const entries = new Set<string>();
    const symlinkCache = new Map<string, boolean>();

    for (const candidate of rawFiles) {
      const norm = normalizeRepoPath(candidate, false);
      if (!norm.ok) continue;
      const clean = norm.path;
      if (prefix && !clean.startsWith(prefix)) continue;
      if (isSecretPath(clean) && !matchesAllowSecretGlob(clean, allowSecretFiles)) continue;

      if (options.backend === "fs") {
        let isSym = symlinkCache.get(clean);
        if (isSym === undefined) {
          const check = inspectFsPath(rootReal, clean);
          isSym = !check.ok && check.reason === "symlink";
          symlinkCache.set(clean, isSym);
        }
        if (isSym) continue;
      }

      const relativeSub = prefix ? clean.slice(prefix.length) : clean;
      const parts = relativeSub.split("/");
      if (parts.length <= depth) {
        entries.add(clean);
      } else {
        const dirPrefix = parts.slice(0, depth).join("/");
        entries.add(`${prefix}${dirPrefix}/`);
      }
    }

    const sorted = Array.from(entries).sort(compareAscii);
    if (sorted.length === 0) {
      return finalize({
        tool: "list_dir",
        target: relDir || undefined,
        argsSummary,
        rawBody: `(No entries under ${relDir || "."})`,
      });
    }

    const capped = sorted.slice(0, MAX_LIST_DIR_ENTRIES);
    const listTruncated = sorted.length > MAX_LIST_DIR_ENTRIES;
    const body = `${capped.join("\n")}${
      listTruncated
        ? `\ntruncated: true (showing ${MAX_LIST_DIR_ENTRIES} of ${sorted.length} entries)`
        : ""
    }`;

    return finalize({
      tool: "list_dir",
      target: relDir || undefined,
      argsSummary,
      rawBody: body,
      lineTruncated: listTruncated,
    });
  };

  return {
    backend: options.backend,
    rootDir: rootReal,
    nonce,
    pinnedCommitSha,
    executeTool: (name: string, rawArgs: unknown): ReadToolExecutionResult => {
      switch (name) {
        case "read_file":
          return handleReadFile(rawArgs);
        case "search_code":
          return handleSearchCode(rawArgs);
        case "git_read":
          return handleGitRead(rawArgs);
        case "list_dir":
          return handleListDir(rawArgs);
        default:
          return {
            output: fenceToolOutput(`[INVALID TOOL: unknown read-only tool '${name}']`, nonce),
            bytesCounted: 0,
            truncated: false,
            blockedReason: "invalid-args",
          };
      }
    },
    getTrace: (): WitnessInspectionTrace => ({
      pathsRead: Array.from(pathsRead).sort(compareAscii),
      calls: [...calls],
      totalToolCalls: calls.length,
      totalBytesReturned,
      budgetExhausted,
    }),
    getRemainingBytes: (): number => Math.max(0, maxCumulativeBytes - totalBytesReturned),
  };
}

function listGitObjectSymlinks(rootReal: string, commitSha: string, relPath: string): string[] {
  const args = ["ls-tree", "-r", "-z", "--end-of-options", commitSha];
  if (relPath) args.push("--", relPath);
  const res = runGit(rootReal, args);
  if (res.status !== 0) return [];
  const symlinks: string[] = [];
  for (const rec of res.stdout.toString("utf8").split("\0")) {
    if (!rec) continue;
    const tabIdx = rec.indexOf("\t");
    if (tabIdx < 0) continue;
    const mode = rec.slice(0, tabIdx).split(/\s+/)[0];
    if (mode === "120000") {
      symlinks.push(rec.slice(tabIdx + 1));
    }
  }
  return symlinks;
}
