import type { FC } from "hono/jsx";
import { Layout } from "./layout";
import type { InventoryDetail, InventoryProviderView, modelInventoryView } from "../piai/modelInventory";
import packageInfo from "../../package.json";

interface MaintenanceProps {
  totalRequests: number;
  oldestRequestDate: string | null;
  dbSizeBytes: number;
  retentionDays: number | null;
  softPurgeEnabled: boolean;
  requestCountsByThreshold: { days: number; count: number }[];
  revokedKeyCountsByThreshold: { days: number; count: number }[];
  inventory?: Awaited<ReturnType<typeof modelInventoryView>>;
  inventoryError?: string;
  success?: string;
  error?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

const STYLE = `
  .maint-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1.1rem; margin-bottom: 2rem; }
  .maint-card { background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 1.25rem 1.4rem; }
  .maint-card h3 { margin: 0 0 0.9rem; color: var(--fg); font-size: 0.95rem; }
  .maint-card p.hint { margin: 0.5rem 0 0.9rem; color: var(--fg-muted); font-size: 0.8rem; line-height: 1.5; }
  .maint-row { display: flex; gap: 0.6rem; align-items: center; flex-wrap: wrap; }
  .maint-row select { flex: 1; min-width: 200px; }
  .maint-card form + form { margin-top: 0.9rem; }
  .maint-check { display: flex; align-items: center; gap: 0.45rem; font-size: 0.8rem; color: var(--fg-muted); cursor: pointer; width: 100%; margin-top: 0.5rem; }
  .maint-check input { accent-color: var(--accent); margin: 0; }
  .inventory-section { margin: 1.5rem 0 2rem; }
  .inventory-section .table-card { overflow-x: auto; }
  .inventory-section td { vertical-align: top; }
  .inventory-section .inventory-actions { display: flex; flex-wrap: wrap; gap: .55rem; margin-bottom: .85rem; }
  .inventory-section .inventory-actions form { margin: 0; }
  .inventory-section .inventory-detail { margin-top: 1.1rem; }
  .inventory-section .inventory-detail td { overflow-wrap: anywhere; max-width: 24rem; }
  .inventory-section .inventory-time { white-space: nowrap; }
  .inventory-section .inventory-note { max-width: 52rem; }
`;

const SCRIPT = `
(function () {
  if (document.getElementById("inventory-refreshing") && window.location.hash === "#model-inventory") {
    setTimeout(function () { window.location.reload(); }, 1800);
  }
  document.querySelectorAll("form.purge-form").forEach(function (form) {
    form.addEventListener("submit", function (e) {
      var select = form.querySelector("select[name=scope]");
      var label = select.options[select.selectedIndex].textContent;
      var softCheckbox = form.querySelector('input[name="soft"]');
      var soft = !!(softCheckbox && softCheckbox.checked);
      var prefix = soft
        ? form.getAttribute("data-confirm-prefix-soft") || "Clear stored bodies for"
        : form.getAttribute("data-confirm-prefix") || "Purge";
      if (!window.confirm(prefix + ": " + label + "?\\n\\nThis cannot be undone.")) {
        e.preventDefault();
      }
    });
  });
})();
`;

function scopeLabel(scope: InventoryProviderView["scope"]): string {
  return scope === "official" ? "Official API" : scope === "openai-subscription" ? "ChatGPT account API" : scope === "sdk-bundled" ? "SDK only" : scope === "custom" ? "Custom endpoint" : "—";
}

function inventoryUrl(provider: string, page = 1, query = ""): string {
  const params = new URLSearchParams({ inventory: provider, page: String(page) });
  if (query) params.set("q", query);
  return `/admin/maintenance?${params}#model-inventory`;
}

const ModelInventory: FC<Awaited<ReturnType<typeof modelInventoryView>>> = ({ providers, detail, refreshing, pricing }) => (
  <section id="model-inventory" class="inventory-section maint-card">
    <h3>Provider model inventory</h3>
    {refreshing && <p id="inventory-refreshing" class="hint" role="status">Refreshing providers. This page checks progress automatically when opened from the refresh action.</p>}
    <p class="hint inventory-note">Refresh the documented model-list API for configured providers. The gateway offers only compatible IDs from a verified listing for the same credential. A failed refresh keeps the last successful set. This is a read-only catalog request, not an inference test, and does not change aliases, API-key grants or provider credentials; a target no longer listed by its provider may no longer be offered. SDK {packageInfo.dependencies["@earendil-works/pi-ai"]}.</p>
    <p class="hint inventory-note">Eligible Sign in with ChatGPT credentials use the official account catalog. Legacy ChatGPT and Claude subscription token modes without a verified listing: the bundled SDK catalog is shown; availability for your account is not verified. Custom endpoint inventory is advisory and does not overwrite your manually selected models or reasoning levels. Newly listed IDs without supported metadata remain catalog-only.</p>
    <div class="inventory-actions">
      <form method="post" action="/admin/maintenance/refresh-models">
        <input type="hidden" name="provider" value="*" />
        <button type="submit" disabled={!providers.some((p) => p.configured)}>Refresh all providers</button>
      </form>
      <form method="post" action="/admin/maintenance/refresh-pricing">
        <button type="submit">Refresh public catalog and rates</button>
      </form>
      <a href="/admin/models">Open gateway models →</a>
    </div>
    <p class="hint">Models.dev public catalog: {pricing.status}. Last successful fetch: {pricing.fetchedAt ?? "—"}. Rates are USD per million tokens, reference only for subscriptions (not charges). Never used to establish account entitlement or recalculate historical usage.</p>
    <div class="table-card">
      <table>
        <thead><tr><th>Provider</th><th>Status / source</th><th>Inventory</th><th>Last refresh</th><th>Action</th></tr></thead>
        <tbody>
          {providers.map((provider) => (
            <tr>
              <td><strong>{provider.name}</strong><br/><span class="mono muted">{provider.id}</span></td>
              <td>
                <span class={`pill ${provider.status === "ready" ? "" : "pill-muted"}`}>{provider.status}</span> <span class="muted">{scopeLabel(provider.scope)}</span>
                <p class="hint">{provider.message}</p>
              </td>
              <td>{provider.listed} listed<br/>{provider.offered} offered by gateway<br/>{provider.catalogOnly} catalog-only / not offered</td>
              <td class="inventory-time"><span class="muted">Last attempt</span><br/>{provider.lastAttempt ?? "—"}<br/><span class="muted">Last good</span><br/>{provider.lastSuccess ?? "—"}</td>
              <td>
                <form method="post" action="/admin/maintenance/refresh-models"><input type="hidden" name="provider" value={provider.id} /><button type="submit" disabled={!provider.configured || provider.status === "refreshing"}>Refresh</button></form>
                <a href={inventoryUrl(provider.id)}>View models →</a>
              </td>
            </tr>
          ))}
          {!providers.length && <tr><td colspan={5} class="muted">No providers configured</td></tr>}
        </tbody>
      </table>
    </div>
    {detail && <div class="inventory-detail">
      <h3>Inventory: {detail.provider}</h3>
      <form method="get" action="/admin/maintenance" class="maint-row">
        <input type="hidden" name="inventory" value={detail.provider} />
        <input name="q" value={detail.query} placeholder="Search model ID, name or status" style="min-width: 220px;" />
        <button type="submit">Search</button>
        <a href="/admin/maintenance#model-inventory">Close details</a>
      </form>
      <p class="hint">{detail.filtered} of {detail.total} models · Page {detail.page} of {detail.pages}</p>
      <div class="table-card">
        <table>
          <thead><tr><th>Model ID</th><th>Name</th><th>Availability</th><th>Public rates ($/1M)</th></tr></thead>
          <tbody>{detail.models.map((model) => <tr><td class="mono">{model.id}</td><td>{model.name}</td><td>{model.status}</td><td>{model.price ? <>{model.price.applicability === "reference-only" ? "API reference (subscription)" : "API list price"}<br/>Input ${model.price.rate.input} / output ${model.price.rate.output}<br/>Cache read {model.price.rate.cacheRead ?? "—"}, write {model.price.rate.cacheWrite ?? "—"}<br/><span class="muted">models.dev · {model.price.fetchedAt}</span></> : "—"}</td></tr>)}
            {!detail.models.length && <tr><td colspan={4} class="muted">No matching models</td></tr>}
          </tbody>
        </table>
      </div>
      <div class="maint-row" style="margin-top: .6rem;">
        {detail.page > 1 && <a href={inventoryUrl(detail.provider, detail.page - 1, detail.query)}>← Previous</a>}
        {detail.page < detail.pages && <a href={inventoryUrl(detail.provider, detail.page + 1, detail.query)}>Next →</a>}
      </div>
    </div>}
  </section>
);

export const Maintenance: FC<MaintenanceProps> = ({
  totalRequests,
  oldestRequestDate,
  dbSizeBytes,
  retentionDays,
  softPurgeEnabled,
  requestCountsByThreshold,
  revokedKeyCountsByThreshold,
  inventory,
  inventoryError,
  success,
  error,
}) => {
  return (
    <Layout title="Maintenance" subtitle="Refresh provider model inventories and keep the gateway's own storage in check.">
      <style dangerouslySetInnerHTML={{ __html: STYLE }}></style>

      {error && <div class="banner error">{error}</div>}
      {success && <div class="banner success">{success}</div>}

      {inventoryError && <div class="banner error">{inventoryError}</div>}
      {inventory && <ModelInventory {...inventory} />}

      <div class="stat-row">
        <div class="stat-card">
          <div class="label">Request log rows</div>
          <div class="value">{totalRequests}</div>
        </div>
        <div class="stat-card">
          <div class="label">Oldest log entry</div>
          <div class="value" style="font-size: 1.05rem;">
            {oldestRequestDate ?? "—"}
          </div>
        </div>
        <div class="stat-card">
          <div class="label">Database size on disk</div>
          <div class="value">{formatBytes(dbSizeBytes)}</div>
        </div>
      </div>

      <div class="maint-grid">
        <div class="maint-card">
          <h3>Automatic purge</h3>
          <p class="hint">
            {retentionDays
              ? `Currently enabled — hourly job ${softPurgeEnabled ? "clears bodies on" : "deletes"} request logs older than ${retentionDays} day(s).`
              : "Currently disabled — request logs are kept forever until purged manually."}
          </p>
          <form method="post" action="/admin/maintenance/retention" class="maint-row">
            <input type="number" name="retentionDays" min="1" step="1" placeholder="Days (empty = disabled)" value={retentionDays ?? ""} style="flex: 1; min-width: 160px;" />
            <button type="submit">Save</button>
            <label class="maint-check">
              <input type="checkbox" name="soft" checked={softPurgeEnabled} />
              Soft purge — only clear request/response bodies, keep the row for stats
            </label>
          </form>
        </div>

        <div class="maint-card">
          <h3>Purge request logs now</h3>
          <p class="hint">Deletes matching rows immediately. Run "Vacuum" afterwards to actually shrink the database file.</p>
          <form
            method="post"
            action="/admin/maintenance/purge-requests"
            class="purge-form maint-row"
            data-confirm-prefix="Delete request logs"
            data-confirm-prefix-soft="Clear stored bodies on request logs"
          >
            <select name="scope">
              {requestCountsByThreshold.map(({ days, count }) => (
                <option value={String(days)}>
                  Older than {days} days ({count} rows)
                </option>
              ))}
              <option value="all">All requests ({totalRequests} rows)</option>
            </select>
            <button type="submit" class="danger">
              Purge
            </button>
            <label class="maint-check">
              <input type="checkbox" name="soft" />
              Soft purge — only clear request/response bodies, keep the row for stats
            </label>
          </form>
        </div>

        <div class="maint-card">
          <h3>Purge revoked API keys</h3>
          <p class="hint">Revoking a key keeps it around for the audit trail. Old revoked keys can be deleted once you no longer need that history.</p>
          <form method="post" action="/admin/maintenance/purge-revoked-keys" class="purge-form maint-row" data-confirm-prefix="Delete revoked API keys">
            <select name="scope">
              {revokedKeyCountsByThreshold.map(({ days, count }) => (
                <option value={String(days)}>
                  Revoked more than {days} days ago ({count})
                </option>
              ))}
              <option value="all">All revoked keys</option>
            </select>
            <button type="submit" class="danger">
              Purge
            </button>
          </form>
        </div>

        <div class="maint-card">
          <h3>Reclaim disk space</h3>
          <p class="hint">SQLite doesn't shrink its file automatically after deletes. Vacuum rewrites the database file, freeing that space back to disk. Can take a moment on a large database.</p>
          <form method="post" action="/admin/maintenance/vacuum">
            <button type="submit">Vacuum database</button>
          </form>
        </div>

        <div class="maint-card">
          <h3>Export before you purge</h3>
          <p class="hint">
            Downloads the full request log (metadata only — model, tokens, latency, status; not the request/response bodies) as CSV, so you
            keep the numbers even after purging.
          </p>
          <a href="/admin/maintenance/export.csv" download>
            Download CSV →
          </a>
        </div>
      </div>

      <script dangerouslySetInnerHTML={{ __html: SCRIPT }}></script>
    </Layout>
  );
};
