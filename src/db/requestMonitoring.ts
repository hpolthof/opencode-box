import { db } from "./client";
import { listModelRates } from "../catalog";
import { estimateCost, resolveModelRate, type CostTokens } from "../pricing";

export interface MonitoringFilters {
  model?: string; provider?: string; appName?: string; apiKeyId?: number; status?: "ok" | "error";
  from?: string; to?: string;
}
export interface Page { page: number; pageSize: number }
export type Group = "model" | "provider" | "app" | "key";
const PROVIDER = "CASE WHEN instr(model, '/') BETWEEN 2 AND 129 THEN substr(model, 1, instr(model, '/') - 1) ELSE 'unknown' END";
const GROUP_MODEL = "CASE WHEN length(model) <= 512 THEN model ELSE '[oversized model]' END";
const GROUP_APP = "CASE WHEN length(app_name) <= 512 THEN app_name ELSE '[oversized app]' END";
const GROUP: Record<Group, string> = { model: GROUP_MODEL, provider: PROVIDER, app: GROUP_APP, key: "COALESCE(CAST(api_key_id AS TEXT), 'unassigned')" };

function conditions(filters: MonitoringFilters) {
  const tests: string[] = [], params: (string | number)[] = [];
  for (const [column, value] of [
    ["model", filters.model], [PROVIDER, filters.provider], ["app_name", filters.appName],
    ["api_key_id", filters.apiKeyId], ["status", filters.status],
  ] as const) {
    if (value !== undefined) { tests.push(`${column} = ?`); params.push(value); }
  }
  if (filters.from !== undefined) { tests.push("created_at >= ?"); params.push(filters.from); }
  if (filters.to !== undefined) { tests.push("created_at <= ?"); params.push(filters.to); }
  return { where: tests.length ? "WHERE " + tests.join(" AND ") : "", params };
}

const SAFE_META = `id, api_key_id AS apiKeyId, substr(app_name,1,512) AS appName,
  substr(model,1,512) AS model, substr(variant,1,128) AS variant, substr(alias,1,512) AS alias,
  stream, status, http_status AS httpStatus, prompt_tokens AS promptTokens,
  completion_tokens AS completionTokens, total_tokens AS totalTokens, reasoning_tokens AS reasoningTokens,
  cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, latency_ms AS latencyMs,
  created_at AS createdAt, error_message IS NOT NULL AS errorAvailable, notes IS NOT NULL AS notesAvailable,
  request_body IS NOT NULL AS requestBodyAvailable, response_body IS NOT NULL AS responseBodyAvailable`;
interface Metadata extends CostTokens {
  id: number; apiKeyId: number | null; appName: string; model: string; variant: string | null; alias: string | null;
  stream: number; status: string; httpStatus: number; totalTokens: number | null; reasoningTokens: number | null;
  latencyMs: number; createdAt: string; errorAvailable: number; notesAvailable: number;
  requestBodyAvailable: number; responseBodyAvailable: number;
}
function safeMetadata(row: Metadata) {
  const { stream, errorAvailable, notesAvailable, requestBodyAvailable, responseBodyAvailable, ...rest } = row;
  return { ...rest, stream: !!stream, errorAvailable: !!errorAvailable, notesAvailable: !!notesAvailable,
    requestBodyAvailable: !!requestBodyAvailable, responseBodyAvailable: !!responseBodyAvailable };
}

/** Admin metadata only. Never SELECT body, free-form upstream error or notes text. */
export function listLogMetadata(filters: MonitoringFilters, page: Page) {
  const { where, params } = conditions(filters);
  const rows = db.query<Metadata, (string | number)[]>(
    `SELECT ${SAFE_META} FROM requests ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(...params, page.pageSize, (page.page - 1) * page.pageSize);
  const total = db.query<{ count: number }, (string | number)[]>(`SELECT COUNT(*) AS count FROM requests ${where}`).get(...params)?.count ?? 0;
  return { requests: rows.map(safeMetadata), total, ...page, hasMore: page.page * page.pageSize < total };
}

export function getLogMetadata(id: number) {
  const row = db.query<Metadata, [number]>(`SELECT ${SAFE_META} FROM requests WHERE id = ?`).get(id);
  return row ? safeMetadata(row) : null;
}

const RAW_FIELDS = { request: "request_body", response: "response_body", error: "error_message", notes: "notes" } as const;
export type RawField = keyof typeof RAW_FIELDS;
/** Explicit sensitive scope only. SQLite substring avoids huge in-memory raw responses. */
export function getLogChunk(id: number, kind: RawField, offset: number, limit: number) {
  const field = RAW_FIELDS[kind];
  const row = db.query<{ text: string | null; length: number | null }, [number, number, number]>(
    `SELECT substr(${field}, ?, ?) AS text, length(${field}) AS length FROM requests WHERE id=?`
  ).get(offset + 1, limit, id);
  if (!row) return null;
  return { id, kind, offset, text: row.text, length: row.length,
    nextOffset: row.length !== null && offset + limit < row.length ? offset + limit : null };
}

interface Usage extends CostTokens {
  requests: number; errors: number; totalTokens: number | null; reasoningTokens: number | null;
  averageLatencyMs: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null;
}
const METRICS = `COUNT(*) AS requests, COALESCE(SUM(status = 'error'),0) AS errors,
  SUM(total_tokens) AS totalTokens, SUM(prompt_tokens) AS promptTokens,
  SUM(completion_tokens) AS completionTokens, SUM(reasoning_tokens) AS reasoningTokens,
  SUM(cache_read_tokens) AS cacheReadTokens, SUM(cache_write_tokens) AS cacheWriteTokens,
  AVG(latency_ms) AS averageLatencyMs`;
type CostRow = Usage & { model: string; groupValue?: string };
/** Same reference-price computation the dashboard uses; explicitly not actual billing. */
export function modelCostLookup() {
  const rates = new Map(listModelRates().map(m => [m.id, resolveModelRate(m.cost, m.id)]));
  return (model: string, tokens: CostTokens) => {
    const rate = rates.get(model) ?? resolveModelRate(undefined, model);
    return { estimatedCost: estimateCost(rate, tokens), costEstimated: rate?.estimated ?? false };
  };
}

function costs(rows: CostRow[], complete = true, lookup = modelCostLookup()) {
  let total = 0, any = false, unknownRequests = 0, estimated = false;
  for (const row of rows) {
    const cost = lookup(row.model, row);
    if (cost.estimatedCost === null) unknownRequests += row.requests;
    else { total += cost.estimatedCost; any = true; estimated ||= cost.costEstimated; }
  }
  // An excessive number of distinct client-supplied models can be logged; don't
  // materialize unlimited rows or disguise a partial/truncated cost as a total.
  return { estimatedCost: complete && any ? total : null, costEstimated: estimated,
    costComplete: complete && unknownRequests === 0, unknownCostRequests: complete ? unknownRequests : null };
}

const COST_ROW_CAP = 2000;
export function getUsageSummary(filters: MonitoringFilters) {
  const { where, params } = conditions(filters);
  const total = db.query<Usage, (string | number)[]>(`SELECT ${METRICS} FROM requests ${where}`).get(...params)!;
  const models = db.query<CostRow, (string | number)[]>(
    `SELECT ${GROUP_MODEL} AS model, ${METRICS} FROM requests ${where} GROUP BY ${GROUP_MODEL} ORDER BY model LIMIT ${COST_ROW_CAP + 1}`
  ).all(...params);
  return { ...total, ...costs(models.slice(0, COST_ROW_CAP), models.length <= COST_ROW_CAP) };
}

export function getGroupedUsage(filters: MonitoringFilters, groupBy: Group, page: Page) {
  const { where, params } = conditions(filters), key = GROUP[groupBy];
  const groups = db.query<Usage & { groupValue: string }, (string | number)[]>(
    `SELECT ${key} AS groupValue, ${METRICS} FROM requests ${where}
    GROUP BY ${key} ORDER BY requests DESC, groupValue ASC LIMIT ? OFFSET ?`
  ).all(...params, page.pageSize, (page.page - 1) * page.pageSize);
  const total = db.query<{ count: number }, (string | number)[]>(
    `SELECT COUNT(*) AS count FROM (SELECT ${key} FROM requests ${where} GROUP BY ${key})`
  ).get(...params)?.count ?? 0;
  const lookup = modelCostLookup();
  // Group by exact model inside each requested group before estimating cost:
  // a provider/app/key can use differing rates. Cap the model rows per page.
  const values = groups.map(g => g.groupValue);
  const modelRows = values.length ? db.query<CostRow, (string | number)[]>(`SELECT ${key} AS groupValue, ${GROUP_MODEL} AS model, ${METRICS}
    FROM requests ${where ? where + " AND " : "WHERE "}${key} IN (${values.map(() => "?").join(",")})
    GROUP BY ${key}, ${GROUP_MODEL} ORDER BY groupValue, model LIMIT ${COST_ROW_CAP + 1}`).all(...params, ...values) : [];
  const costRows = new Map<string, CostRow[]>();
  for (const row of modelRows.slice(0, COST_ROW_CAP)) {
    const list = costRows.get(row.groupValue!) ?? []; list.push(row); costRows.set(row.groupValue!, list);
  }
  const keyNames = groupBy === "key" && values.some(v => v !== "unassigned")
    ? new Map(db.query<{ id: number; name: string }, number[]>(`SELECT id, substr(name,1,512) AS name FROM api_keys
       WHERE id IN (${values.filter(v => v !== "unassigned").map(() => "?").join(",")})`)
      .all(...values.filter(v => v !== "unassigned").map(Number)).map(r => [String(r.id), r.name]))
    : new Map<string, string>();
  return { groupBy, groups: groups.map(row => {
      const { groupValue, ...metrics } = row;
      const modelData = costRows.get(groupValue) ?? [];
      return { value: groupValue.slice(0, 512), ...(groupBy === "key" ? { keyName: keyNames.get(groupValue) ?? null } : {}),
        ...metrics, ...costs(modelData, modelRows.length <= COST_ROW_CAP || modelData.reduce((sum, r) => sum + r.requests, 0) === row.requests, lookup) };
    }), total, ...page, hasMore: page.page * page.pageSize < total };
}

/** Safe bounded metadata-only CSV; prefix spreadsheet formula-like strings. */
export function exportLogMetadata(filters: MonitoringFilters, page: Page) {
  const result = listLogMetadata(filters, page);
  const fields = ["id", "createdAt", "apiKeyId", "appName", "model", "variant", "alias", "stream", "status", "httpStatus",
    "promptTokens", "completionTokens", "totalTokens", "reasoningTokens", "cacheReadTokens", "cacheWriteTokens", "latencyMs",
    "errorAvailable", "notesAvailable", "requestBodyAvailable", "responseBodyAvailable"] as const;
  const escape = (value: unknown) => {
    if (value == null) return "";
    let str = String(value);
    if (typeof value === "string" && /^[\s]*[=+\-@\t\r\n]/.test(str)) str = "'" + str;
    return /[",\n\r]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
  };
  const csv = [fields.join(","), ...result.requests.map(row => fields.map(f => escape(row[f])).join(","))].join("\r\n");
  return { csv, count: result.requests.length, total: result.total, ...page, hasMore: result.hasMore };
}
