import { Hono } from "hono";
import { listActiveRequests } from "../../activeRequests";
import { queryRequests } from "../../db/requests";
import { modelCostLookup } from "../../db/requestMonitoring";
import { RequestsLog } from "../../views/requestsLog";

export const requestsLogRouter = new Hono();

const PAGE_SIZE = 50;

requestsLogRouter.get("/requests/active", (c) => c.json({ requests: listActiveRequests() }));

requestsLogRouter.get("/requests", async (c) => {
  const model = c.req.query("model")?.trim() || undefined;
  const app = c.req.query("app")?.trim() || undefined;
  const statusRaw = c.req.query("status")?.trim();
  const status = statusRaw === "ok" || statusRaw === "error" ? statusRaw : undefined;
  const pageRaw = Number(c.req.query("page"));
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;

  const { rows, total } = queryRequests({ model, appName: app, status, page, pageSize: PAGE_SIZE });

  const lookup = modelCostLookup();
  const rowsWithCost = rows.map(row => ({ ...row, ...lookup(row.model, row) }));
  const totalCost = rowsWithCost.reduce((sum, row) => (row.estimatedCost !== null ? sum + row.estimatedCost : sum), 0);
  const anyCostKnown = rowsWithCost.some((row) => row.estimatedCost !== null);

  return c.html(
    RequestsLog({
      rows: rowsWithCost,
      total,
      pageSize: PAGE_SIZE,
      filters: { model, app, status, page },
      totalCost: anyCostKnown ? totalCost : null,
    }) as string
  );
});
