import { z } from "zod";
import { listCatalogModels, type ModelSummary } from "../catalog";
import { validateAliasTargets } from "../admin/aliasValidation";
import { createAlias, deleteAlias, findAliasByName, listAliases, updateAlias } from "../db/modelAliases";
import { createKey, findKeyById, listKeys, revokeKey, rotateKey, updateAllowedModels } from "../db/apiKeys";
import type { ApiKeyRecord, ModelAliasRecord } from "../types";
import { adminTool, AdminToolError } from "./adminTool";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const create = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const idempotentWrite = { ...write, idempotentHint: true } as const;
const safeId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const page = {
  page: z.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
};
const confirmed = z.literal(true).describe("Explicitly confirm this administrative change.");
const aliasName = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "Alias names must be distinct model labels, not provider/model or variant IDs.");
const existingAliasName = z.string().trim().min(1).max(256);
const targetRows = z.array(z.object({
  model: z.string().min(1).max(512).describe("Exact provider/model ID from the model catalog."),
  variant: z.string().min(1).max(128).describe("Exact reasoning variant supported by that model."),
}).strict()).min(1).max(64);
const aliasMode = z.enum(["priority", "random"]);
const keyName = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/u, "Control characters are not allowed.");
const allowedModels = z.union([
  z.null(),
  z.array(z.string().min(1).max(512)).min(1).max(1000).refine(ids => new Set(ids).size === ids.length, "Duplicate model IDs are not allowed."),
]).describe("Exact permitted model IDs or alias names. null explicitly means unrestricted; an empty array is never interpreted as unrestricted.");

function getAlias(id: number): ModelAliasRecord {
  const alias = listAliases().find(row => row.id === id);
  if (!alias) throw new AdminToolError("Alias not found.");
  return alias;
}

function getKey(id: number): ApiKeyRecord {
  const key = findKeyById(id);
  if (!key) throw new AdminToolError("API key not found.");
  return key;
}

/** Never return the database key hash, even if the record gains more internal fields later. */
export function publicApiKey(key: ApiKeyRecord) {
  return {
    id: key.id, name: key.name, keyPrefix: key.keyPrefix, allowedModels: key.allowedModels,
    createdAt: key.createdAt, revokedAt: key.revokedAt, lastUsedAt: key.lastUsedAt,
  };
}

function paginate<T>(rows: T[], page: number, pageSize: number) {
  return { rows: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize, hasMore: page * pageSize < rows.length };
}

async function safeCatalog(catalog: () => Promise<ModelSummary[]>) {
  try {
    return await catalog();
  } catch {
    // Existing exact grants/targets can be retained during a provider outage.
    // Unknown new models are rejected rather than widening access.
    return [];
  }
}

function checkedTargets(rows: z.infer<typeof targetRows>, models: ModelSummary[], existing?: ModelAliasRecord) {
  const outcome = validateAliasTargets(rows, models, existing);
  if ("error" in outcome) throw new AdminToolError("Target model or reasoning variant is unavailable; only exact retained existing targets are exempt.");
  return outcome.targets;
}

function checkedAllowedModels(ids: string[] | null, models: ModelSummary[], existing?: ApiKeyRecord) {
  if (ids === null) return null;
  const permitted = new Set([
    ...models.map(model => model.id),
    ...listAliases().map(alias => alias.alias),
    ...(existing?.allowedModels ?? []),
  ]);
  if (ids.some(id => !permitted.has(id))) {
    throw new AdminToolError("Unknown or unavailable model/alias in allowedModels. Only exact current catalog IDs, aliases, or existing retained grants are accepted.");
  }
  return ids;
}

/** Uses the same catalog and transactional persistence as the existing web
 * administration. Catalog injection is only for local, deterministic tests. */
export function createAdminAccessTools(catalog: () => Promise<ModelSummary[]> = listCatalogModels) {
  return [
    adminTool("list_aliases", "aliases:read",
      "List model aliases and ordered reasoning targets, including their priority/random strategy and client effort override setting.",
      page, async ({ page, pageSize }) => {
        const { rows, ...paging } = paginate(listAliases(), page, pageSize);
        return { aliases: rows, ...paging };
      }, readOnly),
    adminTool("get_alias", "aliases:read",
      "Get a model alias and its configured targets by numeric ID.",
      { aliasId: safeId }, async ({ aliasId }) => ({ alias: getAlias(aliasId) }), readOnly),
    adminTool("create_alias", "aliases:write",
      "Create a new model alias with an ordered list of valid model/reasoning targets. Priority tries targets in order; random shuffles before failover. Alias settings affect all API keys granted that alias.",
      { name: aliasName, mode: aliasMode, targets: targetRows, clientEffortOverrides: z.boolean().default(false), confirm: confirmed },
      async ({ name, mode, targets, clientEffortOverrides }) => {
        const valid = checkedTargets(targets, await safeCatalog(catalog));
        if (findAliasByName(name)) throw new AdminToolError("Alias name already exists.");
        const alias = createAlias(name, mode, valid, { clientEffortOverrides });
        return { alias };
      }, create),
    adminTool("update_alias", "aliases:write",
      "Update selected alias settings by numeric ID. Omitted fields are preserved. Each new target must be valid; exact existing targets may be retained when their provider is offline. Changing targets affects every key allowed to use this alias.",
      { aliasId: safeId, name: existingAliasName.optional(), mode: aliasMode.optional(), targets: targetRows.optional(),
        clientEffortOverrides: z.boolean().optional(), confirm: confirmed },
      async ({ aliasId, name, mode, targets, clientEffortOverrides }) => {
        if (name === undefined && mode === undefined && targets === undefined && clientEffortOverrides === undefined) {
          throw new AdminToolError("Specify at least one setting to update.");
        }
        const models = targets ? await safeCatalog(catalog) : [];
        const existing = getAlias(aliasId);
        const nextName = name ?? existing.alias;
        if (nextName !== existing.alias) {
          if (!aliasName.safeParse(nextName).success) throw new AdminToolError("New alias names cannot contain provider/model or variant separators.");
          if (findAliasByName(nextName)) throw new AdminToolError("Alias name already exists.");
        }
        const nextTargets = targets ? checkedTargets(targets, models, existing) : existing.targets;
        if (!updateAlias(aliasId, nextName, mode ?? existing.mode, nextTargets,
          { clientEffortOverrides: clientEffortOverrides ?? existing.clientEffortOverrides })) {
          throw new AdminToolError("Alias not found.");
        }
        return { alias: getAlias(aliasId) };
      }, idempotentWrite),
    adminTool("delete_alias", "aliases:write",
      "Delete an existing alias by ID. API keys referencing the deleted alias will no longer be able to resolve it. Existing request logs are retained.",
      { aliasId: safeId, confirm: confirmed }, async ({ aliasId }) => {
        getAlias(aliasId);
        deleteAlias(aliasId);
        return { aliasId, deleted: true };
      }, idempotentWrite),
    adminTool("list_api_keys", "keys:read",
      "List client API keys with safe metadata, allowed models, creation, revocation and last-used dates. Never returns raw secrets or hashes.",
      { ...page, includeRevoked: z.boolean().default(true) }, async ({ page, pageSize, includeRevoked }) => {
        const keys = listKeys().filter(key => includeRevoked || !key.revokedAt).map(publicApiKey);
        const { rows, ...paging } = paginate(keys, page, pageSize);
        return { apiKeys: rows, ...paging };
      }, readOnly),
    adminTool("get_api_key", "keys:read",
      "Get safe metadata for one client API key by ID, never its raw secret or hash.",
      { keyId: safeId }, async ({ keyId }) => ({ apiKey: publicApiKey(getKey(keyId)) }), readOnly),
    adminTool("create_api_key", "keys:issue",
      "Issue a client API key with an explicit model allowlist (null means unrestricted). The new raw key is returned once; store it securely and never log or echo it.",
      { name: keyName, allowedModels, confirm: confirmed },
      async ({ name, allowedModels }) => {
        const valid = checkedAllowedModels(allowedModels, allowedModels === null ? [] : await safeCatalog(catalog));
        const { record, rawKey } = createKey(name, valid);
        return { apiKey: publicApiKey(record), rawKey };
      }, create),
    adminTool("set_api_key_allowed_models", "keys:write",
      "Replace a live client key's entire model allowlist. Specify exact model IDs or aliases; null deliberately grants unrestricted access. Empty arrays are rejected. Revoked keys cannot be edited.",
      { keyId: safeId, allowedModels, confirm: confirmed },
      async ({ keyId, allowedModels }) => {
        const models = allowedModels === null ? [] : await safeCatalog(catalog);
        const existing = getKey(keyId);
        if (existing.revokedAt) throw new AdminToolError("API key is revoked.");
        const validated = checkedAllowedModels(allowedModels, models, existing);
        updateAllowedModels(keyId, validated);
        return { apiKey: publicApiKey(getKey(keyId)) };
      }, idempotentWrite),
    adminTool("revoke_api_key", "keys:write",
      "Revoke a client API key by ID. Revocation immediately blocks new requests; historical logs remain. Repeating the operation preserves its existing revocation timestamp.",
      { keyId: safeId, confirm: confirmed }, async ({ keyId }) => {
        const existing = getKey(keyId);
        if (!existing.revokedAt) revokeKey(keyId);
        return { apiKey: publicApiKey(getKey(keyId)) };
      }, idempotentWrite),
    adminTool("rotate_api_key", "keys:issue",
      "Atomically issue a replacement with exactly the active key's existing name and model allowlist, and revoke the old key. Returns the new raw key once only. Existing clients must switch to the replacement.",
      { keyId: safeId, confirm: confirmed }, async ({ keyId }) => {
        const replacement = rotateKey(keyId);
        if (!replacement) throw new AdminToolError("Active API key not found.");
        return { previousId: replacement.previousId, apiKey: publicApiKey(replacement.record), rawKey: replacement.rawKey };
      }, write),
  ];
}

export const adminAccessTools = createAdminAccessTools();
