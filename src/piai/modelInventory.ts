import { readPricingCache } from "../db/modelsDevCache";
import { lookupModelsDevPricing } from "./modelsDevPricing";
import { pricingRefreshing } from "./publicPricing";
import { getCustomProvider } from "../db/customProviders";
import { listModelInventories, noteInventoryAttempt, saveModelInventory, type InventoryEntry, type InventoryScope } from "../db/modelInventory";
import { SqliteCredentialStore } from "../db/piCredentials";
import { customFingerprint, credentialFingerprint, isTokenSharingCredential, keyFingerprint } from "./inventoryPolicy";
import { getPiModels, listPiModels, listPiProviders, type PiProviderStatus } from "./models";
import { discoverProviderModels, ModelDiscoveryError, type CatalogFetch } from "./modelDiscovery";

const credentials = new SqliteCredentialStore();
const running = new Map<string, Promise<void>>();
const officialProvider = (id: string): id is "openai" | "anthropic" | "openrouter" =>
  id === "openai" || id === "anthropic" || id === "openrouter";

async function markerFor(providerId: string): Promise<string | null> {
  const custom = getCustomProvider(providerId);
  return custom ? customFingerprint(custom) : credentialFingerprint(providerId, await credentials.read(providerId));
}

async function bundledEntries(providerId: string): Promise<InventoryEntry[]> {
  return (await listPiModels()).filter(({ model }) => model.provider === providerId)
    .map(({ model }) => ({ id: model.id, name: model.name }));
}

async function refreshOne(provider: PiProviderStatus, fetcher: CatalogFetch): Promise<void> {
  const id = provider.id;
  try {
    if (!provider.authType) {
      noteInventoryAttempt(id, "unconfigured", "Connect this provider before refreshing its inventory.");
      return;
    }
    const before = await markerFor(id);
    const custom = getCustomProvider(id);
    let entries: InventoryEntry[];
    let scope: InventoryScope;
    let message: string;
    if (custom) {
      entries = await discoverProviderModels({ provider: "custom", baseUrl: custom.baseUrl, apiKey: custom.apiKey }, fetcher);
      scope = "custom";
      message = "Endpoint inventory refreshed. Manually configured models and reasoning levels remain unchanged.";
    } else if (id === "openai" && provider.authType === "oauth" && before) {
      const auth = await getPiModels().getAuth(id);
      const current = await credentials.read(id);
      const key = auth?.auth.apiKey;
      if (!key || current?.type !== "oauth" || current.access !== key ||
          !isTokenSharingCredential(current) || credentialFingerprint(id, current) !== before) {
        noteInventoryAttempt(id, "failed", "ChatGPT token sharing credentials changed or are unavailable. Reconnect and refresh.");
        return;
      }
      entries = await discoverProviderModels({ provider: "openai-subscription", apiKey: key }, fetcher);
      scope = "openai-subscription";
      message = "ChatGPT account-specific model list refreshed. Listed IDs do not guarantee inference or quota access.";
    } else if (officialProvider(id) && before) {
      // Only a supported API-key credential is sent to a fixed official endpoint.
      // OpenRouter OAuth is documented to exchange its authorization code for an API key.
      const auth = await getPiModels().getAuth(id);
      const key = auth?.auth.apiKey;
      if (!key || keyFingerprint(id, key) !== before) {
        noteInventoryAttempt(id, "failed", "Provider credentials changed or are not compatible with the model-list API. Refresh again.");
        return;
      }
      entries = await discoverProviderModels({ provider: id, apiKey: key }, fetcher);
      scope = "official";
      message = "Official provider model list refreshed. Listed IDs do not guarantee inference, quota or billing access.";
    } else {
      // No documented catalog listing for the gateway's ChatGPT/Claude subscription auth flow.
      // Do not probe by completing prompts or sending subscription tokens to API-key endpoints.
      entries = await bundledEntries(id);
      if (!entries.length) {
        noteInventoryAttempt(id, "failed", "No compatible models found in the installed SDK catalog.");
        return;
      }
      scope = "sdk-bundled";
      message = id === "openai" && provider.authType === "oauth" ? "Installed SDK catalog only; account entitlement is not verified. Reconnect with Sign in with ChatGPT to enable the documented token-sharing model list." : "Installed SDK catalog only. This token or subscription mode has no verified live model-list endpoint; account entitlement is not verified.";
    }
    // A replacement/deletion or credential switch during the network request
    // must not publish the old account's availability to the new configuration.
    if (!getPiModels().getProvider(id) || await markerFor(id) !== before ||
        (await getPiModels().checkAuth(id).catch(() => undefined))?.type !== provider.authType) {
      noteInventoryAttempt(id, "failed", "Provider configuration changed during refresh. Refresh again.");
      return;
    }
    saveModelInventory(id, scope, before, entries, message);
  } catch (error) {
    // Never log upstream bodies, request URLs, headers, tokens or exception
    // strings produced by fetch/Auth SDKs; their contents are untrusted.
    const message = error instanceof ModelDiscoveryError ? error.message : "Model inventory could not be refreshed.";
    noteInventoryAttempt(id, "failed", message);
  }
}

/** Manual admin maintenance job. The HTTP form returns immediately, so a
 * slow provider cannot run into the web/proxy idle timeout. Queue is bounded by
 * the configured provider count, deduplicated and limited to three concurrent
 * read-only catalog requests. */
const pending = new Map<string, CatalogFetch>();
let draining: Promise<void> | null = null;

async function drainRefreshQueue(): Promise<void> {
  while (pending.size) {
    const batch = [...pending.entries()].slice(0, 3);
    const jobs = batch.map(([id, fetcher]) => {
      pending.delete(id);
      const job = (async () => {
        try {
          const provider = (await listPiProviders()).find((p) => p.id === id);
          if (provider) await refreshOne(provider, fetcher);
        } catch {
          try { noteInventoryAttempt(id, "failed", "Model inventory could not be refreshed."); } catch { /* local storage unavailable */ }
        }
      })().finally(() => running.delete(id));
      running.set(id, job);
      return job;
    });
    await Promise.allSettled(jobs);
  }
}

function ensureDraining(): void {
  if (draining || !pending.size) return;
  draining = drainRefreshQueue().finally(() => {
    draining = null;
    ensureDraining();
  });
}

export function startModelInventoryRefresh(providerId?: string, fetcher: CatalogFetch = fetch): boolean {
  const ids = getPiModels().getProviders().map((p) => p.id);
  if (providerId && !ids.includes(providerId)) return false;
  for (const id of providerId ? [providerId] : ids) {
    if (!running.has(id) && !pending.has(id)) pending.set(id, fetcher);
  }
  ensureDraining();
  return true;
}

/** Useful for graceful test/maintenance callers; the browser instead renders
 * progress and polls the page while refreshes are in flight. */
export async function waitForModelInventoryIdle(): Promise<void> {
  while (draining) await draining;
}

export interface InventoryProviderView {
  id: string;
  name: string;
  configured: boolean;
  status: "not yet refreshed" | "refreshing" | "ready" | "failed" | "stale" | "unconfigured";
  scope: InventoryScope | null;
  message: string;
  lastAttempt: string | null;
  lastSuccess: string | null;
  listed: number;
  offered: number;
  catalogOnly: number;
}
export interface InventoryModelView {
  id: string;
  name: string;
  listed: boolean;
  offered: boolean;
  status: string;
  price?: ReturnType<typeof lookupModelsDevPricing>;
}
export interface InventoryDetail {
  provider: string;
  models: InventoryModelView[];
  total: number;
  filtered: number;
  page: number;
  pages: number;
  query: string;
}

export async function modelInventoryView(detailProvider?: string, query = "", requestedPage = 1): Promise<{ providers: InventoryProviderView[]; detail: InventoryDetail | null; refreshing: boolean; pricing: { status: string; fetchedAt: string | null; attemptedAt: string | null } }> {
  const pricing = readPricingCache();
  const statuses = await listPiProviders();
  const snapshots = listModelInventories();
  const availableByProvider = new Map<string, Set<string>>();
  for (const { model } of await listPiModels()) {
    const ids = availableByProvider.get(model.provider) ?? new Set<string>();
    ids.add(model.id);
    availableByProvider.set(model.provider, ids);
  }
  let detail: InventoryDetail | null = null;
  const providers: InventoryProviderView[] = [];
  for (const status of statuses) {
    const snapshot = snapshots.get(status.id);
    const marker = await markerFor(status.id);
    const configured = Boolean(status.authType);
    const stale = Boolean(snapshot?.lastSuccess && (snapshot.fingerprint !== marker ||
      (snapshot.scope === "sdk-bundled" && marker !== null)));
    const offered = availableByProvider.get(status.id) ?? new Set<string>();
    const localModels = getPiModels().getModels(status.id);
    const local = new Map(localModels.map((model) => [model.id, model.name]));
    const listed = new Map((snapshot?.entries ?? []).map((entry) => [entry.id, entry.name]));
    const refreshing = pending.has(status.id) || running.has(status.id);
    providers.push({
      id: status.id, name: status.name, configured, scope: snapshot?.scope ?? null,
      status: refreshing ? "refreshing" : !configured ? "unconfigured" : stale ? "stale" : snapshot?.status ?? "not yet refreshed",
      message: refreshing ? "Refreshing; the last successful inventory remains in place." : stale ? "Stored inventory is for a previous credential or endpoint. Refresh this provider." :
        snapshot?.message ?? (configured ? "Refresh to fetch the current inventory." : "Connect this provider first."),
      lastAttempt: snapshot?.lastAttempt ?? null, lastSuccess: snapshot?.lastSuccess ?? null,
      listed: listed.size, offered: offered.size,
      catalogOnly: [...listed.keys()].filter((id) => !offered.has(id)).length,
    });
    if (detailProvider !== status.id) continue;
    const advisory = new Map((officialProvider(status.id) ? pricing.snapshot?.models?.[status.id] ?? [] : []).map((m) => [m.id, m.name]));
    const rows: InventoryModelView[] = [...new Set([...listed.keys(), ...local.keys(), ...advisory.keys()])].sort().map((id) => {
      const wasListed = listed.has(id);
      const isOffered = offered.has(id);
      const label = stale ? (isOffered ? "Currently offered; previous inventory only" : "Previous inventory; not verified")
        : isOffered ? ((snapshot?.scope === "official" || snapshot?.scope === "openai-subscription") && wasListed ? (snapshot.status === "failed" ? "Last good provider listing; gateway offers" : "Provider-listed; gateway offers") : "Gateway offers; live entitlement not verified")
        : wasListed ? ((snapshot?.scope === "official" || snapshot?.scope === "openai-subscription") ? "Catalog only; SDK support or access needed" : "Listed; not configured for gateway")
        : advisory.has(id) ? "Public catalog only; account access and SDK support not verified" : "Not listed / not currently offered";
      return { id, name: listed.get(id) ?? local.get(id) ?? advisory.get(id) ?? id, listed: wasListed, offered: isOffered, status: label,
        price: officialProvider(status.id) && pricing.snapshot ? lookupModelsDevPricing(pricing.snapshot, status.id, id, status.authType === "oauth" && status.id !== "openrouter" ? "subscription" : "api") : undefined };
    });
    const normalized = query.trim().slice(0, 100).toLowerCase();
    const filtered = rows.filter((row) => !normalized || `${row.id} ${row.name} ${row.status}`.toLowerCase().includes(normalized));
    const pages = Math.max(1, Math.ceil(filtered.length / 100));
    const page = Math.max(1, Math.min(Number.isSafeInteger(requestedPage) ? requestedPage : 1, pages));
    detail = { provider: status.id, models: filtered.slice((page - 1) * 100, page * 100), total: rows.length, filtered: filtered.length, page, pages, query: query.slice(0, 100) };
  }
  return { providers, detail, pricing: { status: pricing.status, fetchedAt: pricing.snapshot?.fetchedAt ?? null, attemptedAt: pricing.attemptedAt }, refreshing: pricingRefreshing() || providers.some((p) => p.status === "refreshing") || pending.size > 0 || running.size > 0 };
}
