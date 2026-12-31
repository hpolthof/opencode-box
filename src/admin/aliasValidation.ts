import type { ModelSummary } from "../catalog";
import type { ModelAliasRecord, ModelAliasTarget } from "../types";

/** Shared by the web alias editor and management MCP. An exact stored target
 * may be retained while its provider is unavailable, but new targets must
 * resolve to a catalog model with the requested reasoning variant. */
export function validateAliasTargets(
  rows: { model: string; variant: string }[],
  models: ModelSummary[],
  existing?: ModelAliasRecord
): { error: string } | { targets: ModelAliasTarget[] } {
  if (rows.length === 0) return { error: "Add at least one target model" };
  const targets: ModelAliasTarget[] = [];
  for (const row of rows) {
    const matched = models.find((m) => m.id === row.model);
    if (matched) {
      if (!row.variant || !matched.variants?.includes(row.variant)) return { error: `Choose a valid variant for "${row.model}"` };
      targets.push({ providerID: matched.providerID, modelID: matched.modelID, variant: row.variant });
      continue;
    }
    const kept = existing?.targets.find((t) => `${t.providerID}/${t.modelID}` === row.model && t.variant === row.variant);
    if (!kept) return { error: `Choose a model that has reasoning variants available (target ${targets.length + 1})` };
    targets.push(kept);
  }
  return { targets };
}
