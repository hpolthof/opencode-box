/**
 * Public, community-maintained list prices, not an account's actual charges.
 * Schema: https://github.com/anomalyco/models.dev#api-reference
 * v1 cost values are USD per million tokens, including zero when published.
 * No authentication, provider credentials, model aliases or route probing.
 */
export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODELS_DEV_MAX_BYTES = 32 * 1024 * 1024;
const PROVIDERS = ["openai", "anthropic", "openrouter"] as const;
export type ModelsDevProvider = typeof PROVIDERS[number];
export interface ModelsDevRate {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}
export interface ModelsDevSnapshot {
  source: "models.dev";
  fetchedAt: string;
  providers: Record<ModelsDevProvider, Record<string, ModelsDevRate>>;
  /** Public advisory IDs only; not account entitlement or routing compatibility. */
  models: Record<ModelsDevProvider, Array<{ id: string; name?: string }>>;
}
export type PricingFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export interface ModelsDevPrice {
  source: "models.dev";
  fetchedAt: string;
  provider: ModelsDevProvider;
  modelId: string;
  rate: ModelsDevRate;
  applicability: "list-price" | "reference-only";
}
export class ModelsDevPricingError extends Error {
  constructor(message: string) { super(message); this.name = "ModelsDevPricingError"; }
}
function object(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function price(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}
function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function rateFrom(v: unknown): ModelsDevRate | undefined {
  if (!object(v) || !price(v.input) || !price(v.output)) return undefined;
  const rate: ModelsDevRate = { input: v.input, output: v.output };
  if (price(v.cache_read)) rate.cacheRead = v.cache_read;
  if (price(v.cache_write)) rate.cacheWrite = v.cache_write;
  return rate;
}
function modelIdValid(id: string): boolean {
  return id.length > 0 && id.length <= 512 && id !== "__proto__" &&
    id !== "constructor" && id !== "prototype" && !/[\x00-\x20\x7f]/.test(id);
}
function parseCatalog(value: unknown): Pick<ModelsDevSnapshot, "providers" | "models"> {
  if (!object(value)) throw new ModelsDevPricingError("Invalid models.dev catalog");
  const result = {} as ModelsDevSnapshot["providers"];
  const models = {} as ModelsDevSnapshot["models"];
  let count = 0;
  for (const provider of PROVIDERS) {
    const row = value[provider];
    if (!object(row) || (row.id !== undefined && row.id !== provider) || !object(row.models)) {
      throw new ModelsDevPricingError("Incomplete models.dev catalog");
    }
    const rates: Record<string, ModelsDevRate> = Object.create(null);
    const advisory: Array<{id: string; name?: string}> = [];
    const entries = Object.entries(row.models);
    count += entries.length;
    if (count > 30000) throw new ModelsDevPricingError("Models.dev catalog exceeds model limit");
    if (entries.length === 0) throw new ModelsDevPricingError("Incomplete models.dev catalog");
    for (const [id, model] of entries) {
      if (!modelIdValid(id) || !object(model) || (model.id !== undefined && model.id !== id)) continue;
      const name = typeof model.name === "string" && model.name.length <= 512 && !/[\x00-\x1f\x7f]/.test(model.name) ? model.name : undefined;
      advisory.push(name ? { id, name } : { id });
      const rate = rateFrom(model.cost);
      if (rate) rates[id] = rate;
    }
    // A provider with no valid numeric token prices is not a successful refresh.
    if (Object.keys(rates).length === 0) throw new ModelsDevPricingError("Incomplete models.dev pricing");
    result[provider] = rates;
    models[provider] = advisory.sort((a,b) => a.id.localeCompare(b.id));
  }
  return { providers: result, models };
}
async function boundedJSON(response: Response): Promise<unknown> {
  if (!response.ok || response.redirected) throw new ModelsDevPricingError("Models.dev request failed");
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > MODELS_DEV_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new ModelsDevPricingError("Models.dev catalog exceeds size limit");
  }
  if (!response.body) throw new ModelsDevPricingError("Empty models.dev catalog");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MODELS_DEV_MAX_BYTES) throw new ModelsDevPricingError("Models.dev catalog exceeds size limit");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
  return JSON.parse(chunks.join(""));
}
/** Refresh atomically; callers should keep their previous snapshot on failure. */
export async function fetchModelsDevPricing(
  fetcher: PricingFetch = fetch,
  now: () => Date = () => new Date(),
): Promise<ModelsDevSnapshot> {
  try {
    const response = await fetcher(MODELS_DEV_URL, {
      method: "GET", headers: { Accept: "application/json" },
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(25000),
    });
    const catalog = parseCatalog(await boundedJSON(response));
    return { source: "models.dev", fetchedAt: now().toISOString(), ...catalog };
  } catch (error) {
    if (error instanceof ModelsDevPricingError) throw error;
    // Do not surface arbitrary response bodies, upstream errors or URLs.
    throw new ModelsDevPricingError("Unable to refresh models.dev pricing");
  }
}
/** Exact provider + model ID match. Subscription prices are reference-only. */
export function lookupModelsDevPricing(
  snapshot: ModelsDevSnapshot | null | undefined,
  provider: string,
  modelId: string,
  billing: "api" | "subscription" = "api",
): ModelsDevPrice | undefined {
  if (!snapshot || snapshot.source !== "models.dev" ||
      !PROVIDERS.includes(provider as ModelsDevProvider) || !modelIdValid(modelId)) return undefined;
  const p = provider as ModelsDevProvider;
  const rows = snapshot.providers?.[p];
  if (!object(rows) || !hasOwn(rows, modelId)) return undefined;
  const raw = rows[modelId];
  if (!object(raw) || !price(raw.input) || !price(raw.output)) return undefined;
  const rate: ModelsDevRate = { input: raw.input, output: raw.output };
  if (price(raw.cacheRead)) rate.cacheRead = raw.cacheRead;
  if (price(raw.cacheWrite)) rate.cacheWrite = raw.cacheWrite;
  if (typeof snapshot.fetchedAt !== "string" || !Number.isFinite(Date.parse(snapshot.fetchedAt))) return undefined;
  return { source: "models.dev", fetchedAt: snapshot.fetchedAt, provider: p, modelId, rate,
    applicability: billing === "api" ? "list-price" : "reference-only" };
}
