import fs from "node:fs";
import path from "node:path";
import { spawn, execSync } from "node:child_process";
import { truncateUtf8Buffer, resolveRealPathWithFallback } from "./context-loader.js";

const MAX_CHECK_OUTPUT_BYTES = 4096; // 4 KB combined stdout + stderr

const SAFE_ENV_VARS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  // Toolchain & language manager environment variables
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "JAVA_HOME",
  "PNPM_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "COREPACK_HOME",
  "PYENV_ROOT",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "DOTNET_ROOT",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
]);

export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: "ignore" });
    } catch {
      // process already dead
    }
  } else {
    try {
      process.kill(-pid, "SIGTERM");
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ignore
        }
      }, 500).unref();
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

export function buildSafeChildEnv(options: {
  inherit?: boolean | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  extraEnv?: Record<string, string> | undefined;
}): NodeJS.ProcessEnv {
  const sourceEnv = options.baseEnv ?? process.env;
  if (options.inherit) {
    return { ...sourceEnv, ...options.extraEnv };
  }

  const safe: NodeJS.ProcessEnv = {
    CI: "1",
    NODE_ENV: "test",
  };

  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (SAFE_ENV_VARS.has(k) || SAFE_ENV_VARS.has(k.toUpperCase())) {
      safe[k] = v;
    }
  }

  // Never leak credentials
  for (const k of Object.keys(safe)) {
    const upper = k.toUpperCase();
    if (
      upper.includes("KEY") ||
      upper.includes("TOKEN") ||
      upper.includes("SECRET") ||
      upper.includes("PASSWORD") ||
      upper.includes("CREDENTIAL") ||
      upper.includes("AUTH")
    ) {
      delete safe[k];
    }
  }

  if (options.extraEnv) {
    Object.assign(safe, options.extraEnv);
  }

  return safe;
}

export function parseCheckEnvEntries(entries: string[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of entries) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid --check-env '${raw}': expected KEY=VAL format.`);
    }
    const key = raw.slice(0, eqIdx);
    const val = raw.slice(eqIdx + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name '${key}' in --check-env '${raw}'.`);
    }
    result[key] = val;
  }
  return result;
}

export function resolveContainedCheckCwd(
  gitRoot: string,
  callerCwd: string,
  checkCwdOption?: string | undefined,
  worktreePath?: string | undefined,
): string {
  const realRoot = resolveRealPathWithFallback(gitRoot);
  if (!checkCwdOption) {
    return worktreePath ?? realRoot;
  }

  const baseDir = fs.existsSync(callerCwd) ? callerCwd : realRoot;
  const candidate = path.resolve(baseDir, checkCwdOption);
  if (!fs.existsSync(candidate)) {
    throw new Error(`--check-cwd path does not exist: '${candidate}'.`);
  }
  const realCandidate = fs.realpathSync.native(candidate);
  const rel = path.relative(realRoot, realCandidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Security error: --check-cwd '${checkCwdOption}' resolves to '${realCandidate}' outside repository root '${realRoot}'.`,
    );
  }
  const stat = fs.statSync(realCandidate);
  if (!stat.isDirectory()) {
    throw new Error(`--check-cwd path is not a directory: '${realCandidate}'.`);
  }

  if (worktreePath) {
    const mapped = rel ? path.join(worktreePath, rel) : worktreePath;
    if (!fs.existsSync(mapped)) {
      throw new Error(
        `--check-cwd subdirectory '${rel}' does not exist in isolated worktree revision '${mapped}'.`,
      );
    }
    return mapped;
  }

  return realCandidate;
}

const CMD_BUILTINS = new Set([
  "assoc",
  "break",
  "call",
  "cd",
  "chdir",
  "cls",
  "color",
  "copy",
  "date",
  "del",
  "dir",
  "echo",
  "endlocal",
  "erase",
  "exit",
  "for",
  "ftype",
  "goto",
  "if",
  "md",
  "mkdir",
  "mklink",
  "move",
  "path",
  "pause",
  "popd",
  "prompt",
  "pushd",
  "rd",
  "rem",
  "ren",
  "rename",
  "rmdir",
  "set",
  "setlocal",
  "shift",
  "start",
  "time",
  "title",
  "type",
  "ver",
  "verify",
  "vol",
]);

function isMissingWindowsCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;
  // Extract first token (handling quoted executable path or bare command)
  const firstMatch = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|([^\s&|<>()]+))/);
  const firstToken = firstMatch?.[1] ?? firstMatch?.[2] ?? firstMatch?.[3];
  if (!firstToken) return false;
  if (CMD_BUILTINS.has(firstToken.toLowerCase())) return false;

  const pathExts = (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  const hasExplicitExt = path.win32.extname(firstToken) !== "";
  const candidates = (dir: string) => {
    const base = path.join(dir, firstToken);
    if (fs.existsSync(base)) return true;
    if (!hasExplicitExt) {
      return pathExts.some(
        (ext) => fs.existsSync(`${base}${ext.toLowerCase()}`) || fs.existsSync(`${base}${ext}`),
      );
    }
    return false;
  };

  if (firstToken.includes("\\") || firstToken.includes("/") || firstToken.includes(":")) {
    return !candidates(cwd);
  }

  const pathEnv = env["PATH"] ?? env["Path"] ?? "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    try {
      if (candidates(dir)) return false;
    } catch {
      // ignore inaccessible PATH segment
    }
  }
  return !candidates(cwd);
}

export interface CheckRunResult {
  name?: string | undefined;
  source?: "cli" | "config" | "auto-check" | undefined;
  scriptBody?: string | undefined;
  command: string;
  outcome: "pass" | "fail" | "unknown";
  envMissing?: boolean | undefined;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string | undefined;
}

export interface RunCheckOptions {
  cwd?: string | undefined;
  name?: string | undefined;
  source?: "cli" | "config" | "auto-check" | undefined;
  stack?: "node" | "python" | "rust" | "go" | undefined;
  scriptBody?: string | undefined;
  isFreshWorktree?: boolean | undefined;
  worktreeRoot?: string | undefined;
  hostRepoRoot?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  inheritEnv?: boolean | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  extraEnv?: Record<string, string> | undefined;
}

const NODE_LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
];
const NODE_RUNNER_RE =
  /^(?:pnpm|npm|yarn|bun|npx|pnpx|bunx|vitest|jest|mocha|tsc|tsx|eslint|biome|prettier)(?:\.(?:cmd|exe|bat))?$/i;

const TOOLCHAIN_BINARIES = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "pnpx",
  "bunx",
  "pytest",
  "python",
  "python3",
  "py",
  "cargo",
  "go",
  "vitest",
  "jest",
  "tsc",
  "eslint",
]);

function isBareToolchainBinary(command: string): boolean {
  const token = extractPrimaryCommandToken(command);
  if (!token || token.includes("/") || token.includes("\\") || token.includes(":")) {
    return false;
  }
  return TOOLCHAIN_BINARIES.has(token.toLowerCase().replace(/\.(?:cmd|exe|bat)$/, ""));
}

function extractPrimaryCommandToken(command: string): string {
  // Skip leading POSIX KEY=VAL assignments when inspecting command executable
  let rest = command.trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.test(rest)) {
    rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/, "");
  }
  const m = rest.match(/^(?:"([^"]+)"|'([^']+)'|([^\s&|<>()]+))/);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
}

function hasAnyPkgDependencies(pkgJsonPath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const obj = parsed[field];
      if (obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length > 0) {
        return true;
      }
    }
  } catch {
    // ignore malformed package.json
  }
  return false;
}

function dirHasAnyVenv(dir: string): boolean {
  for (const name of [".venv", "venv"]) {
    const p = path.join(dir, name);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * Classifies missing environment dependencies strictly from structural filesystem facts
 * (never from command stderr, which broken code under review can also emit).
 */
export function detectStructuralEnvMissing(
  command: string,
  cwd: string,
  options: Pick<RunCheckOptions, "stack" | "isFreshWorktree" | "worktreeRoot" | "hostRepoRoot">,
): string | undefined {
  const firstToken = extractPrimaryCommandToken(command);
  const baseToken = path.basename(firstToken);
  const isNodeCheck =
    options.stack === "node" ||
    NODE_RUNNER_RE.test(baseToken) ||
    /(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(firstToken);

  if (isNodeCheck) {
    const boundDir = path.resolve(options.worktreeRoot ?? options.hostRepoRoot ?? cwd);
    let curr = path.resolve(cwd);
    let foundNodeModules = false;
    let foundYarnPnp = false;
    let foundLockfile = false;
    let foundPkgWithDeps = false;

    while (true) {
      const nmPath = path.join(curr, "node_modules");
      try {
        if (fs.existsSync(nmPath) && fs.statSync(nmPath).isDirectory()) {
          foundNodeModules = true;
        }
      } catch {
        // ignore
      }
      if (
        fs.existsSync(path.join(curr, ".pnp.cjs")) ||
        fs.existsSync(path.join(curr, ".pnp.mjs"))
      ) {
        foundYarnPnp = true;
      }
      if (NODE_LOCKFILES.some((lf) => fs.existsSync(path.join(curr, lf)))) {
        foundLockfile = true;
      }
      const pkgPath = path.join(curr, "package.json");
      if (!foundPkgWithDeps && fs.existsSync(pkgPath) && hasAnyPkgDependencies(pkgPath)) {
        foundPkgWithDeps = true;
      }
      if (curr === boundDir) break;
      const rel = path.relative(boundDir, curr);
      if (rel.startsWith("..") || path.isAbsolute(rel)) break;
      const parent = path.dirname(curr);
      if (parent === curr) break;
      curr = parent;
    }

    if (!foundYarnPnp && !foundNodeModules && (foundPkgWithDeps || foundLockfile)) {
      return `Environment dependencies missing: node_modules is not present in '${cwd}' (manifest declares dependencies or lockfile). Skipping Node check instead of reporting a false code failure.`;
    }
  }

  const isPythonCheck =
    options.stack === "python" ||
    /^pytest(?:\.(?:cmd|exe|bat))?$/i.test(baseToken) ||
    (/(?:^|[\\/])python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(baseToken) &&
      /\bpytest\b/i.test(command));

  if (isPythonCheck && options.isFreshWorktree && options.hostRepoRoot) {
    const hostRoot = path.resolve(options.hostRepoRoot);
    const wtRoot = path.resolve(options.worktreeRoot ?? cwd);
    const relCwd = path.relative(wtRoot, path.resolve(cwd));
    const hostCwd =
      relCwd && !relCwd.startsWith("..") && !path.isAbsolute(relCwd)
        ? path.join(hostRoot, relCwd)
        : hostRoot;

    const hostHasVenv = dirHasAnyVenv(hostRoot) || dirHasAnyVenv(hostCwd);
    const wtHasVenv = dirHasAnyVenv(wtRoot) || dirHasAnyVenv(path.resolve(cwd));
    if (hostHasVenv && !wtHasVenv) {
      return `Environment dependencies missing: Python virtual environment (.venv/venv) exists on host repo but is absent in isolated worktree '${wtRoot}'. Skipping Python check instead of reporting a false code failure.`;
    }
  }

  return undefined;
}

export async function runCheckCommand(
  command: string,
  options: RunCheckOptions = {},
): Promise<CheckRunResult> {
  const start = Date.now();
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const withMeta = (res: CheckRunResult): CheckRunResult => ({
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.scriptBody !== undefined ? { scriptBody: options.scriptBody } : {}),
    ...res,
  });

  if (options.signal?.aborted) {
    return withMeta({
      command,
      outcome: "unknown",
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: "[Aborted before start]",
      truncated: false,
      error: "Check command aborted",
    });
  }

  const envMissingReason = detectStructuralEnvMissing(command, cwd, options);
  if (envMissingReason) {
    return withMeta({
      command,
      outcome: "unknown",
      envMissing: true,
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: envMissingReason,
      truncated: false,
      error: envMissingReason,
    });
  }

  const env = buildSafeChildEnv({
    inherit: options.inheritEnv,
    baseEnv: options.baseEnv,
    extraEnv: options.extraEnv,
  });

  return new Promise((rawResolve) => {
    const resolve = (res: CheckRunResult) => rawResolve(withMeta(res));
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalCapturedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;

    const isWindows = process.platform === "win32";

    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      detached: !isWindows, // detached for process group kill on POSIX
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killTree(child.pid);
      }
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      if (child.pid) {
        killTree(child.pid);
      }
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const captureChunk = (targetChunks: Buffer[], chunk: Buffer) => {
      if (totalCapturedBytes >= MAX_CHECK_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_CHECK_OUTPUT_BYTES - totalCapturedBytes;
      if (chunk.length <= remaining) {
        targetChunks.push(chunk);
        totalCapturedBytes += chunk.length;
      } else {
        truncated = true;
        const safeSlice = truncateUtf8Buffer(chunk, remaining);
        if (safeSlice.length > 0) {
          targetChunks.push(safeSlice);
          totalCapturedBytes += safeSlice.length;
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => captureChunk(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => captureChunk(stderrChunks, chunk));

    child.on("error", (err) => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      resolve({
        command,
        outcome: "unknown",
        exitCode: null,
        durationMs: Date.now() - start,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err.message,
        truncated,
        error: err.message,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }

      const durationMs = Date.now() - start;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (timedOut) {
        resolve({
          command,
          outcome: "unknown",
          exitCode: null,
          durationMs,
          stdout,
          stderr: stderr
            ? `${stderr}\n[Timeout: exceeded ${timeoutMs}ms]`
            : `[Timeout: exceeded ${timeoutMs}ms]`,
          truncated,
          error: `Check command timed out after ${timeoutMs}ms`,
        });
        return;
      }

      if (aborted) {
        resolve({
          command,
          outcome: "unknown",
          exitCode: null,
          durationMs,
          stdout,
          stderr: stderr ? `${stderr}\n[Aborted by signal]` : "[Aborted by signal]",
          truncated,
          error: "Check command aborted",
        });
        return;
      }

      if (signal !== null || code === null) {
        resolve({
          command,
          outcome: "unknown",
          exitCode: null,
          durationMs,
          stdout,
          stderr: stderr || `Process terminated by signal ${signal ?? "unknown"}`,
          truncated,
          error: `Process terminated by signal ${signal ?? "unknown"}`,
        });
        return;
      }

      // Locale-independent command-not-found detection (POSIX 127, Windows cmd.exe 9009 or exit 1 missing binary)
      const missingWinCmd =
        isWindows &&
        code === 1 &&
        stdout.length === 0 &&
        isMissingWindowsCommand(command, cwd, env);
      if (code === 127 || code === 9009 || missingWinCmd) {
        const missingToolchain = isBareToolchainBinary(command);
        resolve({
          command,
          outcome: "unknown",
          ...(missingToolchain ? { envMissing: true } : {}),
          exitCode: code,
          durationMs,
          stdout,
          stderr: stderr || "Command not found",
          truncated,
          error: missingToolchain ? "Toolchain command not found on PATH" : "Command not found",
        });
        return;
      }

      const outcome = code === 0 ? "pass" : "fail";
      resolve({
        command,
        outcome,
        exitCode: code,
        durationMs,
        stdout,
        stderr,
        truncated,
      });
    });
  });
}
