import { z } from "zod";

export const ADMIN_SCOPE_GROUPS = [
  { label: "Monitoring", scopes: [
    ["dashboard:read", "Dashboard and usage aggregates"],
    ["logs:read", "Request logs, metadata and bounded export"],
    ["logs:body", "Raw request and response data (sensitive)"],
  ] },
  { label: "Providers and models", scopes: [
    ["providers:read", "List providers and status"],
    ["models:read", "Models, inventory and prices"],
    ["models:refresh", "Refresh catalog / probe saved endpoints"],
    ["providers:write", "Manage custom providers"],
  ] },
  { label: "Aliases and API keys", scopes: [
    ["aliases:read", "List aliases"],
    ["aliases:write", "Create, update and delete aliases"],
    ["keys:read", "List gateway keys (no secrets)"],
    ["keys:write", "Change access and revoke gateway keys"],
    ["keys:issue", "Issue or rotate gateway keys (new secret)"],
  ] },
  { label: "Maintenance", scopes: [
    ["maintenance:read", "Storage and retention information / previews"],
    ["maintenance:write", "Retention settings"],
    ["maintenance:purge", "Destructive purge or vacuum (confirmation)"],
  ] },
] as const;
export type AdminScope = typeof ADMIN_SCOPE_GROUPS[number]["scopes"][number][0];
export const ADMIN_SCOPES: readonly AdminScope[] = ADMIN_SCOPE_GROUPS.flatMap(g => g.scopes.map(s => s[0]));
export const SAFE_READ_SCOPES: readonly AdminScope[] = [
  "dashboard:read", "logs:read", "providers:read", "models:read", "aliases:read", "keys:read", "maintenance:read",
];
export type AdminToolContext = { tokenId: number };
export type AdminAnnotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
export interface AdminTool {
  name: string;
  scope: AdminScope;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  run: (args: unknown, ctx: AdminToolContext) => Promise<unknown>;
  annotations: AdminAnnotations;
}
/** Only explicit, sanitized user-facing failures should use this class.
 * Raw SDK/DB/network exceptions are converted to a generic error by transport. */
export class AdminToolError extends Error {}
export function adminTool<S extends z.ZodRawShape>(name: string, scope: AdminScope, description: string, shape: S,
    handler: (args: z.output<z.ZodObject<S>>, ctx: AdminToolContext) => unknown | Promise<unknown>, annotations: AdminAnnotations = {}): AdminTool {
  const schema = z.object(shape).strict();
  return { name, scope, description, schema: schema as z.ZodObject<z.ZodRawShape>,
    run: async (args, ctx) => handler(schema.parse(args), ctx),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false, ...annotations },
  };
}
