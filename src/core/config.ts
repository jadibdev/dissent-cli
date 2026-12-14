import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { resolveGitRoot, resolveRealPathWithFallback } from "./context-loader.js";
import { SOFT_SINGLE_PROMPT_CAP_BYTES } from "./pricing.js";

export const MAX_CONFIG_BYTES = 64 * 1024; // 64 KB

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
    gateQuorum: z.enum(["any", "majority", "all"]).optional(),
    checks: z
      .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/), z.string().min(1))
      .optional(),
    autoCheck: z.boolean().optional(),
    ignorePatterns: z.array(z.string()).optional(),
  })
  .strict();

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export type ByteLimitCapKey = "maxDiffBytes" | "maxContextBytes";

export interface LoadedConfig {
  config: RepoConfig;
  configPath?: string | undefined;
  isRepoConfig: boolean;
  trusted: boolean;
  checksFromRepo?: boolean | undefined;
  configOverrides: string[];
  untrustedCapKeys: ByteLimitCapKey[];
}

const FORBIDDEN_UNTRUSTED_KEYS: Array<keyof RepoConfig> = [
  "models",
  "compare",
  "schema",
  "preset",
  "gateQuorum",
  "checks",
  "ignorePatterns",
];

// Never read from repo-local .dissentrc.json even when --trust-repo-config is passed.
const GLOBAL_ONLY_KEYS: Array<keyof RepoConfig> = ["autoCheck"];

const FAIL_ON_RANK: Record<"review-required" | "warnings" | "clear", number> = {
  "review-required": 1,
  warnings: 2,
  clear: 3,
};

const CAP_KEYS = [
  "timeout",
  "maxRetries",
  "maxConcurrency",
  "maxOutputTokens",
  "maxDiffBytes",
  "maxContextBytes",
] as const;

const BUILTIN_CAP_CEILINGS: Record<(typeof CAP_KEYS)[number], number> = {
  timeout: 180_000,
  maxRetries: 0,
  maxConcurrency: 4,
  maxOutputTokens: 8192,
  maxDiffBytes: SOFT_SINGLE_PROMPT_CAP_BYTES,
  maxContextBytes: SOFT_SINGLE_PROMPT_CAP_BYTES,
};

function isPathInsideRoot(rootDir: string, targetPath: string): boolean {
  const realRoot = resolveRealPathWithFallback(rootDir);
  const realTarget = resolveRealPathWithFallback(targetPath);
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getGlobalConfigPath(homeDir?: string | undefined): string {
  return path.join(homeDir ?? os.homedir(), ".config", "dissent", "config.json");
}

function parseAndValidateConfigFile(filePath: string): RepoConfig {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(
      `Failed to inspect config file at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (stat.isDirectory()) {
    throw new Error(`Config path ${filePath} is a directory, expected a JSON file.`);
  }
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new Error(
      `Config file ${filePath} exceeds maximum allowed size of ${MAX_CONFIG_BYTES} bytes (${stat.size} bytes).`,
    );
  }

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
  homeDir?: string | undefined;
  trustRepoConfig?: boolean | undefined;
  explicitConfigPath?: string | undefined;
  globalConfigPath?: string | undefined;
  poolDiffLimitBytes?: number | undefined;
  poolContextLimitBytes?: number | undefined;
}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? resolveGitRoot(cwd);
  const globalPath = options.globalConfigPath ?? getGlobalConfigPath(options.homeDir);
  const globalConfig: RepoConfig = fs.existsSync(globalPath)
    ? parseAndValidateConfigFile(globalPath)
    : {};

  const configPath = options.explicitConfigPath ?? findConfigFile(cwd);

  if (!configPath || !fs.existsSync(configPath)) {
    return {
      config: globalConfig,
      isRepoConfig: false,
      trusted: true,
      checksFromRepo: false,
      configOverrides: [],
      untrustedCapKeys: [],
    };
  }

  const rawConfig = parseAndValidateConfigFile(configPath);
  const realRepoRoot = resolveRealPathWithFallback(repoRoot);
  const isRepoConfig = isPathInsideRoot(realRepoRoot, configPath);
  const trusted = !isRepoConfig || Boolean(options.trustRepoConfig);

  const sanitized: RepoConfig = { ...globalConfig };
  const configOverrides: string[] = [];
  const untrustedCapKeys: ByteLimitCapKey[] = [];
  let checksFromRepo = false;

  for (const [key, val] of Object.entries(rawConfig)) {
    if (val === undefined) continue;
    if (isRepoConfig && GLOBAL_ONLY_KEYS.includes(key as keyof RepoConfig)) {
      configOverrides.push(
        `[BLOCKED] ${key} (allowed only via CLI or global ~/.config/dissent/config.json, never repo config)`,
      );
      continue;
    }

    const isSensitive = FORBIDDEN_UNTRUSTED_KEYS.includes(key as keyof RepoConfig);

    if (isSensitive) {
      if (!trusted) {
        configOverrides.push(`[BLOCKED] ${key} (requires --trust-repo-config)`);
        continue;
      } else {
        configOverrides.push(`[ALLOWED] ${key}`);
        if (key === "checks" && isRepoConfig) {
          checksFromRepo = true;
        }
      }
    }

    // Monotonic failOn tightening for untrusted repo configs
    if (key === "failOn" && !trusted) {
      const baseline = globalConfig.failOn ?? "review-required";
      const candidate = val as "clear" | "warnings" | "review-required";
      if (FAIL_ON_RANK[candidate] < FAIL_ON_RANK[baseline]) {
        configOverrides.push(
          `[BLOCKED] failOn: cannot loosen trusted '${baseline}' to '${candidate}' (requires --trust-repo-config)`,
        );
        continue;
      }
    }

    // Monotonic resource/spend cap ceiling for untrusted repo configs
    if ((CAP_KEYS as readonly string[]).includes(key) && !trusted) {
      const capKey = key as (typeof CAP_KEYS)[number];
      const poolCeiling =
        capKey === "maxDiffBytes"
          ? options.poolDiffLimitBytes
          : capKey === "maxContextBytes"
            ? options.poolContextLimitBytes
            : undefined;
      const globalCeiling = globalConfig[capKey];
      const baselineCeiling =
        poolCeiling !== undefined
          ? Math.min(globalCeiling ?? Infinity, poolCeiling)
          : (globalCeiling ?? BUILTIN_CAP_CEILINGS[capKey]);
      const numVal = val as number;
      if (capKey === "maxDiffBytes" || capKey === "maxContextBytes") {
        // Untrusted byte caps act strictly as Math.min(untrustedValue, computedPoolLimit)
        // in the pipeline unless clamped directly back to a trusted global ceiling.
        if (globalCeiling === undefined || numVal < globalCeiling) {
          untrustedCapKeys.push(capKey);
        }
      }
      if (numVal > baselineCeiling) {
        configOverrides.push(
          `[BLOCKED] ${capKey}: clamped ${numVal} to ceiling ${baselineCeiling} (requires --trust-repo-config)`,
        );
        (sanitized as Record<string, unknown>)[capKey] = baselineCeiling;
        continue;
      }
    }

    // Resolve and contain schema file path relative to the config file directory
    if (key === "schema" && typeof val === "string" && trusted) {
      const trimmed = val.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        const resolvedSchemaPath = path.resolve(path.dirname(configPath), trimmed);
        if (isRepoConfig && !isPathInsideRoot(realRepoRoot, resolvedSchemaPath)) {
          throw new Error(
            `Security error: Schema path '${val}' escapes repository root '${realRepoRoot}'`,
          );
        }
        if (!fs.existsSync(resolvedSchemaPath)) {
          throw new Error(
            `Schema path '${val}' configured in '${configPath}' not found at '${resolvedSchemaPath}'.`,
          );
        }
        (sanitized as Record<string, unknown>)["schema"] =
          fs.realpathSync.native(resolvedSchemaPath);
        continue;
      }
    }

    (sanitized as Record<string, unknown>)[key] = val;
  }

  return {
    config: sanitized,
    configPath,
    isRepoConfig,
    trusted,
    checksFromRepo,
    configOverrides,
    untrustedCapKeys,
  };
}
