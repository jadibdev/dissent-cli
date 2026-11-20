import type { LanguageModel } from "ai";
import { createGateway } from "@ai-sdk/gateway";

export const DEFAULT_MODEL_POOL = [
  "openai/gpt-4o-mini",
  "google/gemini-2.5-flash",
  "zai/glm-4.7-flash",
];

export const CODING_MODEL_POOL = [
  "openai/gpt-5.1-codex-mini",
  "deepseek/deepseek-v3.1",
  "alibaba/qwen3-coder-next",
];

const DISALLOWED_LABELS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "hasownproperty",
  "tostring",
  "valueof",
]);

const VALID_LABEL_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface ParsedWitnessRoute {
  label: string;
  scheme: "gateway" | "direct";
  route: string; // e.g. "openai/gpt-4o-mini"
  provider: string; // e.g. "openai"
  modelId: string; // e.g. "gpt-4o-mini"
}

export interface ModelResolverDeps {
  env?: NodeJS.ProcessEnv | undefined;
  customLoader?:
    | ((route: ParsedWitnessRoute) => Promise<LanguageModel> | LanguageModel)
    | undefined;
}

export function sanitizeAutoLabel(raw: string): string {
  // strip gateway: / direct:
  let clean = raw.replace(/^(gateway|direct):/, "");
  // replace non-alphanumeric chars with '-'
  clean = clean.replace(/[^A-Za-z0-9._-]/g, "-").replace(/-+/g, "-");
  if (!/^[A-Za-z0-9]/.test(clean)) {
    clean = `m-${clean}`;
  }
  if (clean.length > 60) {
    clean = clean.slice(0, 60);
  }
  return clean;
}

export function parseWitnessString(rawInput: string): {
  label?: string | undefined;
  scheme: "gateway" | "direct";
  route: string;
} {
  let input = rawInput.trim();
  let explicitLabel: string | undefined;

  const eqIdx = input.indexOf("=");
  if (eqIdx > 0) {
    explicitLabel = input.slice(0, eqIdx).trim();
    input = input.slice(eqIdx + 1).trim();
  }

  let scheme: "gateway" | "direct" = "gateway";
  if (input.startsWith("gateway:")) {
    scheme = "gateway";
    input = input.slice("gateway:".length).trim();
  } else if (input.startsWith("direct:")) {
    scheme = "direct";
    input = input.slice("direct:".length).trim();
  }

  return { label: explicitLabel, scheme, route: input };
}

export function resolveWitnessRoutes(rawWitnessStrings: string[]): ParsedWitnessRoute[] {
  const inputs = rawWitnessStrings.length > 0 ? rawWitnessStrings : DEFAULT_MODEL_POOL;
  const usedLabels = new Set<string>();
  const results: ParsedWitnessRoute[] = [];

  for (const raw of inputs) {
    const parsed = parseWitnessString(raw);
    let label = parsed.label;

    if (label) {
      const lower = label.toLowerCase();
      if (DISALLOWED_LABELS.has(lower) || !VALID_LABEL_REGEX.test(label)) {
        throw new Error(
          `Invalid witness label '${label}': must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ and not be an Object prototype property.`,
        );
      }
      if (usedLabels.has(label)) {
        throw new Error(`Duplicate explicit witness label: '${label}'`);
      }
    } else {
      let base = sanitizeAutoLabel(parsed.route);
      const lower = base.toLowerCase();
      if (DISALLOWED_LABELS.has(lower) || !VALID_LABEL_REGEX.test(base)) {
        base = `w-${base}`;
      }
      let candidate = base;
      let counter = 2;
      while (usedLabels.has(candidate)) {
        candidate = `${base}-${counter++}`;
      }
      label = candidate;
    }

    usedLabels.add(label);

    const parts = parsed.route.split("/");
    const provider = parts.length > 1 ? (parts[0] ?? "unknown") : "unknown";
    const modelId = parts.length > 1 ? parts.slice(1).join("/") : parsed.route;

    results.push({
      label,
      scheme: parsed.scheme,
      route: parsed.route,
      provider,
      modelId,
    });
  }

  return results;
}

export async function createWitnessModels(
  parsedRoutes: ParsedWitnessRoute[],
  deps: ModelResolverDeps = {},
): Promise<Record<string, LanguageModel>> {
  const env = deps.env ?? process.env;
  const out: Record<string, LanguageModel> = {};

  let gatewayInstance: ReturnType<typeof createGateway> | null = null;

  for (const route of parsedRoutes) {
    if (deps.customLoader) {
      out[route.label] = await deps.customLoader(route);
      continue;
    }

    if (route.scheme === "gateway") {
      const apiKey = env["AI_GATEWAY_API_KEY"];
      if (!apiKey) {
        throw new Error(
          `Missing environment variable 'AI_GATEWAY_API_KEY' for gateway route '${route.route}'. (Explicit routing error: never falling back automatically).`,
        );
      }
      if (!gatewayInstance) {
        gatewayInstance = createGateway({ apiKey });
      }
      out[route.label] = gatewayInstance(route.route);
    } else if (route.scheme === "direct") {
      // Direct provider routing
      const prov = route.provider.toLowerCase();
      if (prov === "openai") {
        const key = env["OPENAI_API_KEY"];
        if (!key)
          throw new Error(
            `Missing environment variable 'OPENAI_API_KEY' for direct route '${route.route}'.`,
          );
        const { createOpenAI } = await import("@ai-sdk/openai");
        out[route.label] = createOpenAI({ apiKey: key })(route.modelId);
      } else if (prov === "anthropic") {
        const key = env["ANTHROPIC_API_KEY"];
        if (!key)
          throw new Error(
            `Missing environment variable 'ANTHROPIC_API_KEY' for direct route '${route.route}'.`,
          );
        const { createAnthropic } = await import("@ai-sdk/anthropic");
        out[route.label] = createAnthropic({ apiKey: key })(route.modelId);
      } else if (prov === "google") {
        const key = env["GOOGLE_GENERATIVE_AI_API_KEY"];
        if (!key)
          throw new Error(
            `Missing environment variable 'GOOGLE_GENERATIVE_AI_API_KEY' for direct route '${route.route}'.`,
          );
        const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
        out[route.label] = createGoogleGenerativeAI({ apiKey: key })(route.modelId);
      } else {
        throw new Error(`Unsupported direct provider '${prov}' for route '${route.route}'.`);
      }
    }
  }

  return out;
}
