import { readPricingCache, savePricingCache } from "../db/modelsDevCache";
import { fetchModelsDevPricing } from "./modelsDevPricing";
import type { CatalogFetch } from "./modelDiscovery";

let job: Promise<void> | null = null;
export function pricingRefreshing(): boolean { return job !== null; }
export function startPricingRefresh(fetcher: CatalogFetch = fetch): void {
  if (job) return;
  job = (async () => {
    const attemptedAt = new Date().toISOString();
    try {
      const snapshot = await fetchModelsDevPricing(fetcher);
      savePricingCache({ snapshot, attemptedAt, status: "ready" });
    } catch {
      savePricingCache({ snapshot: readPricingCache().snapshot, attemptedAt, status: "failed" });
    }
  })().catch(() => { /* preserve previous cache on storage failure */ }).finally(() => { job = null; });
}
export async function waitForPricingIdle(): Promise<void> { await job; }
