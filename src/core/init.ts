import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT_CODES, type ExitCode } from "./exit-codes.js";
import { DEFAULT_MODEL_POOL } from "./models.js";

export interface InitOptions {
  yes?: boolean | undefined;
  force?: boolean | undefined;
  global?: boolean | undefined;
  project?: boolean | undefined;
}

export interface InitDeps {
  cwd?: string | undefined;
  homeDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  stdout?: ((msg: string) => void) | undefined;
  stderr?: ((msg: string) => void) | undefined;
  isTTY?: boolean | undefined;
}

export interface InitResult {
  exitCode: ExitCode;
  configPath?: string | undefined;
  error?: string | undefined;
}

export function runInit(options: InitOptions, deps: InitDeps = {}): InitResult {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY);

  if (options.global && options.project) {
    const msg = "Error: Cannot pass both --global and --project to init.\n";
    writeErr(msg);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, error: msg };
  }

  // 1. Determine target path (default to global user config unless --project is passed)
  const useGlobal = !options.project;
  let targetPath: string;
  if (useGlobal) {
    const configDir = path.join(deps.homeDir ?? os.homedir(), ".config", "dissent");
    targetPath = path.join(configDir, "config.json");
  } else {
    targetPath = path.join(cwd, ".dissentrc.json");
  }

  // 2. Existing file guard (non-interactive by default when !isTTY or --yes)
  if (fs.existsSync(targetPath)) {
    if (!options.force) {
      if (!isTTY || options.yes) {
        const msg = `Error: Configuration file already exists at '${targetPath}'. Pass --force to overwrite.\n`;
        writeErr(msg);
        return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, error: msg };
      }
      const msg = `Configuration file already exists at '${targetPath}'. Use --force to overwrite.\n`;
      writeErr(msg);
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, error: msg };
    }
  }

  // 3. Pre-flight check: verify AI_GATEWAY_API_KEY presence without echoing value
  const hasGatewayKey = Boolean(env["AI_GATEWAY_API_KEY"]);
  if (!hasGatewayKey) {
    writeErr(
      "Notice: AI_GATEWAY_API_KEY is not set in your environment. The default pool uses Vercel AI Gateway routes.\n" +
        "You can set AI_GATEWAY_API_KEY or configure direct provider keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY).\n",
    );
  }

  // 4. Default configuration payload: global includes models; project writes only $schema + non-sensitive keys
  const configContent = useGlobal
    ? {
        $schema:
          "https://raw.githubusercontent.com/jadibdev/dissent-cli/main/schemas/dissentrc.schema.json",
        models: [...DEFAULT_MODEL_POOL],
      }
    : {
        $schema:
          "https://raw.githubusercontent.com/jadibdev/dissent-cli/main/schemas/dissentrc.schema.json",
        format: "text",
        failOn: "review-required",
      };

  const serialized = JSON.stringify(configContent, null, 2) + "\n";

  // 5. Atomic write with 0600 permissions
  const targetDir = path.dirname(targetPath);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const tmpPath = `${targetPath}.tmp.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, { mode: 0o600, encoding: "utf8" });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // chmod might be a no-op on some Windows versions
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore
    }
    const msg = `Error writing configuration: ${err instanceof Error ? err.message : String(err)}\n`;
    writeErr(msg);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, error: msg };
  }

  writeOut(`Initialized Dissent configuration at ${targetPath}\n`);
  return { exitCode: EXIT_CODES.CLEAN, configPath: targetPath };
}
