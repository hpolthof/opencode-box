import { readPricingCache } from "./db/modelsDevCache";
import { lookupModelsDevPricing } from "./piai/modelsDevPricing";
import { getPiModels, listPiModels, listPiProviders } from "./piai/models";

export interface ModelSummary {
  id: string; // "providerID/modelID"
  providerID: string;
  modelID: string;
  name?: string;
  /** True when the model supports reasoning at all. */
  reasoning?: boolean;
  /** Reasoning levels accepted as `reasoning_effort` / "#variant" (e.g. "none", "low", "high"), if any. */
  variants?: string[];
  /** $/1M-token rates from the model catalog (may be all zero - see src/pricing.ts). */
  publicRate?: ReturnType<typeof lookupModelsDevPricing>;
  cost?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
}

/**
 * Every model the gateway can serve right now: the models of pi-ai
 * providers that have credentials (see src/piai/models.ts). Admin pages,
 * key allow-lists, aliases and /v1 model resolution all read from this.
 */
export async function listCatalogModels(): Promise<ModelSummary[]> {
  const pricing = readPricingCache().snapshot;
  const authTypes = pricing ? new Map((await listPiProviders()).map((p) => [p.id, p.authType])) : new Map();
  return (await listPiModels()).map(({ id, model, variants }) => ({
    id,
    providerID: model.provider,
    modelID: model.id,
    name: model.name,
    reasoning: model.reasoning,
    ...(pricing && (model.provider === "openai" || model.provider === "anthropic" || model.provider === "openrouter") ? {
      publicRate: lookupModelsDevPricing(pricing, model.provider, model.id, authTypes.get(model.provider) === "oauth" && model.provider !== "openrouter" ? "subscription" : "api")
    } : {}),
    ...(variants.length > 0 ? { variants } : {}),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cache: { read: model.cost.cacheRead, write: model.cost.cacheWrite },
    },
  }));
}

/**
 * $/1M-token rates for every model in the catalog, whether or not its
 * provider is configured right now - so request-log rows and dashboard
 * totals keep their cost after a provider is signed out.
 */
export function listModelRates(): { id: string; cost: NonNullable<ModelSummary["cost"]> }[] {
  return getPiModels()
    .getModels()
    .map((model) => ({
      id: `${model.provider}/${model.id}`,
      cost: {
        input: model.cost.input,
        output: model.cost.output,
        cache: { read: model.cost.cacheRead, write: model.cost.cacheWrite },
      },
    }));
}
