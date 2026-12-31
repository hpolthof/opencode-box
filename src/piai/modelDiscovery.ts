/**
 * Read-only model catalogs. This deliberately does not run an inference probe,
 * follow a redirect with a credential, or trust a server's raw error message.
 */
export interface DiscoveredModel {
  id: string;
  name?: string;
  /** Sufficient metadata for a text chat-completions model on OpenRouter. */
  openRouter?: {
    contextWindow: number;
    maxTokens: number;
    input: ("text" | "image")[];
    /** USD per million tokens, the unit used by pi-ai. */
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
}

export type DiscoverySource =
  | { provider: "openai" | "openai-subscription" | "anthropic" | "openrouter"; apiKey: string }
  | { provider: "custom"; baseUrl: string; apiKey: string | null };

export type CatalogFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export class ModelDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelDiscoveryError";
  }
}

const OPENAI_MODELS = "https://api.openai.com/v1/models";
const ANTHROPIC_MODELS = "https://api.anthropic.com/v1/models";
const OPENROUTER_MODELS = "https://openrouter.ai/api/v1/models/user";
const MAX_PAGES = 20;
const MAX_MODELS = 10_000;
const PAGE_SIZE = 500;
const MAX_BYTES = 8 * 1024 * 1024; // total decoded response bytes across all pages
const TIMEOUT_MS = 25_000; // one shared deadline for the complete catalog

type Obj = Record<string, unknown>;
function obj(value: unknown): Obj | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : null;
}
function fail(message: string): never {
  throw new ModelDiscoveryError(message);
}
function catalogString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}
function safeName(value: unknown): string | undefined {
  return catalogString(value, 512) ? value : undefined;
}
function includesSecret(value: string | undefined, secret: string | null): boolean {
  // A malformed or hostile endpoint must not reflect credentials into the UI.
  return Boolean(secret && value?.includes(secret));
}
function price(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  if (typeof value === "string" && !/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return undefined;
  const n = Number(value) * 1_000_000;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function openRouterMetadata(entry: Obj): DiscoveredModel["openRouter"] {
  const arch = obj(entry.architecture);
  const top = obj(entry.top_provider);
  const prices = obj(entry.pricing);
  if (!arch || !top || !prices || !Array.isArray(entry.endpoints) ||
      !entry.endpoints.includes("/api/v1/chat/completions") ||
      !Array.isArray(arch.input_modalities) || !arch.input_modalities.includes("text") ||
      !Array.isArray(arch.output_modalities) || !arch.output_modalities.includes("text") ||
      !positiveInt(entry.context_length) || !positiveInt(top.context_length) ||
      !positiveInt(top.max_completion_tokens)) return undefined;
  const contextWindow = Math.min(entry.context_length, top.context_length);
  const maxTokens = top.max_completion_tokens;
  if (maxTokens > contextWindow) return undefined;
  const inputPrice = price(prices.prompt);
  const outputPrice = price(prices.completion);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  // A missing separate cache rate is not free: use the ordinary input rate,
  // the conservative undiscounted estimate documented by OpenRouter.
  const cacheRead = prices.input_cache_read == null ? inputPrice : price(prices.input_cache_read);
  const cacheWrite = prices.input_cache_write == null ? inputPrice : price(prices.input_cache_write);
  if (cacheRead === undefined || cacheWrite === undefined) return undefined;
  const input: ("text" | "image")[] = ["text"];
  if (arch.input_modalities.includes("image")) input.push("image");
  return { contextWindow, maxTokens, input, cost: { input: inputPrice, output: outputPrice, cacheRead, cacheWrite } };
}

function normalizeRow(row: unknown, source: DiscoverySource): DiscoveredModel {
  const entry = obj(typeof row === "string" && source.provider === "custom" ? { id: row } : row);
  if (!entry || !catalogString(entry.id, 512)) fail("The model list contains an invalid entry.");
  const name = safeName(source.provider === "anthropic" ? entry.display_name : entry.name);
  if (includesSecret(entry.id, source.apiKey) || includesSecret(name, source.apiKey)) {
    fail("The model list contains unsafe metadata.");
  }
  const metadata = source.provider === "openrouter" ? openRouterMetadata(entry) : undefined;
  return { id: entry.id, ...(name ? { name } : {}), ...(metadata ? { openRouter: metadata } : {}) };
}

function customModelsUrl(baseUrl: string): URL {
  // Only an already configured custom endpoint is passed here. Keep the
  // destination fixed even when its response supplies arbitrary next links.
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail("The configured model endpoint is invalid.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail("The configured model endpoint is invalid.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/models";
  return url;
}

/** All pages must succeed before the caller can atomically replace a snapshot. */
export async function discoverProviderModels(source: DiscoverySource, fetcher: CatalogFetch = fetch): Promise<DiscoveredModel[]> {
  if (source.provider !== "custom" && !source.apiKey?.trim()) fail("A provider credential is required.");
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let bytes = 0;
  let received = 0;
  const byId = new Map<string, DiscoveredModel>();

  const headers: Record<string, string> = { accept: "application/json" };
  if (source.provider === "anthropic") {
    headers["x-api-key"] = source.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (source.apiKey) {
    headers.authorization = `Bearer ${source.apiKey}`;
  }

  async function get(url: URL): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(url, { method: "GET", headers, redirect: "error", signal });
      if (signal.aborted) fail("The model catalog request timed out.");
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        fail("The model catalog endpoint redirected.");
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        fail(`The model catalog returned HTTP ${response.status}.`);
      }
      const length = response.headers.get("content-length");
      if (length !== null && Number(length) > MAX_BYTES - bytes) {
        void response.body?.cancel().catch(() => {});
        fail("The model catalog is too large.");
      }
      if (!response.body) fail("The model catalog returned an empty response.");
      const reader = response.body.getReader();
      let text = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        for (;;) {
          const chunk = await reader.read();
          if (signal.aborted) fail("The model catalog request timed out.");
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BYTES) fail("The model catalog is too large.");
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } catch (error) {
        void reader.cancel().catch(() => {});
        if (error instanceof ModelDiscoveryError) throw error;
        fail("The model catalog response could not be read.");
      } finally {
        reader.releaseLock();
      }
      try {
        return JSON.parse(text);
      } catch {
        fail("The model catalog returned invalid JSON.");
      }
    } catch (error) {
      if (error instanceof ModelDiscoveryError) throw error;
      // Do not retain, log or return the raw transport exception; it may
      // contain the destination URL or provider credentials.
      fail(signal.aborted ? "The model catalog request timed out." : "Could not reach the model catalog.");
    }
  }

  function add(data: unknown, paginated = false): number {
    if (!Array.isArray(data)) fail("The model catalog response has no model list.");
    received += data.length;
    if (received > MAX_MODELS) fail("The model catalog contains too many models.");
    const before = byId.size;
    for (const row of data) {
      const entry = normalizeRow(row, source);
      // First occurrence wins deterministically; a later page consisting
      // solely of duplicates is not evidence that pagination made progress.
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
    if (paginated && data.length > 0 && before === byId.size) fail("The model catalog pagination did not advance.");
    return data.length;
  }

  if (source.provider === "custom") {
    const body = await get(customModelsUrl(source.baseUrl));
    const data = Array.isArray(body) ? body : obj(body)?.data;
    // A generic endpoint has no standardized pagination contract. Never
    // follow a provider-supplied link or treat a partial list as complete.
    const envelope = obj(body);
    if (envelope?.has_more === true || obj(envelope?.links)?.next) fail("The custom endpoint returned a partial model list.");
    add(data);
  } else if (source.provider === "openai-subscription") {
    // Official Sign in with ChatGPT token-sharing catalog, not the API-key
    // envelope. Only models designated for display are selectable.
    const body = obj(await get(new URL(OPENAI_MODELS)));
    if (!Array.isArray(body?.models) || body.models.length > MAX_MODELS) fail("The ChatGPT catalog returned an invalid model list.");
    for (const raw of body.models) {
      const row = obj(raw);
      if (!row || typeof row.visibility !== "string") fail("The ChatGPT catalog contains an invalid entry.");
      if (row.visibility !== "list") continue;
      const item = normalizeRow({ id: row.slug, name: row.display_name }, source);
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    if (!byId.size) fail("The ChatGPT catalog listed no models.");
    return [...byId.values()]; // preserve the account catalog order
  } else if (source.provider === "openai" || source.provider === "anthropic") {
    const anthropic = source.provider === "anthropic";
    let after: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(anthropic ? ANTHROPIC_MODELS : OPENAI_MODELS);
      url.searchParams.set("limit", anthropic ? "100" : String(PAGE_SIZE));
      if (after) url.searchParams.set(anthropic ? "after_id" : "after", after);
      const body = obj(await get(url));
      if (!body) fail("The model catalog returned an invalid response.");
      const count = add(body.data, page > 0);
      // Older OpenAI model-list responses omit the pagination fields.
      if (body.has_more === false || (!anthropic && body.has_more === undefined)) break;
      if (body.has_more !== true || count === 0 || !catalogString(body.last_id, 512) ||
          includesSecret(body.last_id, source.apiKey) || seen.has(body.last_id)) {
        fail("The model catalog returned invalid pagination.");
      }
      if (page === MAX_PAGES - 1) fail("The model catalog has too many pages.");
      seen.add(body.last_id);
      after = body.last_id;
    }
  } else {
    let offset = 0;
    let total: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(OPENROUTER_MODELS);
      url.searchParams.set("limit", String(PAGE_SIZE));
      url.searchParams.set("offset", String(offset));
      const body = obj(await get(url));
      if (!body) fail("The model catalog returned an invalid response.");
      const count = add(body.data, page > 0);
      offset += count;
      if (body.total_count !== undefined) {
        if (typeof body.total_count !== "number" || !Number.isSafeInteger(body.total_count) ||
            body.total_count < offset || body.total_count > MAX_MODELS ||
            (total !== undefined && total !== body.total_count)) {
          fail("The model catalog returned invalid pagination.");
        }
        total = body.total_count;
      }
      const next = obj(body.links)?.next;
      if (next == null) {
        if (total !== undefined && total !== offset) fail("The model catalog returned a partial model list.");
        break;
      }
      if (typeof next !== "string" || count === 0 || (total !== undefined && offset >= total)) {
        fail("The model catalog returned invalid pagination.");
      }
      // Never send our key to a URL chosen by the response body. Verify that
      // the advertised continuation is exactly the expected official path and
      // offset; construct the next request ourselves using the fixed origin.
      let advertised: URL;
      try { advertised = new URL(next, OPENROUTER_MODELS); }
      catch { fail("The model catalog returned invalid pagination."); }
      if (advertised.origin !== url.origin || advertised.pathname !== url.pathname ||
          advertised.username || advertised.password || advertised.hash ||
          advertised.searchParams.get("offset") !== String(offset)) {
        fail("The model catalog returned invalid pagination.");
      }
      if (page === MAX_PAGES - 1) fail("The model catalog has too many pages.");
    }
  }

  // Empty 200s commonly indicate a transient upstream issue or the wrong
  // endpoint. Fail closed instead of wiping the last known good inventory.
  if (byId.size === 0) fail("The model catalog listed no models.");
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
