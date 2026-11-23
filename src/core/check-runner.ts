import fs from "node:fs";
import path from "node:path";
import { spawn, execSync } from "node:child_process";
import { truncateUtf8Buffer } from "./context-loader.js";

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
  "CI",
  "NODE_ENV",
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
  const realRoot = fs.existsSync(gitRoot) ? fs.realpathSync(gitRoot) : path.resolve(gitRoot);
  if (!checkCwdOption) {
    return worktreePath ?? realRoot;
  }

  const baseDir = fs.existsSync(callerCwd) ? callerCwd : realRoot;
  const candidate = path.resolve(baseDir, checkCwdOption);
  if (!fs.existsSync(candidate)) {
    throw new Error(`--check-cwd path does not exist: '${candidate}'.`);
  }
  const realCandidate = fs.realpathSync(candidate);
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
  command: string;
  outcome: "pass" | "fail" | "unknown";
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string | undefined;
}

export interface RunCheckOptions {
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  inheritEnv?: boolean | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  extraEnv?: Record<string, string> | undefined;
}

export async function runCheckCommand(
  command: string,
  options: RunCheckOptions = {},
): Promise<CheckRunResult> {
  const start = Date.now();
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const env = buildSafeChildEnv({
    inherit: options.inheritEnv,
    baseEnv: options.baseEnv,
    extraEnv: options.extraEnv,
  });

  if (options.signal?.aborted) {
    return {
      command,
      outcome: "unknown",
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: "[Aborted before start]",
      truncated: false,
      error: "Check command aborted",
    };
  }

  return new Promise((resolve) => {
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
        resolve({
          command,
          outcome: "unknown",
          exitCode: code,
          durationMs,
          stdout,
          stderr: stderr || "Command not found",
          truncated,
          error: "Command not found",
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
