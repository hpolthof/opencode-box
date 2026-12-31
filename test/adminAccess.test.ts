import { afterAll, describe, expect, test } from "bun:test";
import { createAdminAccessTools } from "../src/mcp/adminAccess";
import { createAlias, findAliasByName } from "../src/db/modelAliases";
import { countRevokedKeysOlderThan, createKey, findByHash, findKeyById, hashKey } from "../src/db/apiKeys";
import { db } from "../src/db/client";
import type { ModelSummary } from "../src/catalog";

const prefix = "mcp-access-" + crypto.randomUUID();
const model1 = "test-provider/model-a";
const model2 = "test-provider/model-b";
const catalog: ModelSummary[] = [
  { id: model1, providerID: "test-provider", modelID: "model-a", variants: ["low", "high"] },
  { id: model2, providerID: "test-provider", modelID: "model-b", variants: ["medium"] },
];
let available = catalog;
const tools = createAdminAccessTools(async () => available);
const aliasIds: number[] = [];
const keyIds: number[] = [];

async function call(name: string, args: Record<string, unknown> = {}) {
  const descriptor = tools.find(tool => tool.name === name);
  if (!descriptor) throw new Error("Missing test tool");
  return await descriptor.run(args, { tokenId: 1 }) as any;
}

afterAll(() => {
  for (const id of aliasIds) db.query("DELETE FROM model_aliases WHERE id = ?").run(id);
  for (const id of keyIds) db.query("DELETE FROM api_keys WHERE id = ?").run(id);
});

describe("management MCP aliases and API keys", () => {
  test("alias CRUD uses exact catalog targets and preserves omitted settings and legacy names", async () => {
    const name = prefix + "-alias";
    const targets = [{ model: model1, variant: "high" }, { model: model2, variant: "medium" }];
    await expect(call("create_alias", { name: model1, mode: "priority", targets, confirm: true })).rejects.toThrow();
    await expect(call("create_alias", { name, mode: "priority", targets: [{ model: model1, variant: "unknown" }], confirm: true })).rejects.toThrow();
    await expect(call("create_alias", { name, mode: "priority", targets: [{ model: "fake/nonexistent", variant: "low" }], confirm: true })).rejects.toThrow();
    const created = (await call("create_alias", { name, mode: "priority", targets, confirm: true })).alias;
    aliasIds.push(created.id);
    expect(created).toMatchObject({ alias: name, mode: "priority", clientEffortOverrides: false });
    expect(created.targets).toEqual([
      { providerID: "test-provider", modelID: "model-a", variant: "high" },
      { providerID: "test-provider", modelID: "model-b", variant: "medium" },
    ]);
    await expect(call("create_alias", { name, mode: "random", targets, confirm: true })).rejects.toThrow();
    const edited = (await call("update_alias", { aliasId: created.id, mode: "random", clientEffortOverrides: true, confirm: true })).alias;
    expect(edited).toMatchObject({ alias: name, mode: "random", clientEffortOverrides: true });
    expect(edited.targets).toEqual(created.targets);
    try {
      available = [];
      expect((await call("update_alias", { aliasId: created.id, targets, confirm: true })).alias.targets).toEqual(created.targets);
      await expect(call("update_alias", { aliasId: created.id, targets: [{ model: "new/unavailable", variant: "low" }], confirm: true })).rejects.toThrow();
    } finally { available = catalog; }
    expect((await call("get_alias", { aliasId: created.id })).alias.mode).toBe("random");

    const legacy = createAlias(prefix + "/legacy", "priority", [{ providerID: "test-provider", modelID: "model-a", variant: "low" }]);
    aliasIds.push(legacy.id);
    expect((await call("update_alias", { aliasId: legacy.id, mode: "random", confirm: true })).alias.alias).toBe(legacy.alias);
    await expect(call("delete_alias", { aliasId: created.id, confirm: false })).rejects.toThrow();
    expect((await call("delete_alias", { aliasId: created.id, confirm: true })).deleted).toBe(true);
    expect(findAliasByName(name)).toBeNull();
    await expect(call("get_alias", { aliasId: created.id })).rejects.toThrow();
  });

  test("API key listing and editing never reveal a hash and deny unknown grants or accidental unrestricted access", async () => {
    const alias = createAlias(prefix + "-key-alias", "priority", [{ providerID: "test-provider", modelID: "model-a", variant: "low" }]);
    aliasIds.push(alias.id);
    const name = prefix + "-key";
    for (const allowedModels of [[], [model1, model1], ["unknown/never"]]) {
      await expect(call("create_api_key", { name, allowedModels, confirm: true })).rejects.toThrow();
    }
    await expect(call("create_api_key", { name, confirm: true })).rejects.toThrow();
    const issued = await call("create_api_key", { name, allowedModels: [model1, alias.alias], confirm: true });
    const id = issued.apiKey.id;
    keyIds.push(id);
    expect(issued.rawKey).toMatch(/^sk-ob-/);
    expect(issued.apiKey.allowedModels).toEqual([model1, alias.alias]);
    const persisted = findByHash(hashKey(issued.rawKey))!;
    expect(persisted.id).toBe(id);
    expect(issued.apiKey).not.toHaveProperty("keyHash");
    const detail = await call("get_api_key", { keyId: id });
    expect(JSON.stringify(detail)).not.toContain(issued.rawKey);
    expect(JSON.stringify(detail)).not.toContain(persisted.keyHash);
    expect(detail.apiKey).not.toHaveProperty("keyHash");
    const list = await call("list_api_keys", { page: 1, pageSize: 100 });
    expect(JSON.stringify(list)).not.toContain(issued.rawKey);
    expect(JSON.stringify(list)).not.toContain(persisted.keyHash);
    expect(list.apiKeys.every((key: any) => !("keyHash" in key))).toBe(true);
    await expect(call("set_api_key_allowed_models", { keyId: id, allowedModels: [], confirm: true })).rejects.toThrow();
    await expect(call("set_api_key_allowed_models", { keyId: id, allowedModels: ["fake/model"], confirm: true })).rejects.toThrow();
    expect(findKeyById(id)!.allowedModels).toEqual([model1, alias.alias]);
    try {
      available = [];
      expect((await call("set_api_key_allowed_models", { keyId: id, allowedModels: [model1], confirm: true })).apiKey.allowedModels).toEqual([model1]);
      await expect(call("set_api_key_allowed_models", { keyId: id, allowedModels: [model2], confirm: true })).rejects.toThrow();
    } finally { available = catalog; }
    expect((await call("set_api_key_allowed_models", { keyId: id, allowedModels: null, confirm: true })).apiKey.allowedModels).toBeNull();
    const revoked = (await call("revoke_api_key", { keyId: id, confirm: true })).apiKey;
    expect(revoked.revokedAt).not.toBeNull();
    expect((await call("revoke_api_key", { keyId: id, confirm: true })).apiKey.revokedAt).toBe(revoked.revokedAt);
    await expect(call("set_api_key_allowed_models", { keyId: id, allowedModels: [model1], confirm: true })).rejects.toThrow();
    expect((await call("list_api_keys", { page: 1, pageSize: 100, includeRevoked: false })).apiKeys.some((k: any) => k.id === id)).toBe(false);
  });

  test("revoked-key retention compares the same ISO timestamp format at the day boundary", () => {
    const days = 10;
    const before = countRevokedKeysOlderThan(days);
    const tooOld = createKey(prefix + "-retention-old");
    const tooNew = createKey(prefix + "-retention-new");
    keyIds.push(tooOld.record.id, tooNew.record.id);
    // Both timestamps use the exact same date near the cutoff, differing by minutes.
    const cutoff = Date.now() - days * 86_400_000;
    db.query("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(new Date(cutoff - 120_000).toISOString(), tooOld.record.id);
    db.query("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(new Date(cutoff + 120_000).toISOString(), tooNew.record.id);
    try {
      expect(countRevokedKeysOlderThan(days)).toBe(before + 1);
    } finally {
      db.query("DELETE FROM api_keys WHERE id IN (?, ?)").run(tooOld.record.id, tooNew.record.id);
    }
  });

  test("rotation creates one replacement, preserves exact grants, revokes the old key, and cannot be repeated", async () => {
    const first = createKey(prefix + "-rotation", [model1]);
    keyIds.push(first.record.id);
    await expect(call("rotate_api_key", { keyId: first.record.id, confirm: false })).rejects.toThrow();
    expect(findKeyById(first.record.id)?.revokedAt).toBeNull();
    const rotated = await call("rotate_api_key", { keyId: first.record.id, confirm: true });
    keyIds.push(rotated.apiKey.id);
    expect(rotated.previousId).toBe(first.record.id);
    expect(rotated.rawKey).not.toBe(first.rawKey);
    expect(rotated.apiKey).toMatchObject({ name: first.record.name, allowedModels: [model1], revokedAt: null });
    expect(rotated.apiKey).not.toHaveProperty("keyHash");
    expect(findByHash(hashKey(first.rawKey))?.revokedAt).not.toBeNull();
    expect(findByHash(hashKey(rotated.rawKey))?.id).toBe(rotated.apiKey.id);
    await expect(call("rotate_api_key", { keyId: first.record.id, confirm: true })).rejects.toThrow();

    // Legacy databases can contain [] (no allowed model), which must never turn unrestricted on rotation.
    const legacy = createKey(prefix + "-empty", []);
    keyIds.push(legacy.record.id);
    const legacyRotated = await call("rotate_api_key", { keyId: legacy.record.id, confirm: true });
    keyIds.push(legacyRotated.apiKey.id);
    expect(legacyRotated.apiKey.allowedModels).toEqual([]);
  });
});
