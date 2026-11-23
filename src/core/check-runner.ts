import { spawn } from "node:child_process";
import { execSync } from "node:child_process";

const MAX_CHECK_OUTPUT_BYTES = 4096; // 4 KB

const SAFE_ENV_VARS = new Set([
  "PATH",
  "Path",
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
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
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

  return new Promise((resolve) => {
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let totalStdoutBytes = 0;
    let totalStderrBytes = 0;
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

    child.stdout?.on("data", (chunk: Buffer) => {
      totalStdoutBytes += chunk.length;
      if (totalStdoutBytes <= MAX_CHECK_OUTPUT_BYTES) {
        stdoutChunks.push(chunk);
      } else {
        truncated = true;
        const remaining = Math.max(0, MAX_CHECK_OUTPUT_BYTES - (totalStdoutBytes - chunk.length));
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      totalStderrBytes += chunk.length;
      if (totalStderrBytes <= MAX_CHECK_OUTPUT_BYTES) {
        stderrChunks.push(chunk);
      } else {
        truncated = true;
        const remaining = Math.max(0, MAX_CHECK_OUTPUT_BYTES - (totalStderrBytes - chunk.length));
        if (remaining > 0) {
          stderrChunks.push(chunk.subarray(0, remaining));
        }
      }
    });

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

    child.on("close", (code) => {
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
          stderr: stderr ? `${stderr}\n[Aborted by user]` : "[Aborted by user]",
          truncated,
          error: "Check command aborted",
        });
        return;
      }

      // Check for command not found:
      // On Windows cmd.exe: exit code 9009 or 1 with 'not recognized'
      // On POSIX: exit code 127
      const notFoundPosix = code === 127;
      const notFoundWin =
        code === 9009 || (isWindows && code === 1 && stderr.includes("not recognized"));

      if (notFoundPosix || notFoundWin) {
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
