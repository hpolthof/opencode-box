import { createHash, randomBytes } from "node:crypto";
import { db } from "./client";
import { ADMIN_SCOPES, type AdminScope } from "../mcp/adminTool";

export const DEFAULT_EXPIRY_DAYS = 90;
export const MAX_EXPIRY_DAYS = 36500;
export const REQUEST_LIMIT = 120;
const WINDOW_MS = 60_000;
const PREFIX = "ocm_";
interface TokenRow {
  id: number; name: string; token_prefix: string; scopes: string; created_at: string;
  expires_at: string | null; revoked_at: string | null; last_used_at: string | null;
  rate_window: number; rate_count: number;
}
export interface ManagementToken {
  id: number; name: string; tokenPrefix: string; scopes: AdminScope[];
  createdAt: string; expiresAt: string | null; revokedAt: string | null; lastUsedAt: string | null;
}
const columns = "id,name,token_prefix,scopes,created_at,expires_at,revoked_at,last_used_at,rate_window,rate_count";
function validScopes(value: unknown): AdminScope[] {
  if (!Array.isArray(value) || !value.length || value.length > ADMIN_SCOPES.length ||
      value.some(s => typeof s !== "string" || !ADMIN_SCOPES.includes(s as AdminScope)) ||
      new Set(value).size !== value.length) throw new Error("Select at least one valid scope.");
  return value as AdminScope[];
}
function view(row: TokenRow): ManagementToken {
  let scopes: AdminScope[] = [];
  try { scopes = validScopes(JSON.parse(row.scopes)); } catch {}
  return { id: row.id, name: row.name, tokenPrefix: row.token_prefix, scopes,
    createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at, lastUsedAt: row.last_used_at };
}
function active(token: ManagementToken, now: number): boolean {
  return token.revokedAt === null && token.scopes.length > 0 &&
    (token.expiresAt === null || (Number.isFinite(Date.parse(token.expiresAt)) && Date.parse(token.expiresAt) > now));
}
function hash(token: string): string { return createHash("sha256").update(token).digest("hex"); }
export function listManagementTokens(): ManagementToken[] {
  return db.query<TokenRow, []>(`SELECT ${columns} FROM management_mcp_tokens ORDER BY id DESC`).all().map(view);
}
export function createManagementToken(name: string, scopes: unknown, days: number | null = DEFAULT_EXPIRY_DAYS, now = Date.now()): {token: ManagementToken; secret: string} {
  name = name.trim();
  if (!name || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Enter a valid token name (maximum 120 characters).");
  const checked = validScopes(scopes);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS)) throw new Error("Validity must be 1–36500 days, or unlimited.");
  const secret = PREFIX + randomBytes(32).toString("base64url");
  const createdAt = new Date(now).toISOString();
  const expiresAt = days === null ? null : new Date(now + days * 86_400_000).toISOString();
  const row = db.query<TokenRow, [string,string,string,string,string,string|null]>(
    `INSERT INTO management_mcp_tokens (name,token_prefix,token_hash,scopes,created_at,expires_at) VALUES (?,?,?,?,?,?) RETURNING ${columns}`
  ).get(name, secret.slice(0,12), hash(secret), JSON.stringify(checked), createdAt, expiresAt)!;
  return { token:view(row), secret };
}
export function revokeManagementToken(id: number, now = Date.now()): boolean {
  return db.query("UPDATE management_mcp_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(new Date(now).toISOString(), id).changes === 1;
}
export type ManagementAuth = { status:"ok"; token:ManagementToken } | {status:"unauthorized"} | {status:"limited"; retryAfter:number};
/** One atomic check/consume per authenticated HTTP request across all tools. */
export function authenticateManagementToken(raw: string, now = Date.now()): ManagementAuth {
  if (!/^ocm_[A-Za-z0-9_-]{43}$/.test(raw)) return {status:"unauthorized"};
  return db.transaction((): ManagementAuth => {
    const row = db.query<TokenRow,[string]>(`SELECT ${columns} FROM management_mcp_tokens WHERE token_hash=?`).get(hash(raw));
    if (!row) return {status:"unauthorized"};
    const token = view(row);
    if (!active(token, now)) return {status:"unauthorized"};
    const window = Math.floor(now / WINDOW_MS);
    const count = row.rate_window === window ? row.rate_count : 0;
    if (count >= REQUEST_LIMIT) return {status:"limited",retryAfter:Math.max(1,Math.ceil(((window+1)*WINDOW_MS-now)/1000))};
    const lastUsedAt = new Date(now).toISOString();
    db.query("UPDATE management_mcp_tokens SET rate_window=?,rate_count=?,last_used_at=? WHERE id=?")
      .run(window,count+1,lastUsedAt,token.id);
    return {status:"ok",token:{...token,lastUsedAt}};
  })();
}
export function hasActiveManagementScope(id:number, scope:AdminScope, now=Date.now()): boolean {
  const row = db.query<TokenRow,[number]>(`SELECT ${columns} FROM management_mcp_tokens WHERE id=?`).get(id);
  if (!row) return false;
  const token=view(row);
  return active(token,now)&&token.scopes.includes(scope);
}
