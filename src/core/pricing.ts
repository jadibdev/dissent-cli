import { createGateway } from "@ai-sdk/gateway";

export type GatewayMetadataResult = Awaited<
  ReturnType<ReturnType<typeof createGateway>["getAvailableModels"]>
>;

export const PRICING_TABLE_DATE = "2026-11-23";
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const STALE_DAYS = 60;
const MS_PER_DAY = 86_400_000;

export interface ModelPricingEntry {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

/**
 * Offline conservative reference pricing (USD per 1M tokens) stamped with PRICING_TABLE_DATE.
 * Used for zero-network --dry-run estimation and fallback when gateway metadata is unavailable.
 */
export const OFFLINE_MODEL_PRICING: Record<string, ModelPricingEntry> = {
  "openai/gpt-4o-mini": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "openai/gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
  "openai/gpt-4.1-mini": { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
  "openai/gpt-4.1": { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 },
  "openai/o3-mini": { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 },
  "google/gemini-2.5-flash": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "google/gemini-2.5-pro": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },
  "zai/glm-4.7-flash": { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  "anthropic/claude-haiku-4.5": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },
  "anthropic/claude-3-5-haiku-20241022": { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 },
  "anthropic/claude-sonnet-4.5": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "anthropic/claude-sonnet-4-5": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "anthropic/claude-3-5-sonnet-20241022": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "anthropic/claude-opus-4.5": { inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0 },
  "deepseek/deepseek-chat": { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  "deepseek/deepseek-reasoner": { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 },
  "xai/grok-3-mini": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 0.5 },
  "qwen/qwen-2.5-coder-32b-instruct": { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.4 },
};

let cachedGatewayPricing: Record<string, ModelPricingEntry> | null = null;

export function clearGatewayPricingCache(): void {
  cachedGatewayPricing = null;
}

export function isPricingTableStale(now: Date = new Date(), maxAgeDays = STALE_DAYS): boolean {
  const stampedMs = Date.parse(`${PRICING_TABLE_DATE}T00:00:00Z`);
  if (!Number.isFinite(stampedMs)) return true;
  return now.getTime() - stampedMs > maxAgeDays * MS_PER_DAY;
}

export function estimateInputTokensPerWitness(prompt: string, instructions?: string): number {
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  const instrBytes = instructions ? Buffer.byteLength(instructions, "utf8") : 0;
  // Deliberately conservative budget guard: code diffs and JSON tokenize closer to
  // ~3 bytes/token than English prose's ~4 bytes/token, so dividing by 3 errs high
  // to prevent --max-input-tokens and --max-cost from under-estimating payloads.
  return Math.ceil((promptBytes + instrBytes) / 3);
}

function normalizeModelLookupKey(route: string): string {
  return route
    .trim()
    .toLowerCase()
    .replace(/^(direct|gateway):/, "");
}

export function lookupModelPricing(
  route: string,
  livePricing?: Record<string, ModelPricingEntry>,
): { entry: ModelPricingEntry; source: "gateway" | "offline" } | undefined {
  const key = normalizeModelLookupKey(route);
  if (livePricing && livePricing[key]) {
    return { entry: livePricing[key]!, source: "gateway" };
  }
  if (OFFLINE_MODEL_PRICING[key]) {
    return { entry: OFFLINE_MODEL_PRICING[key]!, source: "offline" };
  }
  return undefined;
}

export async function fetchGatewayPricingCached(
  gatewayApiKey?: string,
  deps?: { fetchMetadata?: () => Promise<GatewayMetadataResult> },
): Promise<Record<string, ModelPricingEntry>> {
  if (cachedGatewayPricing) {
    return cachedGatewayPricing;
  }

  let meta: GatewayMetadataResult;
  if (deps?.fetchMetadata) {
    meta = await deps.fetchMetadata();
  } else {
    const provider = createGateway(gatewayApiKey ? { apiKey: gatewayApiKey } : {});
    meta = await provider.getAvailableModels();
  }

  const map: Record<string, ModelPricingEntry> = {};
  for (const model of meta.models) {
    if (!model.pricing) continue;
    const inPerToken = Number(model.pricing.input);
    const outPerToken = Number(model.pricing.output);
    if (!Number.isFinite(inPerToken) || !Number.isFinite(outPerToken)) continue;
    map[normalizeModelLookupKey(model.id)] = {
      inputPerMillionUsd: Number((inPerToken * 1_000_000).toFixed(6)),
      outputPerMillionUsd: Number((outPerToken * 1_000_000).toFixed(6)),
    };
  }

  cachedGatewayPricing = map;
  return map;
}

export interface CostEstimate {
  pricedAt: string;
  pricingStale: boolean;
  perWitnessInputTokens: number;
  totalEstimatedInputTokens: number;
  maxOutputTokensPerWitness: number;
  maxEstimatedUsd: number | null;
  unknownModels: string[];
  pricingSource: "offline" | "gateway" | "partial" | "none";
}

export function estimateRunCost(params: {
  routes: string[];
  estimatedInputTokensPerWitness: number;
  maxOutputTokensPerWitness: number;
  livePricing?: Record<string, ModelPricingEntry> | undefined;
  now?: Date | undefined;
}): CostEstimate {
  const unknownModels: string[] = [];
  let sumUsd = 0;
  let gatewayCount = 0;
  let offlineCount = 0;

  for (const route of params.routes) {
    const found = lookupModelPricing(route, params.livePricing);
    if (!found) {
      unknownModels.push(route);
      continue;
    }
    if (found.source === "gateway") gatewayCount++;
    else offlineCount++;

    const inCost =
      (params.estimatedInputTokensPerWitness / 1_000_000) * found.entry.inputPerMillionUsd;
    const outCost =
      (params.maxOutputTokensPerWitness / 1_000_000) * found.entry.outputPerMillionUsd;
    sumUsd += inCost + outCost;
  }

  let pricingSource: CostEstimate["pricingSource"] = "none";
  if (unknownModels.length === 0 && params.routes.length > 0) {
    if (gatewayCount > 0 && offlineCount === 0) pricingSource = "gateway";
    else if (offlineCount > 0 && gatewayCount === 0) pricingSource = "offline";
    else pricingSource = "partial";
  } else if (gatewayCount > 0 || offlineCount > 0) {
    pricingSource = "partial";
  }

  return {
    pricedAt: PRICING_TABLE_DATE,
    pricingStale: isPricingTableStale(params.now),
    perWitnessInputTokens: params.estimatedInputTokensPerWitness,
    totalEstimatedInputTokens: params.estimatedInputTokensPerWitness * params.routes.length,
    maxOutputTokensPerWitness: params.maxOutputTokensPerWitness,
    maxEstimatedUsd: unknownModels.length === 0 ? Number(sumUsd.toFixed(6)) : null,
    unknownModels,
    pricingSource,
  };
}

export function computeActualCost(
  perWitnessUsage: Record<
    string,
    { inputTokens: number | null; outputTokens: number | null } | null
  >,
  labelToRoute: Record<string, string>,
  livePricing?: Record<string, ModelPricingEntry>,
): number | null {
  let totalUsd = 0;
  let hasAnyUsage = false;

  for (const [label, usage] of Object.entries(perWitnessUsage)) {
    if (!usage) continue;
    if (usage.inputTokens === null || usage.outputTokens === null) {
      return null;
    }
    const route = labelToRoute[label] ?? label;
    const found = lookupModelPricing(route, livePricing);
    if (!found) {
      return null;
    }
    hasAnyUsage = true;
    totalUsd +=
      (usage.inputTokens / 1_000_000) * found.entry.inputPerMillionUsd +
      (usage.outputTokens / 1_000_000) * found.entry.outputPerMillionUsd;
  }

  return hasAnyUsage ? Number(totalUsd.toFixed(6)) : null;
}
