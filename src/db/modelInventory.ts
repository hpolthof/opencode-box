import { db } from "./client";

export type InventoryScope = "official" | "openai-subscription" | "sdk-bundled" | "custom";
export type InventoryStatus = "ready" | "failed" | "unconfigured";
export interface InventoryEntry {
  id: string;
  name?: string;
  /** Only OpenRouter entries with a verified chat endpoint and complete model metadata. */
  openRouter?: {
    contextWindow: number;
    maxTokens: number;
    input: ("text" | "image")[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
}
export interface InventorySnapshot {
  providerId: string;
  scope: InventoryScope | null;
  fingerprint: string | null;
  entries: InventoryEntry[];
  lastSuccess: string | null;
  lastAttempt: string;
  status: InventoryStatus;
  message: string;
}

interface Row {
  provider_id: string;
  scope: InventoryScope | null;
  fingerprint: string | null;
  entries: string;
  last_success: string | null;
  last_attempt: string;
  status: InventoryStatus;
  message: string;
}

function fromRow(row: Row): InventorySnapshot {
  // Entries have already been validated and minimized before they are persisted.
  let entries: InventoryEntry[] = [];
  let corrupt = false;
  try {
    const value = JSON.parse(row.entries);
    if (Array.isArray(value) && value.every((entry) => entry && typeof entry.id === "string" && entry.id.length > 0 &&
      (entry.name === undefined || typeof entry.name === "string"))) entries = value;
    else corrupt = true;
  } catch {
    corrupt = true;
  }
  return {
    providerId: row.provider_id,
    scope: row.scope,
    fingerprint: row.fingerprint,
    entries,
    lastSuccess: corrupt ? null : row.last_success,
    lastAttempt: row.last_attempt,
    status: corrupt ? "failed" : row.status,
    message: corrupt ? "Stored inventory is invalid; refresh the provider." : row.message,
  };
}

export function readModelInventory(providerId: string): InventorySnapshot | null {
  const row = db.query<Row, [string]>("SELECT * FROM provider_model_inventory WHERE provider_id = ?").get(providerId);
  return row ? fromRow(row) : null;
}

export function listModelInventories(): Map<string, InventorySnapshot> {
  const rows = db.query<Row, []>("SELECT * FROM provider_model_inventory").all();
  return new Map(rows.map((row) => [row.provider_id, fromRow(row)]));
}

/** Single atomic SQLite replacement: no intermediate empty catalog is visible. */
export function saveModelInventory(providerId: string, scope: InventoryScope, fingerprint: string | null, entries: InventoryEntry[], message: string): void {
  const now = new Date().toISOString();
  db.query(`INSERT INTO provider_model_inventory (provider_id, scope, fingerprint, entries, last_success, last_attempt, status, message)
    VALUES (?, ?, ?, ?, ?, ?, 'ready', ?)
    ON CONFLICT(provider_id) DO UPDATE SET scope=excluded.scope, fingerprint=excluded.fingerprint,
      entries=excluded.entries, last_success=excluded.last_success, last_attempt=excluded.last_attempt,
      status=excluded.status, message=excluded.message`)
    .run(providerId, scope, fingerprint, JSON.stringify(entries), now, now, message);
}

/** Errors, rate limits and unsupported credentials preserve the last good set. */
export function noteInventoryAttempt(providerId: string, status: Exclude<InventoryStatus, "ready">, message: string): void {
  db.query(`INSERT INTO provider_model_inventory (provider_id, entries, last_attempt, status, message)
    VALUES (?, '[]', ?, ?, ?)
    ON CONFLICT(provider_id) DO UPDATE SET last_attempt=excluded.last_attempt, status=excluded.status, message=excluded.message`)
    .run(providerId, new Date().toISOString(), status, message);
}

export function clearModelInventory(providerId: string): void {
  db.query("DELETE FROM provider_model_inventory WHERE provider_id = ?").run(providerId);
}
