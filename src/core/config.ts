import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { resolveGitRoot } from "./context-loader.js";

export const RepoConfigSchema = z
  .object({
    $schema: z.string().optional(),
    models: z.array(z.string().min(1)).optional(),
    format: z.enum(["text", "json"]).optional(),
    failOn: z.enum(["clear", "warnings", "review-required"]).optional(),
    timeout: z.number().int().positive().optional(),
    maxRetries: z.number().int().min(0).optional(),
    maxConcurrency: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    maxDiffBytes: z.number().int().positive().optional(),
    maxContextBytes: z.number().int().positive().optional(),
    compare: z.record(z.string(), z.unknown()).optional(),
    schema: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
    preset: z.string().min(1).optional(),
    ignorePatterns: z.array(z.string()).optional(),
    checks: z.array(z.string()).optional(),
    cmd: z.string().optional(),
    baseURL: z.string().url().optional(),
  })
  .strict();

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export interface LoadedConfig {
  config: RepoConfig;
  configPath?: string | undefined;
  isRepoConfig: boolean;
  trusted: boolean;
  configOverrides: string[];
}

const FORBIDDEN_UNTRUSTED_KEYS: Array<keyof RepoConfig> = [
  "models",
  "compare",
  "schema",
  "preset",
  "ignorePatterns",
  "checks",
  "cmd",
  "baseURL",
];

function isPathInsideRoot(rootDir: string, targetPath: string): boolean {
  const realRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const realTarget = fs.existsSync(targetPath)
    ? fs.realpathSync(targetPath)
    : path.resolve(targetPath);
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getGlobalConfigPath(): string {
  return path.join(os.homedir(), ".config", "dissent", "config.json");
}

function parseAndValidateConfigFile(filePath: string): RepoConfig {
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read config file at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    throw new Error(
      `Invalid JSON in config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config file ${filePath} must be a JSON object.`);
  }

  const result = RepoConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid config in ${filePath}: ${issues}`);
  }
  return result.data;
}

export function findConfigFile(startDir: string): string | null {
  let curr = path.resolve(startDir);
  while (true) {
    const candidateJson = path.join(curr, ".dissentrc.json");
    if (fs.existsSync(candidateJson)) {
      return candidateJson;
    }
    const candidatePlain = path.join(curr, ".dissentrc");
    if (fs.existsSync(candidatePlain)) {
      return candidatePlain;
    }
    const parent = path.dirname(curr);
    if (parent === curr) {
      break;
    }
    curr = parent;
  }
  return null;
}

export function loadConfig(options: {
  cwd?: string | undefined;
  repoRoot?: string | undefined;
  trustRepoConfig?: boolean | undefined;
  explicitConfigPath?: string | undefined;
  globalConfigPath?: string | undefined;
}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? resolveGitRoot(cwd);
  const globalPath = options.globalConfigPath ?? getGlobalConfigPath();
  const globalConfig: RepoConfig = fs.existsSync(globalPath)
    ? parseAndValidateConfigFile(globalPath)
    : {};

  const configPath = options.explicitConfigPath ?? findConfigFile(cwd);

  if (!configPath || !fs.existsSync(configPath)) {
    return {
      config: globalConfig,
      isRepoConfig: false,
      trusted: true,
      configOverrides: [],
    };
  }

  const rawConfig = parseAndValidateConfigFile(configPath);
  const realRepoRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const isRepoConfig = isPathInsideRoot(realRepoRoot, configPath);
  const trusted = !isRepoConfig || Boolean(options.trustRepoConfig);

  const sanitized: RepoConfig = { ...globalConfig };
  const configOverrides: string[] = [];

  for (const [key, val] of Object.entries(rawConfig)) {
    if (val === undefined) continue;
    const isSensitive = FORBIDDEN_UNTRUSTED_KEYS.includes(key as keyof RepoConfig);

    if (isSensitive) {
      if (!trusted) {
        configOverrides.push(`[BLOCKED] ${key} (requires --trust-repo-config)`);
        continue;
      } else {
        configOverrides.push(`[ALLOWED] ${key}`);
      }
    }

    // Path safety validation for schema path if provided as string
    if (key === "schema" && typeof val === "string" && trusted) {
      const resolvedSchemaPath = path.resolve(path.dirname(configPath), val);
      if (fs.existsSync(resolvedSchemaPath)) {
        if (!isPathInsideRoot(realRepoRoot, resolvedSchemaPath)) {
          throw new Error(
            `Security error: Schema path '${val}' escapes repository root '${realRepoRoot}'`,
          );
        }
      }
    }

    (sanitized as Record<string, unknown>)[key] = val;
  }

  return {
    config: sanitized,
    configPath,
    isRepoConfig,
    trusted,
    configOverrides,
  };
}
