import { Hono } from "hono";
import { totals, usageByModel, usageByApp, type ModelUsage } from "../../db/requests";
import { modelCostLookup } from "../../db/requestMonitoring";
import { Dashboard } from "../../views/dashboard";

export const dashboardRouter = new Hono();

dashboardRouter.get("/", async (c) => {
  const totalsData = totals();
  const modelUsageToday = usageByModel(true);
  const modelUsageAll = usageByModel(false);
  const appUsageToday = usageByApp(true);
  const appUsageAll = usageByApp(false);

  const lookup = modelCostLookup();
  const withCost = (rows: ModelUsage[]) => rows.map(row => ({ ...row, ...lookup(row.model, row) }));

  return c.html(
    Dashboard({
      totals: totalsData,
      modelUsageToday: withCost(modelUsageToday),
      modelUsageAll: withCost(modelUsageAll),
      appUsageToday,
      appUsageAll,
    }) as string
  );
});
