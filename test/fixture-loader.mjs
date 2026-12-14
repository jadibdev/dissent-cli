import fs from "node:fs";

const fixturesPath = process.env.DISSENT_CLI_FIXTURES;
const capturePath = process.env.DISSENT_CAPTURE_REQUESTS;
const failOnNetwork = process.env.DISSENT_FAIL_ON_NETWORK === "1";

function loadFixtures() {
  if (!fixturesPath) return null;
  return JSON.parse(fs.readFileSync(fixturesPath, "utf8"));
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v[0] : String(v);
  }
  return undefined;
}

globalThis.fetch = async function fixtureFetch(input, init = {}) {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (failOnNetwork) {
    throw new Error(`Unexpected network fetch during hermetic test: ${url}`);
  }

  const fixtures = loadFixtures();
  if (!fixtures) {
    throw new Error(`DISSENT_CLI_FIXTURES not configured for fetch: ${url}`);
  }

  if (url.endsWith("/v1/models") || url.includes("/v1/models?")) {
    return new Response(JSON.stringify(fixtures.gatewayModels ?? { data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const reqHeaders =
    init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined);
  const modelId = getHeader(reqHeaders, "ai-language-model-id") ?? "unknown";
  const bodyStr = typeof init?.body === "string" ? init.body : "";

  if (capturePath) {
    fs.appendFileSync(capturePath, JSON.stringify({ url, modelId, body: bodyStr }) + "\n", "utf8");
  }

  if (fixtures.delayMs && fixtures.delayMs > 0) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, fixtures.delayMs);
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(init.signal.reason ?? new Error("Aborted"));
        },
        { once: true },
      );
    });
  }

  if (url.includes("/config") && fixtures.gatewayConfig) {
    return new Response(JSON.stringify(fixtures.gatewayConfig), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const failure = fixtures.failModels?.[modelId];
  if (failure) {
    return new Response(failure.body ?? JSON.stringify({ error: { message: "mock failure" } }), {
      status: failure.status ?? 500,
      headers: { "content-type": "application/json" },
    });
  }

  const payload =
    fixtures.byModel && Object.prototype.hasOwnProperty.call(fixtures.byModel, modelId)
      ? fixtures.byModel[modelId]
      : fixtures.defaultPayload;

  const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});

  return new Response(
    JSON.stringify({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 45, text: 45, reasoning: 0 },
      },
      warnings: [],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};
