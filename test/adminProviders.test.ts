import { afterEach, describe, expect, test } from "bun:test";
import { createAdminProviderTools } from "../src/mcp/adminProviders";
import { addCustomProvider, removeCustomProvider, findPiModel } from "../src/piai/models";
import { getCustomProvider } from "../src/db/customProviders";
import { waitForModelInventoryIdle } from "../src/piai/modelInventory";
import type { CatalogFetch } from "../src/piai/modelDiscovery";

const id = "admin-provider-fixture";
const ctx = { tokenId: 1 };
const toolsFor = (fetcher?: CatalogFetch) => createAdminProviderTools(fetcher);
async function run(tools: ReturnType<typeof toolsFor>, name: string, args: Record<string, unknown> = {}) {
  const descriptor = tools.find((tool) => tool.name === name);
  if (!descriptor) throw new Error("Missing tool: " + name);
  return descriptor.run(args as never, ctx);
}
afterEach(async () => { await waitForModelInventoryIdle(); removeCustomProvider(id); });

describe("admin MCP provider/model tools", () => {
  test("creates, updates and removes a custom provider using shared backend", async () => {
    const tools = toolsFor();
    await run(tools, "create_custom_provider", {
      providerId: id, name: "Fixture", baseUrl: "https://example.test/v1",
      models: [{ id: "m", levels: ["low"] }],
    });
    expect(getCustomProvider(id)).toMatchObject({ apiKey: null, models: [{ id: "m", levels: ["low"] }] });
    expect(await findPiModel(id + "/m")).not.toBeNull();
    const available = await run(tools, "list_models", { providerId: id, page: 1, pageSize: 50 });
    expect(available).toMatchObject({ total: 1 });
    await run(tools, "update_custom_provider", { providerId: id, models: [{ id: "other", levels: [] }] });
    expect(await findPiModel(id + "/m")).toBeNull();
    expect(await findPiModel(id + "/other")).not.toBeNull();
    await run(tools, "delete_custom_provider", { providerId: id, confirm: true });
    expect(getCustomProvider(id)).toBeNull();
    expect(await findPiModel(id + "/other")).toBeNull();
  });
  test("never exposes saved API key or raw endpoint path; cannot transfer existing key", async () => {
    const secret = "synthetic-secret-provider-key";
    addCustomProvider({ id, name: "Fixture", baseUrl: "https://example.test/private-sensitive-path", apiKey: secret, models: [{id:"m",levels:[]}] });
    const tools = toolsFor();
    const listed = JSON.stringify(await run(tools, "list_providers"));
    expect(listed).toContain(id);
    expect(listed).toContain("https://example.test");
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain("private-sensitive-path");
    await run(tools, "update_custom_provider", { providerId: id, name: "Changed name" });
    expect(getCustomProvider(id)?.apiKey).toBe(secret);
    await expect(run(tools, "update_custom_provider", { providerId: id, baseUrl: "https://another.test/v1" })).rejects.toThrow("A keyed provider endpoint");
    expect(getCustomProvider(id)?.baseUrl).toBe("https://example.test/private-sensitive-path");
  });
  test("custom check uses fixed persisted endpoint and reports last good discovery safely", async () => {
    const secret = "synthetic-secret-provider-key";
    const seen: string[] = [];
    let fail = false;
    addCustomProvider({ id, name: "Fixture", baseUrl: "https://example.test/v1", apiKey: secret, models: [{id:"m",levels:[]}] });
    const tools = toolsFor(async (url, init) => {
      seen.push(String(url));
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
      expect(init?.redirect).toBe("error");
      return fail ? new Response("private secret " + secret, {status:503}) : Response.json({data:[{id:"m"},{id:"remote-only"}]});
    });
    await run(tools, "check_custom_provider_connection", { providerId: id });
    await waitForModelInventoryIdle();
    expect(seen).toEqual(["https://example.test/v1/models"]);
    const state = JSON.stringify(await run(tools, "get_model_inventory", { providerId: id, page: 1 }));
    expect(state).toContain("remote-only");
    expect(state).toContain('"status":"ready"');
    expect(state).not.toContain(secret);
    expect(await findPiModel(id + "/remote-only")).toBeNull();
    fail = true;
    await run(tools, "refresh_model_inventory", {providerId:id});
    await waitForModelInventoryIdle();
    const failed = JSON.stringify(await run(tools, "get_model_inventory", { providerId: id, page: 1 }));
    expect(failed).toContain("remote-only");
    expect(failed).toContain('"status":"failed"');
    expect(failed).not.toContain(secret);
    await expect(run(tools, "check_custom_provider_connection", {providerId:"unknown-provider"})).rejects.toThrow("Custom provider not found");
    expect(seen).toHaveLength(2);
  });
});
