import { db } from "./client";
import type { ModelsDevSnapshot } from "../piai/modelsDevPricing";

const key = "public_model_pricing";
export interface PricingCache {
  snapshot: ModelsDevSnapshot | null;
  attemptedAt: string | null;
  status: "ready" | "failed" | "not yet refreshed";
}
export function readPricingCache(): PricingCache {
  try {
    const row = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
    if (row) return JSON.parse(row.value) as PricingCache;
  } catch { /* unreadable cache is not authoritative */ }
  return { snapshot: null, attemptedAt: null, status: "not yet refreshed" };
}
export function savePricingCache(state: PricingCache): void {
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(state));
}
