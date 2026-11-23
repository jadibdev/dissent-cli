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

export function translateDirectModelId(provider: string, modelId: string): string {
  const prov = provider.toLowerCase();
  if (prov === "anthropic") {
    // Anthropic direct model IDs use dashes rather than dots (e.g. claude-3-5-sonnet, claude-3-7-sonnet)
    return modelId.replace(/\./g, "-");
  }
  return modelId;
}

export function normalizeAuthorModel(authorModel: string): string {
  let clean = authorModel.trim();
  clean = clean.replace(/^(gateway|direct):/, "");
  return clean;
}

export function matchesAuthorModel(route: ParsedWitnessRoute, authorModel: string): boolean {
  const normAuthor = normalizeAuthorModel(authorModel).toLowerCase();
  if (!normAuthor) return false;
  const normDash = (s: string) => s.replace(/\./g, "-").toLowerCase();

  if (route.route.toLowerCase() === normAuthor || normDash(route.route) === normDash(normAuthor)) {
    return true;
  }
  if (!normAuthor.includes("/")) {
    return (
      route.modelId.toLowerCase() === normAuthor || normDash(route.modelId) === normDash(normAuthor)
    );
  }
  return false;
}

export function resolveAuthorExclusions(
  routes: ParsedWitnessRoute[],
  authorModel: string,
): string[] {
  const excluded = new Set<string>();
  for (const r of routes) {
    if (!matchesAuthorModel(r, authorModel)) continue;
    if (r.scheme === "direct") {
      excluded.add(`${r.provider}/${translateDirectModelId(r.provider, r.modelId)}`);
    } else {
      excluded.add(r.route);
    }
  }
  return Array.from(excluded);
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
  const normalizedInputs = rawWitnessStrings
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const inputs = normalizedInputs.length > 0 ? normalizedInputs : DEFAULT_MODEL_POOL;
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
      const translatedModelId = translateDirectModelId(prov, route.modelId);
      if (prov === "openai") {
        const key = env["OPENAI_API_KEY"];
        if (!key) {
          throw new Error(
            `Missing environment variable 'OPENAI_API_KEY' for direct route '${route.route}'.`,
          );
        }
        const { createOpenAI } = await import("@ai-sdk/openai");
        const baseURL = env["OPENAI_BASE_URL"];
        out[route.label] = createOpenAI({ apiKey: key, ...(baseURL ? { baseURL } : {}) })(
          translatedModelId,
        );
      } else if (prov === "anthropic") {
        const key = env["ANTHROPIC_API_KEY"];
        if (!key) {
          throw new Error(
            `Missing environment variable 'ANTHROPIC_API_KEY' for direct route '${route.route}'.`,
          );
        }
        const { createAnthropic } = await import("@ai-sdk/anthropic");
        const baseURL = env["ANTHROPIC_BASE_URL"];
        out[route.label] = createAnthropic({ apiKey: key, ...(baseURL ? { baseURL } : {}) })(
          translatedModelId,
        );
      } else if (prov === "google") {
        const key = env["GOOGLE_GENERATIVE_AI_API_KEY"];
        if (!key) {
          throw new Error(
            `Missing environment variable 'GOOGLE_GENERATIVE_AI_API_KEY' for direct route '${route.route}'.`,
          );
        }
        const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
        const baseURL = env["GOOGLE_BASE_URL"];
        out[route.label] = createGoogleGenerativeAI({
          apiKey: key,
          ...(baseURL ? { baseURL } : {}),
        })(translatedModelId);
      } else if (prov === "openai-compatible" || prov === "ollama" || prov === "vllm") {
        const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
        let baseURL: string | undefined;
        let apiKey: string;
        if (prov === "ollama") {
          baseURL = env["OLLAMA_BASE_URL"] ?? "http://localhost:11434/v1";
          apiKey = env["OLLAMA_API_KEY"] ?? "ollama";
        } else if (prov === "vllm") {
          baseURL = env["VLLM_BASE_URL"] ?? "http://localhost:8000/v1";
          apiKey = env["VLLM_API_KEY"] ?? "vllm";
        } else {
          baseURL = env["OPENAI_COMPATIBLE_BASE_URL"];
          apiKey = env["OPENAI_COMPATIBLE_API_KEY"] ?? "dummy";
        }
        if (!baseURL) {
          throw new Error(
            `Missing baseURL configuration (OPENAI_COMPATIBLE_BASE_URL) for direct route '${route.route}'.`,
          );
        }
        const client = createOpenAICompatible({
          name: prov,
          baseURL,
          apiKey,
        });
        out[route.label] = client(translatedModelId);
      } else {
        throw new Error(`Unsupported direct provider '${prov}' for route '${route.route}'.`);
      }
    }
  }

  return out;
}

export function getRouteKeyPresence(
  routes: ParsedWitnessRoute[],
  env: NodeJS.ProcessEnv = process.env,
): Record<string, boolean> {
  const presence: Record<string, boolean> = {};
  for (const route of routes) {
    if (route.scheme === "gateway") {
      presence["AI_GATEWAY_API_KEY"] = Boolean(env["AI_GATEWAY_API_KEY"]);
    } else if (route.provider === "openai") {
      presence["OPENAI_API_KEY"] = Boolean(env["OPENAI_API_KEY"]);
    } else if (route.provider === "anthropic") {
      presence["ANTHROPIC_API_KEY"] = Boolean(env["ANTHROPIC_API_KEY"]);
    } else if (route.provider === "google") {
      presence["GOOGLE_GENERATIVE_AI_API_KEY"] = Boolean(env["GOOGLE_GENERATIVE_AI_API_KEY"]);
    } else if (route.provider === "ollama") {
      presence["OLLAMA_API_KEY"] = Boolean(env["OLLAMA_API_KEY"]);
    } else if (route.provider === "vllm") {
      presence["VLLM_API_KEY"] = Boolean(env["VLLM_API_KEY"]);
    } else if (route.provider === "openai-compatible") {
      presence["OPENAI_COMPATIBLE_API_KEY"] = Boolean(env["OPENAI_COMPATIBLE_API_KEY"]);
    }
  }
  return presence;
}
