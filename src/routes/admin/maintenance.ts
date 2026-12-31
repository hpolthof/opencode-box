import { startPricingRefresh } from "../../piai/publicPricing";
import { Hono } from "hono";
import {
  countAllRequests,
  countRequestsOlderThan,
  exportRequestsCsv,
  oldestRequestDate,
  purgeAllRequests,
  purgeRequestsOlderThan,
  softPurgeAllRequests,
  softPurgeRequestsOlderThan,
} from "../../db/requests";
import { countRevokedKeysOlderThan, purgeRevokedKeysOlderThan } from "../../db/apiKeys";
import { getRetentionDays, getSoftPurgeEnabled, setRetentionDays, setSoftPurgeEnabled } from "../../db/settings";
import { requestsDbSizeBytes, vacuum } from "../../db/maintenance";
import { Maintenance } from "../../views/maintenance";
import { modelInventoryView, startModelInventoryRefresh } from "../../piai/modelInventory";
import type { CatalogFetch } from "../../piai/modelDiscovery";

/** Optional fetch dependency keeps route tests deterministic and never contacts real providers. */
export function createMaintenanceRouter(fetcher: CatalogFetch = fetch) {
  const maintenanceRouter = new Hono();

  const PURGE_THRESHOLDS_DAYS = [7, 30, 90, 365] as const;

  async function loadStats(detailProvider?: string, query?: string, page?: number) {
    let inventory: Awaited<ReturnType<typeof modelInventoryView>> = { providers: [], detail: null, refreshing: false, pricing: { status: "not yet refreshed", fetchedAt: null, attemptedAt: null } };
    let inventoryError: string | undefined;
    try { inventory = await modelInventoryView(detailProvider, query, page); }
    catch { inventoryError = "Could not load provider model inventory."; }
    return {
      inventory, inventoryError,
      totalRequests: countAllRequests(),
      oldestRequestDate: oldestRequestDate(),
      dbSizeBytes: requestsDbSizeBytes(),
      retentionDays: getRetentionDays(),
      softPurgeEnabled: getSoftPurgeEnabled(),
      requestCountsByThreshold: PURGE_THRESHOLDS_DAYS.map((days) => ({ days, count: countRequestsOlderThan(days) })),
      revokedKeyCountsByThreshold: PURGE_THRESHOLDS_DAYS.map((days) => ({ days, count: countRevokedKeysOlderThan(days) })),
    };
  }

  /** Parses a purge "scope" form value: either the literal "all" or a positive day count. */
  function parseScope(raw: unknown): { kind: "all" } | { kind: "days"; days: number } | null {
    if (raw === "all") return { kind: "all" };
    const days = typeof raw === "string" ? Number(raw) : NaN;
    return Number.isFinite(days) && days > 0 ? { kind: "days", days } : null;
  }

  maintenanceRouter.get("/maintenance", async (c) => {
    return c.html(Maintenance(await loadStats(c.req.query("inventory"), c.req.query("q"), Number(c.req.query("page") ?? 1))) as string);
  });

  maintenanceRouter.post("/maintenance/refresh-models", async (c) => {
    const body = await c.req.parseBody();
    const providerId = typeof body.provider === "string" ? body.provider : "";
    if (!providerId) return c.html(Maintenance({ ...(await loadStats()), error: "Select a provider." }) as string, 400);
    let refreshed: boolean;
    try { refreshed = startModelInventoryRefresh(providerId === "*" ? undefined : providerId, fetcher); }
    catch { return c.html(Maintenance({ ...(await loadStats()), error: "Inventory refresh could not be completed." }) as string, 502); }
    if (!refreshed) return c.html(Maintenance({ ...(await loadStats()), error: "Unknown provider." }) as string, 400);
    // Partial provider failures are reported in the inventory table; their last
    // good catalogs remain available. No alias, key or credential is changed.
    return c.redirect(`/admin/maintenance${providerId === "*" ? "" : "?inventory=" + encodeURIComponent(providerId)}#model-inventory`, 303);
  });

  maintenanceRouter.post("/maintenance/refresh-pricing", (c) => {
    startPricingRefresh(fetcher);
    return c.redirect("/admin/maintenance#model-inventory", 303);
  });

  maintenanceRouter.post("/maintenance/retention", async (c) => {
    const body = await c.req.parseBody();
    const raw = typeof body.retentionDays === "string" ? body.retentionDays.trim() : "";

    if (raw !== "" && (!Number.isFinite(Number(raw)) || Number(raw) <= 0)) {
      return c.html(Maintenance({ ...(await loadStats()), error: "Retention must be a positive number of days, or left empty to disable." }) as string, 400);
    }

    const days = raw === "" ? null : Number(raw);
    const soft = body.soft === "on";
    setRetentionDays(days);
    setSoftPurgeEnabled(soft);

    const mode = soft ? "clears request/response bodies on" : "deletes";
    return c.html(
      Maintenance({
        ...(await loadStats()),
        success: days ? `Automatic purge enabled: hourly job ${mode} request logs older than ${days} day(s).` : "Automatic purge disabled.",
      }) as string
    );
  });

  maintenanceRouter.post("/maintenance/purge-requests", async (c) => {
    const body = await c.req.parseBody();
    const scope = parseScope(body.scope);
    const soft = body.soft === "on";
    if (!scope) {
      return c.html(Maintenance({ ...(await loadStats()), error: "Invalid purge scope." }) as string, 400);
    }

    if (soft) {
      const affected = scope.kind === "all" ? softPurgeAllRequests() : softPurgeRequestsOlderThan(scope.days);
      return c.html(Maintenance({ ...(await loadStats()), success: `Cleared stored bodies on ${affected} request log row(s). Rows were kept for stats.` }) as string);
    }

    const deleted = scope.kind === "all" ? purgeAllRequests() : purgeRequestsOlderThan(scope.days);
    return c.html(Maintenance({ ...(await loadStats()), success: `Purged ${deleted} request log row(s). Run "Vacuum" below to reclaim the freed disk space.` }) as string);
  });

  maintenanceRouter.post("/maintenance/purge-revoked-keys", async (c) => {
    const body = await c.req.parseBody();
    const scope = parseScope(body.scope);
    if (!scope) {
      return c.html(Maintenance({ ...(await loadStats()), error: "Invalid purge scope." }) as string, 400);
    }

    const deleted = scope.kind === "all" ? purgeRevokedKeysOlderThan(0) : purgeRevokedKeysOlderThan(scope.days);
    return c.html(Maintenance({ ...(await loadStats()), success: `Deleted ${deleted} revoked API key(s).` }) as string);
  });

  maintenanceRouter.post("/maintenance/vacuum", async (c) => {
    const before = requestsDbSizeBytes();
    vacuum();
    const after = requestsDbSizeBytes();
    const freedMb = Math.max(0, (before - after) / (1024 * 1024)).toFixed(1);
    return c.html(
      Maintenance({
        ...(await loadStats()),
        success: freedMb === "0.0" ? "Vacuum complete — there was no reclaimable space." : `Vacuum complete — freed ${freedMb} MB on disk.`,
      }) as string
    );
  });

  maintenanceRouter.get("/maintenance/export.csv", (c) => {
    const csv = exportRequestsCsv();
    const date = new Date().toISOString().slice(0, 10);
    c.header("Content-Type", "text/csv");
    c.header("Content-Disposition", `attachment; filename="opencode-box-requests-${date}.csv"`);
    return c.body(csv);
  });

  return maintenanceRouter;
}

export const maintenanceRouter = createMaintenanceRouter();
