import fs from "node:fs";
import path from "node:path";

export interface RepoConfig {
  models?: string[] | undefined;
  format?: "text" | "json" | undefined;
  failOn?: "clear" | "warnings" | "review-required" | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxDiffBytes?: number | undefined;
  maxContextBytes?: number | undefined;
  // Sensitive keys (forbidden in untrusted repo config without --trust-repo-config):
  compare?: Record<string, unknown> | undefined;
  schema?: string | Record<string, unknown> | undefined;
  preset?: string | undefined;
  ignorePatterns?: string[] | undefined;
  checks?: string[] | undefined;
  cmd?: string | undefined;
  baseURL?: string | undefined;
}

export interface LoadedConfig {
  config: RepoConfig;
  configPath?: string | undefined;
  isRepoConfig: boolean;
  trusted: boolean;
  configOverrides: string[];
}

const FORBIDDEN_UNTRUSTED_KEYS: Array<keyof RepoConfig> = [
  "compare",
  "schema",
  "preset",
  "ignorePatterns",
  "checks",
  "cmd",
  "baseURL",
];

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
}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? cwd;
  const configPath = options.explicitConfigPath ?? findConfigFile(cwd);

  if (!configPath || !fs.existsSync(configPath)) {
    return {
      config: {},
      isRepoConfig: false,
      trusted: true,
      configOverrides: [],
    };
  }

  let rawContent: string;
  try {
    rawContent = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read config file at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    throw new Error(
      `Invalid JSON in config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config file ${configPath} must be a JSON object.`);
  }

  const rawConfig = parsed as RepoConfig;
  const realRepoRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const realConfigPath = fs.existsSync(configPath)
    ? fs.realpathSync(configPath)
    : path.resolve(configPath);
  const isRepoConfig = realConfigPath.startsWith(realRepoRoot);
  const trusted = !isRepoConfig || Boolean(options.trustRepoConfig);

  const sanitized: RepoConfig = {};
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
        const realSchemaPath = fs.realpathSync(resolvedSchemaPath);
        if (!realSchemaPath.startsWith(realRepoRoot)) {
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
