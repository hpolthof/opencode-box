import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import type { Credential } from "@earendil-works/pi-ai";
import { ADMIN_SESSION_COOKIE, requireAdmin, signSession } from "../src/auth/adminSession";
import { createMaintenanceRouter } from "../src/routes/admin/maintenance";
import { db } from "../src/db/client";
import { SqliteCredentialStore } from "../src/db/piCredentials";
import { clearModelInventory, readModelInventory } from "../src/db/modelInventory";
import { addCustomProvider, findPiModel, getPiModels, listPiModels, removeCustomProvider, setPiModelsForTesting } from "../src/piai/models";
import { listCatalogModels } from "../src/catalog";
import type { CatalogFetch } from "../src/piai/modelDiscovery";
import { waitForPricingIdle } from "../src/piai/publicPricing";
import { readPricingCache } from "../src/db/modelsDevCache";
import { waitForModelInventoryIdle } from "../src/piai/modelInventory";

const store = new SqliteCredentialStore();
const builtins = ["openai", "anthropic", "openrouter"];
let previousCredentials: Map<string, Credential | undefined>;
let previousInventories: Record<string, any>[];
const cookie = () => `${ADMIN_SESSION_COOKIE}=${signSession()}`;
const key = (provider: string, value: string) => store.modify(provider, async () => ({ type: "api_key", key: value }));
const appFor = (fetcher: CatalogFetch) => new Hono().use("/admin/*", requireAdmin).route("/admin", createMaintenanceRouter(fetcher));
async function refresh(app: Hono, provider: string, authenticated = true) {
  const result = await app.fetch(new Request("http://localhost/admin/maintenance/refresh-models", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(authenticated ? { cookie: cookie() } : {}) },
    body: new URLSearchParams({ provider }).toString(),
  }));
  if (result.status === 303) await waitForModelInventoryIdle();
  return result;
}
const page = (app: Hono, provider = "") => app.fetch(new Request("http://localhost/admin/maintenance" + (provider ? "?inventory=" + provider : ""), { headers: { cookie: cookie() } }));
const idsFor = async (provider: string) => (await listPiModels()).filter(({ model }) => model.provider === provider).map(({ model }) => model.id);
const response = (data: unknown[]) => Response.json({ data });

beforeEach(async () => {
  previousCredentials = new Map(await Promise.all(builtins.map(async (id) => [id, await store.read(id)] as const)));
  previousInventories = db.query<Record<string, any>, []>("SELECT * FROM provider_model_inventory WHERE provider_id IN ('openai','anthropic','openrouter')").all();
  for (const id of builtins) clearModelInventory(id);
  setPiModelsForTesting(null);
});
afterEach(async () => {
  removeCustomProvider("inventory-custom-test");
  for (const id of builtins) {
    clearModelInventory(id);
    const previous = previousCredentials.get(id);
    if (previous) await store.modify(id, async () => previous);
    else await store.delete(id);
  }
  for (const row of previousInventories) db.query("INSERT INTO provider_model_inventory (provider_id, scope, fingerprint, entries, last_success, last_attempt, status, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.provider_id, row.scope, row.fingerprint, row.entries, row.last_success, row.last_attempt, row.status, row.message);
  setPiModelsForTesting(null);
});

describe("admin model inventory maintenance", () => {
  test("requires an admin, lists actual OpenAI API-key availability and preserves last-good state", async () => {
    await key("openai", "synthetic-openai-key");
    const baseline = getPiModels().getModels("openai").map((m) => m.id);
    expect(baseline.length).toBeGreaterThan(1);
    const known = baseline[0]!;
    let failed = false;
    let calls = 0;
    const fetcher: CatalogFetch = async (url, init) => {
      calls++;
      expect(String(url).startsWith("https://api.openai.com/v1/models")).toBe(true);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-openai-key");
      return failed ? new Response("synthetic-openai-key secret error", { status: 503 }) : response([{ id: known }, { id: "unknown-catalog-only" }]);
    };
    const app = appFor(fetcher);
    expect((await refresh(app, "openai", false)).status).toBe(302);
    expect(calls).toBe(0);
    expect((await refresh(app, "not-a-provider")).status).toBe(400);
    expect(calls).toBe(0);
    expect((await page(app)).status).toBe(200);
    expect((await refresh(app, "openai")).status).toBe(303);
    expect(await idsFor("openai")).toEqual([known]);
    expect(await findPiModel("openai/unknown-catalog-only")).toBeNull();
    const saved = readModelInventory("openai")!;
    expect(saved.scope).toBe("official");
    expect(saved.entries.map((m) => m.id)).toEqual([known, "unknown-catalog-only"]);
    expect(JSON.stringify(saved)).not.toContain("synthetic-openai-key");
    const html = await (await page(app, "openai")).text();
    expect(html).toContain("unknown-catalog-only");
    expect(html).toContain("Catalog only");
    expect(html).not.toContain("synthetic-openai-key");
    failed = true;
    expect((await refresh(app, "openai")).status).toBe(303);
    const stale = readModelInventory("openai")!;
    expect(stale.lastSuccess).toBe(saved.lastSuccess);
    expect(stale.entries).toEqual(saved.entries);
    expect(stale.status).toBe("failed");
    expect(stale.message).not.toContain("synthetic-openai-key");
    expect(await idsFor("openai")).toEqual([known]);
    // Changing credentials must not apply another account's filtered catalog.
    await key("openai", "synthetic-new-key");
    expect((await idsFor("openai")).length).toBe(baseline.length);
    expect(await (await page(app, "openai")).text()).toContain("previous credential or endpoint");
  });

  test("uses eligible ChatGPT OAuth account models, not the legacy static allowlist", async () => {
    const oldIds = new Set<string>(Object.values(OPENAI_CODEX_MODELS).map((m) => m.id));
    const known = getPiModels().getModels("openai").find((m) => !oldIds.has(m.id))!.id;
    const setOAuth = (clientId: string, access: string) => store.modify("openai", async () => ({
      type: "oauth", access, refresh: "synthetic-refresh", expires: Date.now() + 3600000,
      clientId, scopes: ["resource.invoke", "chatgpt.tokens.use.direct"]
    }));
    await setOAuth("client-fixture", "synthetic-siwc-access");
    let fail = false;
    const app = appFor(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-siwc-access");
      return fail ? new Response("", { status: 401 }) : Response.json({ models: [
        { slug: known, display_name: "Account model", visibility: "list" },
        { slug: "unknown-siwc", display_name: "New model", visibility: "list" },
        { slug: "hidden", visibility: "hidden" }
      ] });
    });
    expect((await refresh(app, "openai")).status).toBe(303);
    expect(await idsFor("openai")).toEqual([known]);
    const snapshot = readModelInventory("openai")!;
    expect(snapshot.scope).toBe("openai-subscription");
    expect(snapshot.entries.map((m) => m.id)).toEqual([known, "unknown-siwc"]);
    fail = true;
    expect((await refresh(app, "openai")).status).toBe(303);
    expect(readModelInventory("openai")!.lastSuccess).toBe(snapshot.lastSuccess);
    expect(await idsFor("openai")).toEqual([known]);
    await setOAuth("client-fixture", "synthetic-rotated-access");
    expect(await idsFor("openai")).toEqual([known]);
    await setOAuth("different-client", "synthetic-other-account");
    expect(await idsFor("openai")).not.toContain(known);
  });

  test("refreshes public pricing from the separate maintenance action, retains last good and labels subscriptions", async () => {
    await store.modify("anthropic", async () => ({ type: "oauth", access: "synthetic-claude", refresh: "synthetic-refresh", expires: Date.now() + 3600000 }));
    let failed = false;
    const prior = db.query<{value: string}, []>("SELECT value FROM settings WHERE key='public_model_pricing'").get();
    const app = appFor(async (url, init) => {
      expect(String(url)).toBe("https://models.dev/api.json");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      if (failed) return new Response("", { status: 503 });
      return Response.json({
        openai: { id: "openai", models: { "public-only": {id: "public-only", cost: {input: 2, output: 4}} }},
        anthropic: { id: "anthropic", models: { "public-claude": {id: "public-claude", cost: {input: 3, output: 15, cache_read: 0.3}} }},
        openrouter: { id: "openrouter", models: { "other/model": {id: "other/model", cost: {input: 1, output: 2}} }}
      });
    });
    try {
      const trigger = () => app.fetch(new Request("http://localhost/admin/maintenance/refresh-pricing", { method:"POST", headers:{cookie:cookie()} }));
      expect((await trigger()).status).toBe(303);
      await waitForPricingIdle();
      const saved = readPricingCache();
      expect(saved.status).toBe("ready");
      const html = await (await page(app,"anthropic")).text();
      expect(html).toContain("public-claude");
      expect(html).toContain("API reference (subscription)");
      expect(html).toContain("Public catalog only");
      expect(await findPiModel("anthropic/public-claude")).toBeNull();
      failed = true;
      expect((await trigger()).status).toBe(303);
      await waitForPricingIdle();
      expect(readPricingCache()).toMatchObject({ status: "failed", snapshot: saved.snapshot });
    } finally {
      if (prior) db.query("INSERT OR REPLACE INTO settings (key,value) VALUES ('public_model_pricing',?)").run(prior.value);
      else db.query("DELETE FROM settings WHERE key='public_model_pricing'").run();
    }
  });

  test("activates only sufficiently described OpenRouter chat additions, preserves alias and key rows", async () => {
    await key("openrouter", "synthetic-router-key");
    const known = getPiModels().getModels("openrouter")[0]!.id;
    const newId = "synthetic-vendor/new-model";
    const meta = {
      id: newId, name: "Synthetic dynamic model",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      endpoints: ["/api/v1/chat/completions"], context_length: 64000,
      top_provider: { context_length: 64000, max_completion_tokens: 8000 },
      pricing: { prompt: "0.000001", completion: "0.000002" },
    };
    const aliasRow = db.query<{ id: number }, []>("INSERT INTO model_aliases (alias, mode) VALUES ('inventory-fixture-alias', 'priority') RETURNING id").get()!;
    const allow = JSON.stringify([`openrouter/${known}`]);
    const apiRow = db.query<{ id: number }, [string]>("INSERT INTO api_keys (name,key_prefix,key_hash,allowed_models) VALUES ('inventory fixture','dummy','inventory-fixture-hash',?) RETURNING id").get(allow)!;
    db.query("INSERT INTO model_alias_targets (alias_id, provider_id, model_id, variant, position) VALUES (?, 'openrouter', ?, 'none', 0)").run(aliasRow.id, known);
    try {
      const app = appFor(async (url, init) => {
        expect(String(url).startsWith("https://openrouter.ai/api/v1/models/user")).toBe(true);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-router-key");
        return response([{ id: known }, meta, { id: "synthetic-vendor/incomplete" }]);
      });
      expect((await refresh(app, "openrouter")).status).toBe(303);
      const model = await findPiModel(`openrouter/${newId}`);
      expect(model?.model.api).toBe("openai-completions");
      expect(model?.model.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(model?.model.contextWindow).toBe(64000);
      expect(model?.model.cost.input).toBe(1);
      expect(model?.variants).toEqual([]);
      expect(await findPiModel("openrouter/synthetic-vendor/incomplete")).toBeNull();
      expect((await listCatalogModels()).some((m) => m.id === `openrouter/${newId}`)).toBe(true);
      expect(db.query<{ allowed_models: string }, [number]>("SELECT allowed_models FROM api_keys WHERE id=?").get(apiRow.id)?.allowed_models).toBe(allow);
      expect(db.query<{ model_id: string }, [number]>("SELECT model_id FROM model_alias_targets WHERE alias_id=?").get(aliasRow.id)?.model_id).toBe(known);
      await key("openrouter", "synthetic-router-replaced");
      expect(await findPiModel(`openrouter/${newId}`)).toBeNull();
    } finally {
      db.query("DELETE FROM model_aliases WHERE id=?").run(aliasRow.id);
      db.query("DELETE FROM api_keys WHERE id=?").run(apiRow.id);
    }
  });

  test("refresh all returns immediately, displays progress and deduplicates concurrent provider refreshes", async () => {
    await key("openai", "queue-openai");
    await key("anthropic", "queue-anthropic");
    await key("openrouter", "queue-router");
    const known = Object.fromEntries(builtins.map((id) => [id, getPiModels().getModels(id)[0]!.id]));
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const requested: string[] = [];
    const app = appFor(async (url, init) => {
      const host = new URL(String(url)).host;
      const provider = host === "api.openai.com" ? "openai" : host === "api.anthropic.com" ? "anthropic" : "openrouter";
      requested.push(provider);
      if (provider === "openai") await delayed;
      if (provider === "anthropic") {
        expect(new Headers(init?.headers).get("x-api-key")).toBe("queue-anthropic");
        return Response.json({ data: [{ id: known[provider], display_name: "Synthetic" }], has_more: false });
      }
      return response([{ id: known[provider] }]);
    });
    const trigger = (provider: string) => app.fetch(new Request("http://localhost/admin/maintenance/refresh-models", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() },
      body: new URLSearchParams({ provider }).toString(),
    }));
    try {
      expect((await trigger("*")).status).toBe(303);
      expect((await trigger("openai")).status).toBe(303);
      expect(await (await page(app)).text()).toContain("inventory-refreshing");
    } finally { release(); await waitForModelInventoryIdle(); }
    expect(requested.sort()).toEqual([...builtins].sort());
    for (const id of builtins) {
      expect(readModelInventory(id)?.status).toBe("ready");
      expect(await idsFor(id)).toEqual([known[id]!]);
    }
  });

  test("subscription is bundled only; custom inventory does not alter manually configured models", async () => {
    await store.modify("openai", async () => ({ type: "oauth", access: "synthetic-subscription", refresh: "synthetic-refresh", expires: Date.now() + 60_000 }));
    addCustomProvider({ id: "inventory-custom-test", name: "Inventory test", baseUrl: "https://example.invalid/v1", apiKey: "synthetic-custom", models: [{ id: "manual-model", levels: ["low"] }] });
    let calls = 0;
    const app = appFor(async (url, init) => {
      calls++;
      expect(String(url)).toBe("https://example.invalid/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-custom");
      return response([{ id: "manual-model" }, { id: "newly-discovered" }]);
    });
    expect((await refresh(app, "openai")).status).toBe(303);
    expect(calls).toBe(0);
    expect(readModelInventory("openai")?.scope).toBe("sdk-bundled");
    expect(await (await page(app, "openai")).text()).toContain("entitlement is not verified");
    expect((await refresh(app, "inventory-custom-test")).status).toBe(303);
    expect(calls).toBe(1);
    expect(await findPiModel("inventory-custom-test/newly-discovered")).toBeNull();
    expect((await findPiModel("inventory-custom-test/manual-model"))?.variants).toContain("low");
    expect(await (await page(app, "inventory-custom-test")).text()).toContain("newly-discovered");
  });
});
