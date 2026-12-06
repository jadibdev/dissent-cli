import { describe, it, expect } from "vitest";
import {
  translateDirectModelId,
  normalizeAuthorModel,
  resolveWitnessRoutes,
  createWitnessModels,
} from "./models.js";

describe("direct provider routing & translation (Milestone 1B)", () => {
  it("translates Anthropic model IDs replacing dots with dashes", () => {
    expect(translateDirectModelId("anthropic", "claude-sonnet-4.5")).toBe("claude-sonnet-4-5");
    expect(translateDirectModelId("anthropic", "claude-3.7-sonnet")).toBe("claude-3-7-sonnet");
    expect(translateDirectModelId("anthropic", "claude-3-5-sonnet-latest")).toBe(
      "claude-3-5-sonnet-latest",
    );
    // Non-anthropic providers left unchanged
    expect(translateDirectModelId("openai", "gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(translateDirectModelId("google", "gemini-2.5-flash")).toBe("gemini-2.5-flash");
  });

  it("normalizes author model candidates stripping gateway: and direct: prefixes", () => {
    expect(normalizeAuthorModel("gateway:openai/gpt-4o-mini")).toBe("openai/gpt-4o-mini");
    expect(normalizeAuthorModel("direct:anthropic/claude-3-7-sonnet")).toBe(
      "anthropic/claude-3-7-sonnet",
    );
    expect(normalizeAuthorModel("  gpt-4o-mini  ")).toBe("gpt-4o-mini");
  });

  it("resolves explicit direct: route scheme properly", () => {
    const routes = resolveWitnessRoutes([
      "direct:openai/gpt-4o-mini",
      "direct:anthropic/claude-sonnet-4.5",
      "direct:google/gemini-2.5-flash",
    ]);

    expect(routes).toHaveLength(3);
    expect(routes[0]?.scheme).toBe("direct");
    expect(routes[0]?.provider).toBe("openai");
    expect(routes[0]?.modelId).toBe("gpt-4o-mini");

    expect(routes[1]?.scheme).toBe("direct");
    expect(routes[1]?.provider).toBe("anthropic");
    expect(routes[1]?.modelId).toBe("claude-sonnet-4.5");

    expect(routes[2]?.scheme).toBe("direct");
    expect(routes[2]?.provider).toBe("google");
    expect(routes[2]?.modelId).toBe("gemini-2.5-flash");
  });

  it("fails fast with exact missing env var error for direct:openai without falling back to Gateway", async () => {
    const routes = resolveWitnessRoutes(["direct:openai/gpt-4o-mini"]);
    await expect(
      createWitnessModels(routes, {
        env: {
          AI_GATEWAY_API_KEY: "gateway-key-should-not-be-used",
          // OPENAI_API_KEY is missing
        },
      }),
    ).rejects.toThrow(
      "Missing environment variable 'OPENAI_API_KEY' for direct route 'openai/gpt-4o-mini'.",
    );
  });

  it("fails fast with exact missing env var error for direct:anthropic", async () => {
    const routes = resolveWitnessRoutes(["direct:anthropic/claude-3-7-sonnet"]);
    await expect(
      createWitnessModels(routes, {
        env: {
          AI_GATEWAY_API_KEY: "gateway-key",
          // ANTHROPIC_API_KEY is missing
        },
      }),
    ).rejects.toThrow(
      "Missing environment variable 'ANTHROPIC_API_KEY' for direct route 'anthropic/claude-3-7-sonnet'.",
    );
  });

  it("fails fast with exact missing env var error for direct:google", async () => {
    const routes = resolveWitnessRoutes(["direct:google/gemini-2.5-flash"]);
    await expect(
      createWitnessModels(routes, {
        env: {
          AI_GATEWAY_API_KEY: "gateway-key",
          // GOOGLE_GENERATIVE_AI_API_KEY is missing
        },
      }),
    ).rejects.toThrow(
      "Missing environment variable 'GOOGLE_GENERATIVE_AI_API_KEY' for direct route 'google/gemini-2.5-flash'.",
    );
  });

  it("fails fast with missing baseURL for direct:openai-compatible when OPENAI_COMPATIBLE_BASE_URL is not set", async () => {
    const routes = resolveWitnessRoutes(["direct:openai-compatible/local-model"]);
    await expect(
      createWitnessModels(routes, {
        env: { OPENAI_BASE_URL: "https://api.openai.com/v1" },
      }),
    ).rejects.toThrow(
      "Missing baseURL configuration (OPENAI_COMPATIBLE_BASE_URL) for direct route 'openai-compatible/local-model'.",
    );
  });

  it("instantiates direct models via customLoader in test seam", async () => {
    const routes = resolveWitnessRoutes([
      "direct:openai/gpt-4o-mini",
      "direct:anthropic/claude-3-7-sonnet",
    ]);
    const instantiated: string[] = [];

    const models = await createWitnessModels(routes, {
      customLoader: (r) => {
        instantiated.push(`${r.scheme}:${r.provider}/${r.modelId}`);
        return {
          specificationVersion: "v1",
          provider: r.provider,
          modelId: r.modelId,
        } as any;
      },
    });

    expect(Object.keys(models)).toHaveLength(2);
    expect(instantiated).toEqual([
      "direct:openai/gpt-4o-mini",
      "direct:anthropic/claude-3-7-sonnet",
    ]);
  });
});
