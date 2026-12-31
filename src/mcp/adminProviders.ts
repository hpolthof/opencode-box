import { z } from "zod";
import { adminTool, AdminToolError } from "./adminTool";
import { listCatalogModels } from "../catalog";
import { getCustomProvider } from "../db/customProviders";
import { formatModelLines, parseCustomProviderInput, REASONING_LEVELS } from "../piai/customProviders";
import { addCustomProvider, editCustomProvider, listPiProviders, removeCustomProvider, type PiProviderStatus } from "../piai/models";
import { modelInventoryView, startModelInventoryRefresh } from "../piai/modelInventory";
import { startPricingRefresh } from "../piai/publicPricing";
import type { CatalogFetch } from "../piai/modelDiscovery";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const refresh = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const writes = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const providerId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const baseUrl = z.string().min(1).max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username && !url.password && !url.search && !url.hash &&
      !/[\x00-\x20\x7f]/.test(value);
  } catch { return false; }
}, "Expected HTTP(S) endpoint without embedded credentials, query, fragment or whitespace");
const modelSpec = z.object({
  id: z.string().min(1).max(512).regex(/^[^\s|#\x00-\x1f\x7f]+$/),
  levels: z.array(z.enum(REASONING_LEVELS)).max(REASONING_LEVELS.length).default([]),
}).strict();
const modelSpecs = z.array(modelSpec).min(1).max(500).refine((models) =>
  new Set(models.map((m) => m.id)).size === models.length, "Duplicate model IDs");
const providerName = z.string().min(1).max(120).trim();
const page = z.number().int().min(1).max(1000000).default(1);
const confirmation = z.literal(true).describe("Explicitly confirm this destructive action.");

function endpointOrigin(endpoint: string): string | null {
  try { return new URL(endpoint).origin; } catch { return null; }
}
function providerView(provider: PiProviderStatus) {
  // Do not serialize the credential record, auth source, raw base URL or
  // upstream provider object. Even the URL path can contain a pasted secret.
  return {
    id: provider.id, name: provider.name, configured: provider.authType !== null,
    authType: provider.authType, supportsApiKey: provider.supportsApiKey,
    supportsOAuth: provider.oauthLabel !== null, hasStoredCredential: provider.hasStoredCredential,
    ...(provider.custom ? { custom: {
      endpointOrigin: endpointOrigin(provider.custom.baseUrl), hasKey: provider.custom.hasKey,
      models: provider.custom.models.map((model) => ({ id: model.id, levels: [...model.levels] })),
    } } : {}),
  };
}
function assertCustomProvider(id: string) {
  const record = getCustomProvider(id);
  if (!record) throw new AdminToolError("Custom provider not found.");
  return record;
}
function inventoryToolResult(providerId: string | undefined, fetcher: CatalogFetch) {
  if (!startModelInventoryRefresh(providerId, fetcher)) throw new AdminToolError("Unknown provider.");
  return { accepted: true, providerId: providerId ?? null, status: "queued",
    message: "Refresh accepted. Read get_model_inventory for progress and the result; no completion or inference probe is run." };
}

export function createAdminProviderTools(fetcher: CatalogFetch = fetch) {
  return [
    adminTool("list_providers", "providers:read",
      "List configured and unconfigured providers, authentication mode (never credentials), custom model IDs and inventory status. Endpoint origin only; credentials and full URL are managed in the dashboard.",
      {}, async () => {
        const [providers, inventory] = await Promise.all([listPiProviders(), modelInventoryView()]);
        return { providers: providers.map((p) => ({
          ...providerView(p), inventory: inventory.providers.find((x) => x.id === p.id) ?? null,
        })), refreshing: inventory.refreshing };
      }, readOnly),
    adminTool("list_models", "models:read",
      "List models currently offered by the gateway. Public model rates are advisory USD per million tokens, never actual subscription charges. SDK costs are estimates. Page through results.",
      {providerId: providerId.optional(), page, pageSize: z.number().int().min(1).max(100).default(50)},
      async ({providerId: id, page, pageSize}) => {
        const rows = (await listCatalogModels()).filter((m) => !id || m.providerID === id)
          .sort((a,b) => a.id.localeCompare(b.id));
        return { models: rows.slice((page-1)*pageSize, page*pageSize), total: rows.length, page, pageSize, hasMore: page*pageSize<rows.length };
      }, readOnly),
    adminTool("get_model_inventory", "models:read",
      "Read model discovery status, last good results, current offered models versus advisory catalog, and public pricing freshness. Omit providerId for a summary. For each provider page sizes are 100.",
      {providerId: providerId.optional(), query: z.string().max(100).optional(), page},
      async ({providerId: id, query, page}) => {
        const view = await modelInventoryView(id, query, page);
        if (id && !view.detail) throw new AdminToolError("Unknown provider.");
        return view;
      }, readOnly),
    adminTool("refresh_model_inventory", "models:refresh",
      "Queue a model-list refresh for a single provider, or omit providerId to refresh every configured provider. Makes read-only catalog requests, including previously configured custom endpoints. Does not run inference or change configured models. Poll get_model_inventory for status.",
      {providerId: providerId.optional()}, async ({providerId: id}) => inventoryToolResult(id, fetcher), refresh),
    adminTool("refresh_model_pricing", "models:refresh",
      "Queue a refresh of the public, unauthenticated models.dev list-pricing catalog. No account data is sent. Poll get_model_inventory for pricing status; subscription reference rates are not actual charges.",
      {}, async () => {
        startPricingRefresh(fetcher);
        return { accepted: true, status: "queued", message: "Read get_model_inventory for pricing status." };
      }, refresh),
    adminTool("create_custom_provider", "providers:write",
      "Register a new OpenAI-compatible endpoint and explicit models. This grants access to the configured endpoint, including intentionally configured private network endpoints. Does not connect or test now. Configure any API key separately in the admin dashboard; no credentials accepted here.",
      {providerId, name: providerName, baseUrl, models: modelSpecs},
      async ({providerId: id, name, baseUrl, models}) => {
        try {
          const record = parseCustomProviderInput({id, name, baseUrl, models: formatModelLines(models), apiKey: ""});
          addCustomProvider(record);
        } catch { throw new AdminToolError("Could not create custom provider; check configuration or duplicate ID."); }
        return { providerId: id, created: true, hasKey: false, message: "Configure credentials in the dashboard if needed." };
      }, {...writes, destructiveHint: false}),
    adminTool("update_custom_provider", "providers:write",
      "Replace selected fields of an existing custom provider; omitted fields and the stored key are preserved. A keyed endpoint's URL cannot be changed through MCP: use the dashboard to explicitly manage its key and endpoint. Models replacement can affect existing aliases and API key allow-lists.",
      {providerId, name: providerName.optional(), baseUrl: baseUrl.optional(), models: modelSpecs.optional()},
      async ({providerId: id, name, baseUrl, models}) => {
        const existing = assertCustomProvider(id);
        if (name === undefined && baseUrl === undefined && models === undefined) throw new AdminToolError("Select at least one field to update.");
        // Normalize the URL with the shared parser before comparing, without
        // ever passing a key to another endpoint or accepting key input.
        let record;
        try {
          record = parseCustomProviderInput({id, name: name ?? existing.name,
            baseUrl: baseUrl ?? existing.baseUrl, models: formatModelLines(models ?? existing.models), apiKey: ""}, existing.apiKey);
        } catch { throw new AdminToolError("Invalid custom provider configuration."); }
        if (existing.apiKey !== null && record.baseUrl !== existing.baseUrl) {
          throw new AdminToolError("A keyed provider endpoint can only be changed through the dashboard.");
        }
        try { editCustomProvider(record); }
        catch { throw new AdminToolError("Could not update custom provider."); }
        return { providerId: id, updated: true, hasKey: existing.apiKey !== null };
      }, {...writes, idempotentHint: true}),
    adminTool("delete_custom_provider", "providers:write",
      "Remove an existing custom provider, its stored key and inventory. Does not remove aliases or keys which reference the provider; those references may stop resolving. Confirmation is required.",
      {providerId, confirm: confirmation},
      async ({providerId: id}) => {
        assertCustomProvider(id);
        removeCustomProvider(id);
        return { providerId: id, deleted: true };
      }, writes),
    adminTool("check_custom_provider_connection", "models:refresh",
      "Queue a bounded read-only GET /models against the existing custom provider's saved endpoint and saved credentials, with no arbitrary URL or inference request. May contact a previously configured local/private endpoint. Poll get_model_inventory for the connection result.",
      {providerId},
      async ({providerId: id}) => {
        const existing = assertCustomProvider(id);
        // Legacy imports may contain URL credentials or query values, which
        // must never be sent by this MCP-specific connection entry point.
        if (!baseUrl.safeParse(existing.baseUrl).success) throw new AdminToolError("Fix the endpoint URL in the admin dashboard before checking it.");
        return inventoryToolResult(id, fetcher);
      }, refresh),
  ];
}

export const adminProviderTools = createAdminProviderTools();
