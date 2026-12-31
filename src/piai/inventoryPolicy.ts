import { createHmac } from "node:crypto";
import type { Api, Credential, Model, Provider } from "@earendil-works/pi-ai";
import { CONFIG } from "../config";
import type { CustomProviderRecord } from "../db/customProviders";
import { readModelInventory, type InventoryEntry, type InventorySnapshot } from "../db/modelInventory";

/** A credential-scoped, keyed marker. The database never stores the actual key
 * with the catalog, and the marker is never sent to the browser. */
function digest(providerId: string, value: string): string {
  return createHmac("sha256", CONFIG.adminSessionSecret).update(providerId).update("\0").update(value).digest("hex");
}
export function keyFingerprint(providerId: string, key: string): string {
  return digest(providerId, key);
}
export function customFingerprint(provider: CustomProviderRecord): string {
  return digest(provider.id, JSON.stringify([provider.baseUrl, provider.apiKey]));
}

/** Only credentials issued using the documented SIWC token sharing flow.
 * A legacy Codex token must not be sent to this API. */
export function isTokenSharingCredential(credential?: Credential): boolean {
  if (credential?.type !== "oauth") return false;
  const c = credential as Credential & { clientId?: unknown; scopes?: unknown };
  return typeof c.clientId === "string" && c.clientId.length > 0 &&
    Array.isArray(c.scopes) && c.scopes.includes("resource.invoke") &&
    c.scopes.includes("chatgpt.tokens.use.direct");
}

/** Reflect the pinned SDK's effective key precedence without refreshing a
 * subscription OAuth token. No undocumented subscription catalog requests. */
export function credentialFingerprint(providerId: string, credential?: Credential): string | null {
  if (credential?.type === "oauth") {
    if (providerId === "openai" && isTokenSharingCredential(credential)) {
      // The issued dynamic client ID persists across access/refresh rotation.
      return digest(providerId, JSON.stringify(["siwc", (credential as Credential & { clientId: string }).clientId]));
    }
    // OpenRouter's documented PKCE flow yields an ordinary API key.
    return providerId === "openrouter" && credential.access ? keyFingerprint(providerId, credential.access) : null;
  }
  if (credential?.type === "api_key" && credential.key) return keyFingerprint(providerId, credential.key);
  let key: string | undefined;
  switch (providerId) {
    case "openai": key = process.env.OPENAI_API_KEY; break;
    case "anthropic":
      // These token modes are not the documented x-api-key catalog API.
      if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_OAUTH_TOKEN) return null;
      key = process.env.ANTHROPIC_API_KEY; break;
    case "openrouter": key = process.env.OPENROUTER_API_KEY; break;
  }
  return key ? keyFingerprint(providerId, key) : null;
}

function extraOpenRouterModel(entry: InventoryEntry): Model<"openai-completions"> | null {
  const info = entry.openRouter;
  if (!info || typeof entry.id !== "string" || !entry.id || entry.id.length > 300 || entry.id.includes('#') ||
      !Number.isSafeInteger(info.contextWindow) || info.contextWindow <= 0 ||
      !Number.isSafeInteger(info.maxTokens) || info.maxTokens <= 0 || info.maxTokens > info.contextWindow ||
      !Array.isArray(info.input) || !info.input.includes("text") ||
      info.input.some((value) => value !== "text" && value !== "image") ||
      !info.cost || ![info.cost.input, info.cost.output, info.cost.cacheRead, info.cost.cacheWrite].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  // Only the already-supported OpenRouter chat-completions transport is used.
  // Never infer reasoning variants, role support or other SDK compatibility
  // flags from a model name. The provider may still reject an inference call.
  return {
    id: entry.id,
    name: entry.name || entry.id,
    provider: "openrouter",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    input: info.input,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    cost: info.cost,
    reasoning: false,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
}

function usableSnapshot(providerId: string, snapshot: InventorySnapshot | null, credential?: Credential): boolean {
  const marker = credentialFingerprint(providerId, credential);
  return Boolean(marker && (snapshot?.scope === "official" || snapshot?.scope === "openai-subscription") && snapshot.lastSuccess && snapshot.fingerprint === marker && snapshot.entries.length);
}

export function hasVerifiedOpenAISubscriptionInventory(credential?: Credential): boolean {
  const snapshot = readModelInventory("openai");
  return isTokenSharingCredential(credential) && snapshot?.scope === "openai-subscription" &&
    usableSnapshot("openai", snapshot, credential);
}

/** Keep SDK metadata and historical pricing intact. A verified official
 * snapshot narrows runtime availability for the same credential; it never
 * deletes alias targets, API-key grants, or bundled definitions. */
export function withModelInventory(base: Provider): Provider {
  const getSnapshot = () => readModelInventory(base.id);
  const added = (snapshot: InventorySnapshot | null): Model<Api>[] => {
    if (base.id !== "openrouter" || snapshot?.scope !== "official") return [];
    const baseline = new Set(base.getModels().map((model) => model.id));
    return snapshot.entries.flatMap((entry) => {
      if (baseline.has(entry.id)) return [];
      const model = extraOpenRouterModel(entry);
      return model ? [model] : [];
    });
  };
  return {
    ...base,
    getModels: () => [...base.getModels(), ...added(getSnapshot())],
    getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...added(getSnapshot())],
    filterModels(_models, credential) {
      const snapshot = getSnapshot();
      const bundled = base.getModels();
      const current = usableSnapshot(base.id, snapshot, credential) ? [...bundled, ...added(snapshot)] : [...bundled];
      const filtered = base.filterModels?.(current, credential) ?? current;
      if (!usableSnapshot(base.id, snapshot, credential)) return filtered;
      const listed = new Set(snapshot!.entries.map((entry) => entry.id));
      return filtered.filter((model) => listed.has(model.id));
    },
  };
}
