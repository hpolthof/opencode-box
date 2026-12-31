import { describe, test, expect } from "bun:test";
import {
  MODELS_DEV_URL, MODELS_DEV_MAX_BYTES, fetchModelsDevPricing, lookupModelsDevPricing,
  type PricingFetch,
} from "../src/piai/modelsDevPricing";

function catalog() {
  return {
    openai: { id: "openai", models: {
      "gpt-x": { id: "gpt-x", cost: { input: 1.25, output: 10, cache_read: 0.125 }},
      "free": { cost: { input: 0, output: 0 }},
      "bad": { cost: { input: "1", output: 4 }},
      "advisory-only": { name: "No token pricing" },
      "mismatch": { id: "another", cost: { input: 1, output: 1 }},
    }},
    anthropic: { models: {
      "claude-x": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }},
    }},
    openrouter: { models: {
      "openai/gpt-x": { canonical_model_id: "openai/gpt-x", cost: { input: 2, output: 20 }},
    }},
  };
}
const serve = (body: unknown): PricingFetch => async () => Response.json(body);

describe("models.dev pricing", () => {
  test("fixed unauthenticated GET, timestamp, exact provider and USD/million values", async () => {
    const snapshot = await fetchModelsDevPricing(async (input, init) => {
      expect(input).toBe(MODELS_DEV_URL);
      expect(init?.method).toBe("GET");
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json(catalog());
    }, () => new Date("2026-12-31T12:00:00Z"));
    expect(lookupModelsDevPricing(snapshot, "openai", "gpt-x")).toEqual({
      source: "models.dev", fetchedAt: "2026-12-31T12:00:00.000Z",
      provider: "openai", modelId: "gpt-x", applicability: "list-price",
      rate: { input: 1.25, output: 10, cacheRead: 0.125 },
    });
    expect(lookupModelsDevPricing(snapshot, "anthropic", "claude-x")?.rate.cacheWrite).toBe(3.75);
    expect(lookupModelsDevPricing(snapshot, "openrouter", "openai/gpt-x")?.rate.input).toBe(2);
  });
  test("subscription always labeled reference-only, missing cache not zero", async () => {
    const snapshot = await fetchModelsDevPricing(serve(catalog()));
    expect(lookupModelsDevPricing(snapshot, "openai", "gpt-x", "subscription")?.applicability).toBe("reference-only");
    expect(lookupModelsDevPricing(snapshot, "openai", "free")?.rate).toEqual({input: 0, output: 0});
    expect(lookupModelsDevPricing(snapshot, "openai", "gpt-x")?.rate.cacheWrite).toBeUndefined();
    expect(snapshot.models.openai).toContainEqual({id:"advisory-only", name:"No token pricing"});
    expect(lookupModelsDevPricing(snapshot,"openai","advisory-only")).toBeUndefined();
  });
  test("never guess replacements, custom providers or canonical IDs", async () => {
    const snapshot = await fetchModelsDevPricing(serve(catalog()));
    for (const [provider, id] of [
      ["openai", "gpt-x-latest"], ["openai", "GPT-X"], ["openrouter", "gpt-x"],
      ["custom", "gpt-x"], ["openai-codex", "gpt-x"], ["openai", "bad"],
      ["openai", "mismatch"], ["openai", "__proto__"], ["openai", "constructor"],
    ]) expect(lookupModelsDevPricing(snapshot, provider!, id!)).toBeUndefined();
  });
  test("fails malformed or partial snapshots instead of marking refresh successful", async () => {
    for (const body of [null, {}, { openai: catalog().openai },
      {...catalog(), openrouter:{models:{}}}, {...catalog(), anthropic:{models:{x:{cost:{input: -1,output:2}}}}}]) {
      await expect(fetchModelsDevPricing(serve(body))).rejects.toThrow();
    }
  });
  test("does not reveal arbitrary upstream errors or bodies", async () => {
    await expect(fetchModelsDevPricing(async () => { throw new Error("private secret"); }))
      .rejects.toThrow("Unable to refresh models.dev pricing");
    await expect(fetchModelsDevPricing(async () => new Response("private secret", {status: 429})))
      .rejects.toThrow("Models.dev request failed");
  });
  test("enforces advertised and streamed byte limits", async () => {
    await expect(fetchModelsDevPricing(async () => new Response("x", {
      headers: {"content-length": String(MODELS_DEV_MAX_BYTES + 1)}
    }))).rejects.toThrow("exceeds size limit");
    const chunk = new Uint8Array(1024 * 1024);
    let count = 0;
    await expect(fetchModelsDevPricing(async () => new Response(new ReadableStream({
      pull(controller) {
        if (count++ < 34) controller.enqueue(chunk);
        else controller.close();
      }
    })))).rejects.toThrow("exceeds size limit");
  });
});
