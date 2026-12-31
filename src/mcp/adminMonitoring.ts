import { z } from "zod";
import { adminTool, AdminToolError } from "./adminTool";
import { listActiveRequests } from "../activeRequests";
import { listLogMetadata, getLogMetadata, getLogChunk, getUsageSummary, getGroupedUsage, exportLogMetadata, type MonitoringFilters } from "../db/requestMonitoring";
import { maintenanceStats, previewRetention, confirmRetention, previewPurge, confirmPurge, previewVacuum, confirmVacuum } from "../db/adminMaintenance";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const preview = { ...readOnly, idempotentHint: false };
const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const page = { page: z.number().int().min(1).max(100_000).default(1), pageSize: z.number().int().min(1).max(100).default(25) };
const dates = {
  from: z.iso.datetime({ offset: true }).optional().describe("Inclusive ISO-8601 timestamp (timezone required)."),
  to: z.iso.datetime({ offset: true }).optional().describe("Inclusive ISO-8601 timestamp (timezone required)."),
};
const filters = {
  model: z.string().min(1).max(512).optional(), provider: z.string().min(1).max(128).optional(),
  appName: z.string().min(1).max(512).optional(), apiKeyId: id.optional(), status: z.enum(["ok", "error"]).optional(), ...dates,
};
const periods = {
  period: z.enum(["all", "today", "last_7_days", "last_30_days", "this_month", "this_year", "custom"]).optional()
    .describe("UTC calendar periods; omit for all time or supply from/to for custom range."),
};
type Period = z.infer<typeof periods.period>;
function normalize(filters: MonitoringFilters & { period?: Period }): MonitoringFilters {
  const { period, from, to, ...rest } = filters;
  const selected = period ?? ((from || to) ? "custom" : "all");
  if (selected !== "custom" && (from || to)) throw new AdminToolError("Use custom period when supplying from or to.");
  if (selected === "custom" && !from && !to) throw new AdminToolError("Custom period requires from or to.");
  if (from && to && Date.parse(from) > Date.parse(to)) throw new AdminToolError("from must be earlier than or equal to to.");
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const since = selected === "today" ? day
    : selected === "last_7_days" ? day - 6 * 86400000
    : selected === "last_30_days" ? day - 29 * 86400000
    : selected === "this_month" ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
    : selected === "this_year" ? Date.UTC(now.getUTCFullYear(), 0, 1)
    : null;
  return { ...rest, ...(from ? { from: new Date(from).toISOString() } : since !== null ? { from: new Date(since).toISOString() } : {}),
    ...(to ? { to: new Date(to).toISOString() } : since !== null ? { to: now.toISOString() } : {}) };
}
const days = z.number().int().min(1).max(36500).nullable().describe("Positive days, or null for all existing rows (purge) / disabled (retention).");
const confirmation = { confirmationTicket: z.string().regex(/^[A-Za-z0-9_-]{32}$/), confirmed: z.literal(true) };
const costNote = "Estimated USD at known reference/model rates, not subscription charges. Cost may be unknown or partial; inspect costComplete and unknownCostRequests.";

export const adminMonitoringTools = [
  adminTool("get_dashboard_summary", "dashboard:read",
    "Gateway-wide requests/errors/token usage, average latency and estimated total cost, optionally by UTC period or exact filtered model/provider/app/key. " + costNote,
    { ...filters, ...periods }, async (args) => {
      const normalized = normalize(args); return { filters: normalized, ...getUsageSummary(normalized), costNote };
    }, readOnly),
  adminTool("get_dashboard_usage", "dashboard:read",
    "Grouped gateway usage by model, provider, application or API key. Includes counts, token categories, per-group latency and estimated cost, with bounded pagination. " + costNote,
    { ...filters, ...periods, ...page, groupBy: z.enum(["model", "provider", "app", "key"]) }, async ({ groupBy, page, pageSize, ...args }) => {
      const normalized = normalize(args); return { filters: normalized, ...getGroupedUsage(normalized, groupBy, { page, pageSize }), costNote };
    }, readOnly),
  adminTool("list_active_requests", "logs:read", "List currently in-flight requests across the gateway. Metadata only; in-memory entries disappear when finished or after restart.",
    { ...page, appName: z.string().min(1).max(512).optional() }, async ({ page, pageSize, appName }) => {
      const list = listActiveRequests().filter(r => appName === undefined || r.appName === appName);
      const slice = list.slice((page - 1) * pageSize, page * pageSize).map(r => ({
        ...r, appName: r.appName.slice(0,512), requestedModel: r.requestedModel.slice(0,512),
        servedModel: r.servedModel?.slice(0,512) ?? null, variant: r.variant?.slice(0,128) ?? null, alias: r.alias?.slice(0,512) ?? null,
      }));
      return { requests: slice, total: list.length, page, pageSize, hasMore: page * pageSize < list.length };
    }, readOnly),
  adminTool("list_request_logs", "logs:read", "List completed gateway request metadata (all API keys, newest first). Raw bodies, notes and upstream error strings are excluded; their availability is indicated.",
    { ...filters, ...page }, async ({ page, pageSize, ...args }) => listLogMetadata(normalize(args), { page, pageSize }), readOnly),
  adminTool("get_request_log", "logs:read", "Get one gateway request's metadata: status, model, key, tokens, latency and availability of stored payloads. Does not expose bodies, notes or upstream error strings.",
    { requestId: id }, async ({ requestId }) => {
      const log = getLogMetadata(requestId); if (!log) throw new AdminToolError("Request log not found.");
      return log;
    }, readOnly),
  adminTool("get_request_log_body", "logs:body", "Read a sensitive stored request, response, upstream error or notes as raw text in bounded character chunks. May contain private data or secrets. Null means missing or cleared; nextOffset permits continuation.",
    { requestId: id, kind: z.enum(["request","response","error","notes"]), offset: z.number().int().min(0).max(10_000_000).default(0),
      limit: z.number().int().min(1).max(16_384).default(4096) },
    async ({requestId,kind,offset,limit}) => {
      const chunk = getLogChunk(requestId,kind,offset,limit); if (!chunk) throw new AdminToolError("Request log not found.");
      return chunk;
    }, readOnly),
  adminTool("export_request_logs_csv", "logs:read", "Export one bounded page of gateway request metadata as CSV. No bodies, notes or upstream error messages; spreadsheet formula text is escaped. Repeat pages while hasMore.",
    { ...filters, ...page }, async ({page,pageSize,...args}) => exportLogMetadata(normalize(args),{page,pageSize}), readOnly),
  adminTool("get_maintenance_stats", "maintenance:read", "Get log row counts, oldest log date, database size (including WAL), retention configuration, age thresholds and active requests.",
    {}, async () => maintenanceStats(), readOnly),
  adminTool("preview_retention_update", "maintenance:read", "Preview automated hourly retention change and currently eligible rows, returning a short-lived single-use confirmation ticket. Ask the administrator before confirming.",
    { days, soft: z.boolean() }, async ({days,soft},ctx) => previewRetention(ctx.tokenId,days,soft), preview),
  adminTool("update_retention", "maintenance:write", "Confirm the exact previewed automatic retention policy. Hard retention permanently deletes matching log rows on the hourly job; soft retention only clears stored bodies. Requires explicit user confirmation.",
    confirmation, async ({confirmationTicket},ctx) => confirmRetention(ctx.tokenId,confirmationTicket), destructive),
  adminTool("preview_purge_requests", "maintenance:read", "Preview permanent deletion (or soft body-only purge) of logs older than days; null previews all existing rows. Returns affected count and exact time/ID bound. Ask user before using ticket.",
    { days, soft: z.boolean() }, async ({days,soft},ctx) => previewPurge(ctx.tokenId,{operation:"purge_requests",days,soft}), preview),
  adminTool("purge_requests", "maintenance:purge", "Confirm the exact previewed request-log purge. Permanent; affected IDs fixed by preview, with a stale-preview check. Requires explicit user approval.",
    confirmation, async ({confirmationTicket},ctx) => confirmPurge(ctx.tokenId,confirmationTicket,"purge_requests"), destructive),
  adminTool("preview_purge_revoked_keys", "maintenance:read", "Preview permanent deletion of revoked API keys older than days; null previews all revoked keys. Does not delete request rows. Ask user before confirming.",
    { days }, async ({days},ctx) => previewPurge(ctx.tokenId,{operation:"purge_revoked_keys",days}), preview),
  adminTool("purge_revoked_keys", "maintenance:purge", "Confirm exact previewed deletion of revoked keys; request log rows keep their data with null key IDs. Requires explicit user approval.",
    confirmation, async ({confirmationTicket},ctx) => confirmPurge(ctx.tokenId,confirmationTicket,"purge_revoked_keys"), destructive),
  adminTool("preview_vacuum", "maintenance:read", "Preview SQLite vacuum (space reclamation), disk size and in-flight requests. Can briefly block service; ask user before confirming.",
    {}, async (_,ctx) => previewVacuum(ctx.tokenId), preview),
  adminTool("vacuum_database", "maintenance:purge", "Vacuum SQLite after explicit confirmation of the preview ticket. Refuses when gateway requests are active.",
    confirmation, async ({confirmationTicket},ctx) => confirmVacuum(ctx.tokenId,confirmationTicket), destructive),
];
