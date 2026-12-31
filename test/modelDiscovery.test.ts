import { test } from "bun:test";
import assert from "node:assert/strict";
import { discoverProviderModels, ModelDiscoveryError, type CatalogFetch } from "../src/piai/modelDiscovery";

type MockCall = { url: URL; init?: RequestInit };
function mockCatalog(...responses: (Response | unknown)[]) {
  const calls: MockCall[] = [];
  const fetcher: CatalogFetch = async (input, init) => {
    calls.push({ url: new URL(input), init });
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    assert.ok(responses.length, "unexpected model endpoint call");
    const result = responses.shift();
    return result instanceof Response ? result : Response.json(result);
  };
  return { calls, fetcher };
}

test("OpenAI API key inventory follows documented cursor and keeps first duplicate", async () => {
  const mock = mockCatalog(
    { data: [{ id: "gpt-x" }, { id: "gpt-x", name: "duplicate" }], has_more: true, last_id: "gpt-x" },
    { data: [{ id: "gpt-y" }], has_more: false }
  );
  assert.deepEqual(await discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, mock.fetcher), [
    { id: "gpt-x" }, { id: "gpt-y" },
  ]);
  assert.equal(mock.calls[0]!.url.origin, "https://api.openai.com");
  assert.equal(mock.calls[0]!.url.pathname, "/v1/models");
  assert.equal(new Headers(mock.calls[0]!.init?.headers).get("authorization"), "Bearer test-secret");
  assert.equal(mock.calls[1]!.url.searchParams.get("after"), "gpt-x");
  assert.equal(mock.calls[0]!.init?.signal, mock.calls[1]!.init?.signal);
});

test("OpenAI supports legacy unpaginated list response", async () => {
  const mock = mockCatalog({ data: [{ id: "test-gpt" }] });
  assert.deepEqual(await discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, mock.fetcher), [{ id: "test-gpt" }]);
  assert.equal(mock.calls.length, 1);
});

test("Anthropic uses its documented API key, version and pagination", async () => {
  const mock = mockCatalog(
    { data: [{ id: "claude-x", display_name: "Claude X" }], has_more: true, last_id: "claude-x" },
    { data: [{ id: "claude-y" }], has_more: false, last_id: "claude-y" }
  );
  const models = await discoverProviderModels({ provider: "anthropic", apiKey: "test-secret" }, mock.fetcher);
  assert.deepEqual(models, [{ id: "claude-x", name: "Claude X" }, { id: "claude-y" }]);
  assert.equal(mock.calls[0]!.url.origin, "https://api.anthropic.com");
  const headers = new Headers(mock.calls[0]!.init?.headers);
  assert.equal(headers.get("x-api-key"), "test-secret");
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("authorization"), null);
  assert.equal(mock.calls[1]!.url.searchParams.get("after_id"), "claude-x");
});

const validOpenRouter = {
  id: "vendor/new-model",
  name: "New model",
  endpoints: ["/api/v1/chat/completions"],
  architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  context_length: 128_000,
  top_provider: { context_length: 100_000, max_completion_tokens: 32_000 },
  pricing: { prompt: "0.000002", completion: "0.000008", input_cache_read: "0.0000005" },
};

test("OpenRouter reads user-specific catalog and enriches only verified chat metadata", async () => {
  const mock = mockCatalog({
    data: [
      validOpenRouter,
      { ...validOpenRouter, id: "vendor/audio", endpoints: ["/api/v1/audio/transcriptions"] },
      { ...validOpenRouter, id: "vendor/missing-context", top_provider: {} },
      { ...validOpenRouter, id: "vendor/router", pricing: { prompt: "-1", completion: "-1" } },
      { ...validOpenRouter, id: "vendor/missing-rate", pricing: { prompt: "0.01" } },
      { ...validOpenRouter, id: "vendor/bad-rate", pricing: { prompt: " ", completion: "0" } },
      { ...validOpenRouter, id: "vendor/nontext", architecture: { ...validOpenRouter.architecture, input_modalities: ["image"] } },
    ],
    total_count: 7, links: { next: null },
  });
  const result = await discoverProviderModels({ provider: "openrouter", apiKey: "test-secret" }, mock.fetcher);
  assert.equal(mock.calls[0]!.url.origin, "https://openrouter.ai");
  assert.equal(mock.calls[0]!.url.pathname, "/api/v1/models/user");
  assert.equal(new Headers(mock.calls[0]!.init?.headers).get("authorization"), "Bearer test-secret");
  assert.deepEqual(result.find((m) => m.id === validOpenRouter.id)?.openRouter, {
    contextWindow: 100_000, maxTokens: 32_000, input: ["text", "image"],
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  });
  assert.equal(result.filter((m) => m.openRouter).length, 1);
});

test("OpenRouter builds next page itself and rejects off-origin metadata links", async () => {
  const mock = mockCatalog(
    { data: [{ id: "a" }], total_count: 2, links: { next: "/api/v1/models/user?offset=1&limit=500" } },
    { data: [{ id: "b" }], total_count: 2, links: { next: null } }
  );
  assert.deepEqual(await discoverProviderModels({ provider: "openrouter", apiKey: "test-secret" }, mock.fetcher), [{ id: "a" }, { id: "b" }]);
  assert.equal(mock.calls[1]!.url.origin, "https://openrouter.ai");
  assert.equal(mock.calls[1]!.url.searchParams.get("offset"), "1");
  const hostile = mockCatalog({ data: [{ id: "a" }], total_count: 2, links: { next: "https://evil.invalid/api/v1/models/user?offset=1" } });
  await assert.rejects(discoverProviderModels({ provider: "openrouter", apiKey: "test-secret" }, hostile.fetcher), /pagination/);
  assert.equal(hostile.calls.length, 1);
});

test("configured custom endpoint is inventoried without inventing dispatch metadata", async () => {
  const mock = mockCatalog({ data: [{ id: "manual-model", reasoning: true }, { id: "new-model" }] });
  assert.deepEqual(await discoverProviderModels({ provider: "custom", baseUrl: "http://local.invalid/v1/", apiKey: null }, mock.fetcher), [
    { id: "manual-model" }, { id: "new-model" },
  ]);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0]!.url.href, "http://local.invalid/v1/models");
  assert.equal(new Headers(mock.calls[0]!.init?.headers).get("authorization"), null);
});

test("partial, malformed and empty catalogs do not return a publishable result", async () => {
  for (const body of [
    { data: [] },
    { data: [{ id: "a" }, { id: "" }] },
    { data: "not-an-array" },
  ]) {
    const mock = mockCatalog(body);
    await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, mock.fetcher), ModelDiscoveryError);
  }
  const mock = mockCatalog({ data: [{ id: "a" }], total_count: 2, links: { next: null } });
  await assert.rejects(discoverProviderModels({ provider: "openrouter", apiKey: "test-secret" }, mock.fetcher), /partial/);
  const pagination = mockCatalog({ data: [{ id: "a" }], has_more: true, last_id: "a" }, { data: [{ id: "a" }], has_more: true, last_id: "a" });
  await assert.rejects(discoverProviderModels({ provider: "anthropic", apiKey: "test-secret" }, pagination.fetcher), /pagination/);
  const custom = mockCatalog({ data: [{ id: "a" }], links: { next: "https://evil.invalid/" } });
  await assert.rejects(discoverProviderModels({ provider: "custom", baseUrl: "https://local.invalid/v1", apiKey: "test-secret" }, custom.fetcher), /partial/);
});

test("late page failure throws instead of returning the first page", async () => {
  const mock = mockCatalog({ data: [{ id: "first" }], has_more: true, last_id: "first" }, new Response("secret error payload", { status: 503 }));
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, mock.fetcher), (error: unknown) =>
    error instanceof ModelDiscoveryError && error.message === "The model catalog returned HTTP 503.");
  assert.equal(mock.calls.length, 2);
});

test("redirects, network errors and reflected credentials remain secret-free", async () => {
  const redirect = mockCatalog(new Response(null, { status: 302, headers: { location: "https://evil.invalid/test-secret" } }));
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, redirect.fetcher), /redirected/);
  assert.equal(redirect.calls.length, 1);
  const throwing: CatalogFetch = async () => { throw new Error("failed on https://private.invalid/?key=test-secret"); };
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, throwing), (error: unknown) =>
    error instanceof ModelDiscoveryError && !error.message.includes("test-secret") && !error.message.includes("private.invalid"));
  const reflected = mockCatalog({ data: [{ id: "echo-test-secret" }] });
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, reflected.fetcher), (error: unknown) =>
    error instanceof ModelDiscoveryError && !error.message.includes("test-secret"));
});

test("streamed and declared oversized bodies are bounded", async () => {
  const hugeDeclaration = mockCatalog(new Response("{}", { headers: { "content-length": String(10 * 1024 * 1024) } }));
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, hugeDeclaration.fetcher), /too large/);
  const hugeBody = mockCatalog(new Response("x".repeat(9 * 1024 * 1024)));
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "test-secret" }, hugeBody.fetcher), /too large/);
});

test("missing credentials and invalid custom URLs do not send any request", async () => {
  const mock = mockCatalog();
  await assert.rejects(discoverProviderModels({ provider: "openai", apiKey: "" }, mock.fetcher), /credential/);
  await assert.rejects(discoverProviderModels({ provider: "custom", baseUrl: "https://user:test-secret@local.invalid/v1", apiKey: null }, mock.fetcher), /invalid/);
  assert.equal(mock.calls.length, 0);
});
