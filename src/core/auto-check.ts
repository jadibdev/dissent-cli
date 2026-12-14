import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fetchPrHeadRef, type FetchedPrRef } from "./worktree.js";
import { extractDiffChunkPaths } from "./context-loader.js";

export type CheckSource = "cli" | "config" | "auto-check";
export type CheckStack = "node" | "python" | "rust" | "go";

export interface NamedCheckSpec {
  name: string;
  command: string;
  source: CheckSource;
  stack?: CheckStack | undefined;
  scriptBody?: string | undefined;
}

export interface ManifestReader {
  readFile: (relPath: string) => string | undefined;
  exists: (relPath: string) => boolean;
  existsInAncestors?: ((relPath: string) => boolean) | undefined;
  cleanup?: (() => void) | undefined;
}

const NPM_DEFAULT_TEST_PLACEHOLDER = 'echo "Error: no test specified" && exit 1';
const CHECK_NAME_RE = /^([a-z][A-Za-z0-9_-]{0,63})=(.*)$/s;
const EXCLUDED_SCRIPT_NAME_RE = /(?:watch|interactive|dev)/i;

export function isExcludedAutoCheckScriptName(name: string): boolean {
  return EXCLUDED_SCRIPT_NAME_RE.test(name);
}

export function parseCheckSpec(raw: string, fallbackIndex: number): NamedCheckSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid check command '${raw}': command cannot be empty.`);
  }
  const match = trimmed.match(CHECK_NAME_RE);
  if (match) {
    const name = match[1]!;
    const command = match[2]!.trim();
    if (!command) {
      throw new Error(`Invalid named check '${raw}': command after '${name}=' cannot be empty.`);
    }
    return { name, command, source: "cli" };
  }
  return { name: `check-${fallbackIndex + 1}`, command: trimmed, source: "cli" };
}

export function normalizeCheckSpecs(cliChecks: string | string[] | undefined): NamedCheckSpec[] {
  if (!cliChecks) return [];
  const rawList = Array.isArray(cliChecks) ? cliChecks : [cliChecks];
  return dedupeCheckSpecs(rawList.map((raw, i) => parseCheckSpec(raw, i)));
}

export function dedupeCheckSpecs(specs: NamedCheckSpec[]): NamedCheckSpec[] {
  const counts = new Map<string, number>();
  return specs.map((spec) => {
    const prev = counts.get(spec.name) ?? 0;
    counts.set(spec.name, prev + 1);
    if (prev === 0) return spec;
    return { ...spec, name: `${spec.name}-${prev + 1}` };
  });
}

export function formatCheckSpecDisplay(spec: NamedCheckSpec): string {
  return spec.scriptBody
    ? `${spec.name}: ${spec.command} -> ${spec.scriptBody}`
    : `${spec.name}: ${spec.command}`;
}

export function checkSpecsMatch(a: NamedCheckSpec[], b: NamedCheckSpec[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (item, idx) =>
      item.name === b[idx]!.name &&
      item.command === b[idx]!.command &&
      (item.scriptBody ?? "") === (b[idx]!.scriptBody ?? ""),
  );
}

export function createDirectoryManifestReader(
  executionDir: string,
  ancestorRoot?: string | undefined,
): ManifestReader {
  const readFile = (relPath: string): string | undefined => {
    const full = path.join(executionDir, relPath);
    try {
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return undefined;
      return fs.readFileSync(full, "utf8");
    } catch {
      return undefined;
    }
  };
  const exists = (relPath: string): boolean => fs.existsSync(path.join(executionDir, relPath));
  const existsInAncestors = (relPath: string): boolean => {
    if (!ancestorRoot) return exists(relPath);
    let curr = path.resolve(executionDir);
    const root = path.resolve(ancestorRoot);
    while (true) {
      if (fs.existsSync(path.join(curr, relPath))) return true;
      if (curr === root) break;
      const parent = path.dirname(curr);
      if (parent === curr) break;
      curr = parent;
    }
    return false;
  };
  return { readFile, exists, existsInAncestors };
}

function readGitObjectText(gitRoot: string, revSpec: string): string | undefined {
  try {
    return execFileSync("git", ["show", revSpec], {
      cwd: gitRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
}

function applyUnifiedPatchForPath(
  baseText: string | undefined,
  rawPatchText: string,
  repoRelPosix: string,
): { matched: boolean; content: string | undefined } {
  const chunks = rawPatchText.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
  const matching = chunks.filter((chunk) => extractDiffChunkPaths(chunk).includes(repoRelPosix));
  if (matching.length === 0) {
    return { matched: false, content: baseText };
  }
  const chunk = matching[matching.length - 1]!;
  if (/^\+\+\+ \/dev\/null\r?$/m.test(chunk) || /^deleted file mode /m.test(chunk)) {
    return { matched: true, content: undefined };
  }
  const hunkLines = chunk.split(/\r?\n/);
  const baseLines = baseText !== undefined ? baseText.replace(/\r\n/g, "\n").split("\n") : [];
  if (baseText !== undefined && baseText.endsWith("\n") && baseLines[baseLines.length - 1] === "") {
    baseLines.pop();
  }
  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < hunkLines.length) {
    const line = hunkLines[i]!;
    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (!hunkMatch) {
      i++;
      continue;
    }
    const oldStart = Number.parseInt(hunkMatch[1]!, 10);
    const copyUntil = oldStart === 0 ? 0 : oldStart - 1;
    while (cursor < copyUntil && cursor < baseLines.length) {
      out.push(baseLines[cursor++]!);
    }
    i++;
    while (i < hunkLines.length && !hunkLines[i]!.startsWith("@@ ")) {
      const hLine = hunkLines[i]!;
      if (hLine.startsWith("\\ ")) {
        i++;
        continue;
      }
      if (hLine.startsWith(" ")) {
        const expected = hLine.slice(1);
        if (baseLines[cursor] !== expected) {
          throw new Error(
            `Cannot apply patch preview to '${repoRelPosix}' without --worktree (hunk context mismatch).`,
          );
        }
        out.push(baseLines[cursor++]!);
      } else if (hLine.startsWith("-")) {
        const expected = hLine.slice(1);
        if (baseLines[cursor] !== expected) {
          throw new Error(
            `Cannot apply patch preview to '${repoRelPosix}' without --worktree (removed line mismatch).`,
          );
        }
        cursor++;
      } else if (hLine.startsWith("+")) {
        out.push(hLine.slice(1));
      } else {
        break;
      }
      i++;
    }
  }
  while (cursor < baseLines.length) {
    out.push(baseLines[cursor++]!);
  }
  return { matched: true, content: out.join("\n") };
}

export interface ReviewedManifestOptions {
  gitRoot: string;
  executionDir: string;
  staged?: boolean | undefined;
  base?: string | undefined;
  pr?: string | undefined;
  prHeadSha?: string | undefined;
  patchText?: string | undefined;
}

export function createReviewedManifestReader(opts: ReviewedManifestOptions): ManifestReader {
  const realRoot = fs.existsSync(opts.gitRoot)
    ? fs.realpathSync.native(opts.gitRoot)
    : opts.gitRoot;
  const realExec = fs.existsSync(opts.executionDir)
    ? fs.realpathSync.native(opts.executionDir)
    : opts.executionDir;
  const relDir = path.relative(realRoot, realExec).replace(/\\/g, "/");
  const subdirPrefix = relDir && !relDir.startsWith("..") ? `${relDir}/` : "";

  // Working-tree target (no special target flags) reads directly from executionDir.
  if (!opts.staged && !opts.base && !opts.pr && opts.patchText === undefined) {
    return createDirectoryManifestReader(opts.executionDir, opts.gitRoot);
  }

  let fetchedPr: FetchedPrRef | undefined;
  let gitRev = opts.staged ? "" : opts.pr ? (opts.prHeadSha ?? "") : "HEAD";
  let prResolved = !opts.pr;

  const resolvePrRefIfNeeded = () => {
    if (prResolved || !opts.pr) return;
    prResolved = true;
    const hasHead = gitRev && readGitObjectText(opts.gitRoot, `${gitRev}^{commit}`) !== undefined;
    if (!hasHead) {
      fetchedPr = fetchPrHeadRef(opts.gitRoot, opts.pr, opts.prHeadSha);
      gitRev = fetchedPr.tempRef;
    }
  };

  const readAtRepoPath = (repoRel: string): string | undefined => {
    resolvePrRefIfNeeded();
    const baseContent = readGitObjectText(opts.gitRoot, `${gitRev}:${repoRel}`);
    if (opts.patchText !== undefined) {
      const patched = applyUnifiedPatchForPath(baseContent, opts.patchText, repoRel);
      if (patched.matched) return patched.content;
    }
    return baseContent;
  };

  const readFile = (relPath: string): string | undefined =>
    readAtRepoPath(`${subdirPrefix}${relPath}`);
  const exists = (relPath: string): boolean => readFile(relPath) !== undefined;
  const existsInAncestors = (relPath: string): boolean => {
    if (exists(relPath)) return true;
    if (!subdirPrefix) return false;
    const parts = relDir.split("/").filter(Boolean);
    for (let len = parts.length - 1; len >= 0; len--) {
      const prefix = len > 0 ? `${parts.slice(0, len).join("/")}/` : "";
      if (readAtRepoPath(`${prefix}${relPath}`) !== undefined) return true;
    }
    return false;
  };

  return {
    readFile,
    exists,
    existsInAncestors,
    cleanup: () => fetchedPr?.cleanupRef(),
  };
}

function detectNodePackageManager(
  pkg: Record<string, unknown>,
  reader: ManifestReader,
): "pnpm" | "yarn" | "bun" | "npm" {
  const pmField = typeof pkg["packageManager"] === "string" ? pkg["packageManager"] : "";
  if (pmField.startsWith("pnpm@") || pmField === "pnpm") return "pnpm";
  if (pmField.startsWith("yarn@") || pmField === "yarn") return "yarn";
  if (pmField.startsWith("bun@") || pmField === "bun") return "bun";
  if (pmField.startsWith("npm@") || pmField === "npm") return "npm";

  const has = (f: string) =>
    reader.existsInAncestors ? reader.existsInAncestors(f) : reader.exists(f);
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("bun.lockb") || has("bun.lock")) return "bun";
  return "npm";
}

export function detectAutoChecks(reader: ManifestReader): NamedCheckSpec[] {
  const detected: NamedCheckSpec[] = [];

  const pkgRaw = reader.readFile("package.json");
  if (pkgRaw !== undefined) {
    try {
      const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
      const scripts =
        pkg["scripts"] && typeof pkg["scripts"] === "object" && !Array.isArray(pkg["scripts"])
          ? (pkg["scripts"] as Record<string, unknown>)
          : undefined;
      if (scripts) {
        const pm = detectNodePackageManager(pkg, reader);
        const typecheckKey = ["typecheck", "type-check", "check-types"].find(
          (k) => typeof scripts[k] === "string",
        );
        const candidates: Array<{ label: string; key: string | undefined }> = [
          { label: "typecheck", key: typecheckKey },
          { label: "lint", key: typeof scripts["lint"] === "string" ? "lint" : undefined },
          { label: "test", key: typeof scripts["test"] === "string" ? "test" : undefined },
        ];
        for (const { label, key } of candidates) {
          if (!key || isExcludedAutoCheckScriptName(key)) continue;
          const body = String(scripts[key]).trim();
          if (!body || body === NPM_DEFAULT_TEST_PLACEHOLDER) continue;
          detected.push({
            name: label,
            command: `${pm} run ${key}`,
            source: "auto-check",
            stack: "node",
            scriptBody: body,
          });
        }
      }
    } catch {
      // Malformed package.json yields no Node auto-checks cleanly
    }
  }

  const pyproject = reader.readFile("pyproject.toml");
  if (reader.exists("pytest.ini") || (pyproject && /\bpytest\b|\[tool\.pytest/i.test(pyproject))) {
    detected.push({
      name: "pytest",
      command: "pytest",
      source: "auto-check",
      stack: "python",
    });
  }

  if (reader.exists("Cargo.toml")) {
    detected.push({
      name: "cargo-test",
      command: "cargo test",
      source: "auto-check",
      stack: "rust",
    });
  }

  if (reader.exists("go.mod")) {
    detected.push({
      name: "go-test",
      command: "go test ./...",
      source: "auto-check",
      stack: "go",
    });
  }

  return dedupeCheckSpecs(detected);
}

export interface ResolveChecksInput {
  cliChecks?: string | string[] | undefined;
  cliAutoCheck?: boolean | undefined; // true (--auto-check), false (--no-auto-check), undefined
  configChecks?: Record<string, string> | undefined;
  configChecksFromRepo?: boolean | undefined;
  globalAutoCheck?: boolean | undefined;
  allowConfigChecks?: boolean | undefined;
  detect?: (() => NamedCheckSpec[]) | undefined;
}

export function resolveChecksToRun(opts: ResolveChecksInput): {
  checks: NamedCheckSpec[];
  repoChecksIgnoredNotice?: string | undefined;
} {
  const cliSpecs = normalizeCheckSpecs(opts.cliChecks);
  if (cliSpecs.length > 0 && opts.cliAutoCheck === true) {
    throw new Error(
      "Cannot combine explicit --check with --auto-check; pass --check alone or --auto-check alone.",
    );
  }
  if (cliSpecs.length > 0) {
    return { checks: cliSpecs };
  }

  if (opts.allowConfigChecks === false) {
    return { checks: [] };
  }

  const autoCheckEnabled =
    opts.cliAutoCheck === true || (opts.cliAutoCheck !== false && opts.globalAutoCheck === true);
  const hasConfigChecks = opts.configChecks && Object.keys(opts.configChecks).length > 0;
  const fromRepo = opts.configChecksFromRepo !== false;

  if (hasConfigChecks) {
    if (!fromRepo || autoCheckEnabled) {
      const specs = Object.entries(opts.configChecks!).map(([name, command]) => ({
        name,
        command: command.trim(),
        source: "config" as const,
      }));
      return { checks: dedupeCheckSpecs(specs) };
    }
    return {
      checks: [],
      repoChecksIgnoredNotice:
        "[config] Trusted repo 'checks' ignored without --auto-check (pass --auto-check to execute repo checks)",
    };
  }

  if (autoCheckEnabled && opts.detect) {
    return { checks: opts.detect() };
  }

  return { checks: [] };
}
