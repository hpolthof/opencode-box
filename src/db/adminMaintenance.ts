import { AdminToolError } from "../mcp/adminTool";
import { randomBytes, createHash } from "node:crypto";
import { db } from "./client";
import { countAllRequests, oldestRequestDate, countRequestsOlderThan, countRequestsWithBodiesOlderThan } from "./requests";
import { countRevokedKeysOlderThan } from "./apiKeys";
import { getRetentionDays, getSoftPurgeEnabled, setRetentionDays, setSoftPurgeEnabled } from "./settings";
import { requestsDbSizeBytes, vacuum } from "./maintenance";
import { listActiveRequests } from "../activeRequests";

const THRESHOLDS = [7, 30, 90, 365];
export function maintenanceStats() {
  return {
    totalRequests: countAllRequests(), oldestRequestDate: oldestRequestDate(), dbSizeBytes: requestsDbSizeBytes(),
    retentionDays: getRetentionDays(), softPurgeEnabled: getSoftPurgeEnabled(),
    requestCountsByThreshold: THRESHOLDS.map(days => ({ days, count: countRequestsOlderThan(days) })),
    requestBodyCountsByThreshold: THRESHOLDS.map(days => ({ days, count: countRequestsWithBodiesOlderThan(days) })),
    revokedKeyCountsByThreshold: THRESHOLDS.map(days => ({ days, count: countRevokedKeysOlderThan(days) })),
    activeRequests: listActiveRequests().length,
  };
}

export function updateRetention(days: number | null, soft: boolean) {
  return db.transaction(() => {
    setRetentionDays(days); setSoftPurgeEnabled(soft);
    return { retentionDays: getRetentionDays(), softPurgeEnabled: getSoftPurgeEnabled() };
  })();
}

type PurgeRequest = { operation: "purge_requests"; days: number | null; soft: boolean }
  | { operation: "purge_revoked_keys"; days: number | null };
type Retention = { operation: "retention"; days: number | null; soft: boolean };
type Operation = PurgeRequest | Retention | { operation: "vacuum" };
type Snapshot = { count: number; digest: string; maxId: number; cutoff: string | null };
type Ticket = { actor: number; expires: number; operation: Operation; snapshot?: Snapshot; beforeRetention?: { days: number | null; soft: boolean } };

const tickets = new Map<string, Ticket>();
const TTL = 5 * 60_000, MAX_TICKETS = 256;
function allocate(ticket: Omit<Ticket, "expires">) {
  const now = Date.now();
  for (const [k,v] of tickets) if (v.expires <= now) tickets.delete(k);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
  const id = randomBytes(24).toString("base64url"), expires = now + TTL;
  // Store a digest rather than a replayable ticket value.
  tickets.set(createHash("sha256").update(id).digest("hex"), { ...ticket, expires });
  return { confirmationTicket: id, expiresAt: new Date(expires).toISOString() };
}
function take(actor: number, ticket: string, operation: Operation["operation"]) {
  const key = createHash("sha256").update(ticket).digest("hex");
  const record = tickets.get(key);
  if (!record || record.actor !== actor || record.expires <= Date.now() || record.operation.operation !== operation) {
    throw new AdminToolError("Confirmation ticket is invalid or expired; preview the exact action again.");
  }
  tickets.delete(key);
  return record;
}

const cutoffForDays = (days: number, now: number) => new Date(now - days * 86_400_000).toISOString();
function predicate(op: PurgeRequest, snap: Pick<Snapshot, "maxId" | "cutoff">) {
  const revoked = op.operation === "purge_revoked_keys";
  const table = revoked ? "api_keys" : "requests";
  const clauses = ["id <= ?"];
  const values: (number|string)[] = [snap.maxId];
  if (revoked) clauses.push("revoked_at IS NOT NULL");
  if (snap.cutoff !== null) { clauses.push((revoked ? "revoked_at" : "created_at") + " < ?"); values.push(snap.cutoff); }
  if (op.operation === "purge_requests" && op.soft) clauses.push("(request_body IS NOT NULL OR response_body IS NOT NULL)");
  return { table, where: "WHERE " + clauses.join(" AND "), values };
}

/** Digest ordered IDs in bounded batches, without materializing raw content. */
function snapshot(op: PurgeRequest, cutoff: string | null, maxId?: number): Snapshot {
  const table = op.operation === "purge_revoked_keys" ? "api_keys" : "requests";
  const maximum = maxId ?? db.query<{ id: number | null }, []>(`SELECT MAX(id) AS id FROM ${table}`).get()?.id ?? 0;
  const { where, values } = predicate(op, { cutoff, maxId: maximum });
  const digest = createHash("sha256"); let count = 0, lastId = 0;
  const query = db.query<{ id: number }, (number|string)[]>(`SELECT id FROM ${table} ${where} AND id > ? ORDER BY id ASC LIMIT 1000`);
  for (;;) {
    const rows = query.all(...values, lastId);
    if (!rows.length) break;
    for (const row of rows) { digest.update(String(row.id) + "\n"); count++; lastId = row.id; }
    if (rows.length < 1000) break;
  }
  return { count, digest: digest.digest("hex"), maxId: maximum, cutoff };
}

export function previewPurge(actor: number, op: PurgeRequest) {
  const now = Date.now();
  // "All" request logs means rows currently present (fixed high-water mark).
  // Revoked-key "all" additionally freezes revocation time so newly revoked
  // keys cannot be included in a confirmation issued before revocation.
  const cutoff = op.days !== null ? cutoffForDays(op.days, now)
    : op.operation === "purge_revoked_keys" ? new Date(now + 1).toISOString() : null;
  const snap = snapshot(op, cutoff);
  return { ...allocate({ actor, operation: op, snapshot: snap }), operation: op.operation,
    days: op.days, ...(op.operation === "purge_requests" ? { soft: op.soft, preservesStatistics: op.soft } : {}),
    count: snap.count, cutoff: snap.cutoff, lastIncludedId: snap.maxId,
    warning: op.operation === "purge_requests" ? op.soft
      ? "Permanently clears stored request and response bodies; retains request rows and token statistics."
      : "Permanently deletes logs, including their contribution to usage statistics."
      : "Permanently deletes revoked keys; request rows remain, but their API-key ID becomes null." };
}

export function confirmPurge(actor: number, ticket: string, operation: PurgeRequest["operation"]) {
  const record = take(actor, ticket, operation);
  const op = record.operation as PurgeRequest, previous = record.snapshot!;
  return db.transaction(() => {
    const current = snapshot(op, previous.cutoff, previous.maxId);
    if (current.count !== previous.count || current.digest !== previous.digest)
      throw new AdminToolError("Affected rows changed since preview; no changes made. Preview again.");
    const { table, where, values } = predicate(op, previous);
    const sql = op.operation === "purge_requests" && op.soft
      ? `UPDATE ${table} SET request_body=NULL, response_body=NULL ${where}`
      : `DELETE FROM ${table} ${where}`;
    const affected = db.query(sql).run(...values).changes;
    if (affected !== previous.count) throw new AdminToolError("Affected rows changed; no changes made. Preview again.");
    return { operation, affected, ...(op.operation === "purge_requests" ? { soft: op.soft } : {}), cutoff: previous.cutoff };
  })();
}

export function previewRetention(actor: number, days: number | null, soft: boolean) {
  const before = { days: getRetentionDays(), soft: getSoftPurgeEnabled() };
  const eligible = days === null ? 0 : (soft ? countRequestsWithBodiesOlderThan(days) : countRequestsOlderThan(days));
  return { ...allocate({ actor, operation: { operation: "retention", days, soft }, beforeRetention: before }),
    current: { retentionDays: before.days, softPurgeEnabled: before.soft }, proposed: { retentionDays: days, softPurgeEnabled: soft },
    currentlyEligible: eligible, warning: days === null ? "Disables the hourly automatic cleanup."
      : soft ? "Hourly cleanup will permanently clear bodies while retaining request statistics."
      : "Hourly cleanup will permanently delete matching request rows and affect historical statistics." };
}
export function confirmRetention(actor: number, ticket: string) {
  const record = take(actor, ticket, "retention"), op = record.operation as Retention;
  return db.transaction(() => {
    const before = record.beforeRetention!;
    if (before.days !== getRetentionDays() || before.soft !== getSoftPurgeEnabled())
      throw new AdminToolError("Retention configuration changed; preview again.");
    return updateRetention(op.days, op.soft);
  })();
}

export function previewVacuum(actor: number) {
  const active = listActiveRequests().length;
  return { ...allocate({ actor, operation: { operation: "vacuum" } }), dbSizeBytes: requestsDbSizeBytes(), activeRequests: active,
    warning: "Reclaims free SQLite pages and can briefly block requests. Confirmation is refused while requests are active." };
}
export function confirmVacuum(actor: number, ticket: string) {
  take(actor, ticket, "vacuum");
  if (listActiveRequests().length) throw new AdminToolError("Requests are active; no vacuum performed. Preview again when idle.");
  const before = requestsDbSizeBytes(); vacuum(); const after = requestsDbSizeBytes();
  return { beforeBytes: before, afterBytes: after, freedBytes: Math.max(0, before - after) };
}
