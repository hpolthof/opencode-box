import type { FC } from "hono/jsx";
import { Layout } from "./layout";
import { ADMIN_SCOPE_GROUPS, SAFE_READ_SCOPES } from "../mcp/adminTool";
import { DEFAULT_EXPIRY_DAYS, MAX_EXPIRY_DAYS, REQUEST_LIMIT, type ManagementToken } from "../db/managementTokens";

interface Props { tokens:ManagementToken[]; csrf:string; issued?:{token:ManagementToken;secret:string}; error?:string }
const STYLE=`
.management-modal { color:var(--fg); background:var(--bg-elevated); border:1px solid var(--border-strong); border-radius:var(--radius-lg); padding:1.35rem; max-width:min(760px,94vw); max-height:90vh; overflow:auto; width:100%; }
.management-modal::backdrop {background:rgba(0,0,0,.7)}
.management-modal h2 {margin-top:0}
.management-modal label {display:flex; flex-direction:column; gap:.3rem; margin:.6rem 0}
.management-modal label.check {display:flex;flex-direction:row;align-items:flex-start;font-size:.86rem}
.management-modal input[type=checkbox] {margin-top:.25rem;accent-color:var(--accent)}
.management-modal fieldset {border:1px solid var(--border);border-radius:8px;margin:.8rem 0;padding:.65rem .85rem}
.management-modal legend {font-weight:600;margin:0 .2rem}
.management-actions {display:flex;gap:.45rem;flex-wrap:wrap;align-items:center;margin:.75rem 0}
.management-modal .permission-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:.5rem}
.management-modal .permission-grid fieldset {min-width:0}
.management-modal .scope-group-button {font-size:.77rem;padding:.3rem .5rem}
.token-secret {display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.token-secret input {flex:1;min-width:14rem;font-family:var(--font-mono)}
.management-token-table td {max-width:28rem;overflow-wrap:anywhere}
.management-token-table .scopes {display:flex;gap:.25rem;flex-wrap:wrap}
`;
const SCRIPT=`
(function(){
 var dialog=document.getElementById("management-token-modal");
 var open=document.getElementById("new-management-token");
 if(dialog && open) open.addEventListener("click",function(){dialog.showModal()});
 if(dialog) {
   var close=document.getElementById("close-management-token");
   close.addEventListener("click",function(){dialog.close()});
   var validity=document.getElementById("management-validity-days");
   var unlimited=document.getElementById("management-unlimited");
   function syncValidity(){validity.disabled=unlimited.checked;validity.required=!unlimited.checked}
   unlimited.addEventListener("change",syncValidity);syncValidity();
   Array.from(dialog.querySelectorAll("button[data-select]")).forEach(function(button){
     button.addEventListener("click",function(){
       var action=button.getAttribute("data-select");
       var roots=action==="group" ? button.closest("fieldset").querySelectorAll('input[name="scopes"]') : dialog.querySelectorAll('input[name="scopes"]');
       var boxes=Array.from(roots);
       var target=action==="group" ? boxes.some(function(b){return !b.checked}) : action==="all";
       boxes.forEach(function(box){box.checked=action==="read" ? box.dataset.safe==="true" : target});
     })
   });
 }
 var endpoint=document.getElementById("management-mcp-endpoint");
 if(endpoint) endpoint.textContent=window.location.origin+"/mcp/admin";
 var secret=document.getElementById("issued-management-secret"),copy=document.getElementById("copy-management-secret");
 if(secret&&copy) copy.addEventListener("click",async function(){
  try{await navigator.clipboard.writeText(secret.value);copy.textContent="Copied"}catch{secret.focus();secret.select()}
 });
 window.addEventListener("pageshow",function(event){if(event.persisted&&secret){secret.value="";secret.disabled=true;copy.disabled=true}});
 Array.from(document.querySelectorAll(".revoke-management-token")).forEach(function(form){form.addEventListener("submit",function(event){if(!window.confirm("Revoke this management token permanently?"))event.preventDefault()})});
})();
`;
function tokenStatus(t:ManagementToken) {return t.revokedAt?"Revoked":t.expiresAt&&Date.parse(t.expiresAt)<=Date.now()?"Expired":"Active"}
export const ManagementTokens:FC<Props>=({tokens,csrf,issued,error})=>(
 <Layout title="Management MCP" subtitle="Independent, scoped administrative connections.">
   <style dangerouslySetInnerHTML={{__html:STYLE}}/>
   {error&&<div class="banner error" role="alert">{error}</div>}
   {issued&&<div class="banner success">
     <strong>Token created: {issued.token.name}</strong>
     <p>Copy this token now. It cannot be recovered or displayed again.</p>
     <div class="token-secret"><input id="issued-management-secret" readOnly value={issued.secret} aria-label="New management token"/><button type="button" id="copy-management-secret">Copy token</button></div>
     <p>Use this value with the <code>Authorization: Bearer &lt;token&gt;</code> header. Never put it in a URL.</p>
   </div>}
   <div class="instructions">MCP endpoint: <code id="management-mcp-endpoint">/mcp/admin</code><br/>Transport: Streamable HTTP (JSON, stateless)<br/>Authentication: Authorization: Bearer &lt;management token&gt;<br/>Requests: {REQUEST_LIMIT} per minute per token. This does not grant model inference or existing gateway request-log MCP access.</div>
   <div class="management-actions"><button type="button" id="new-management-token">Create token</button></div>
   <dialog id="management-token-modal" class="management-modal" aria-labelledby="token-modal-title">
    <h2 id="token-modal-title">Create management token</h2>
    <form method="post" action="/admin/management-tokens">
     <input type="hidden" name="csrf" value={csrf}/>
     <label>Name <input name="name" required maxLength={120} placeholder="e.g. MCP Guru"/></label>
     <label>Validity (days) <input type="number" id="management-validity-days" name="days" min={1} max={MAX_EXPIRY_DAYS} value={DEFAULT_EXPIRY_DAYS} required/></label>
     <label class="check"><input type="checkbox" id="management-unlimited" name="unlimited"/> No expiry (revoke manually)</label>
     <p class="muted">Select only the permissions this application needs. No permission is selected by default.</p>
     <div class="management-actions">
       <button type="button" data-select="all">Select all</button>
       <button type="button" data-select="read">Safe read-only</button>
       <button type="button" data-select="none">Deselect all</button>
     </div>
     <div class="permission-grid">
       {ADMIN_SCOPE_GROUPS.map(group=><fieldset><legend>{group.label}</legend><button type="button" data-select="group" class="scope-group-button">Toggle group</button>
         {group.scopes.map(([scope,label])=><label class="check"><input type="checkbox" name="scopes" value={scope} data-safe={String(SAFE_READ_SCOPES.includes(scope))}/><span>{label}{!SAFE_READ_SCOPES.includes(scope)&&<span class="muted"> · elevated</span>}</span></label>)}
       </fieldset>)}
     </div>
     <p class="muted">Raw bodies may include confidential prompts and responses; issuing keys, changing providers and deleting logs require elevated scopes. Grant them only when needed.</p>
     <div class="management-actions"><button type="submit">Create token</button><button type="button" id="close-management-token">Cancel</button></div>
    </form>
   </dialog>
   <div class="table-card"><table class="management-token-table"><thead><tr><th>Name / prefix</th><th>Status</th><th>Permissions</th><th>Created</th><th>Expiry</th><th>Last used</th><th>Action</th></tr></thead>
    <tbody>{tokens.map(t=><tr>
      <td><strong>{t.name}</strong><br/><span class="mono muted">{t.tokenPrefix}…</span></td><td>{tokenStatus(t)}</td>
      <td><div class="scopes">{t.scopes.map(s=><span class="pill pill-muted">{s}</span>)}</div></td>
      <td>{t.createdAt}</td><td>{t.expiresAt??"Unlimited"}</td><td>{t.lastUsedAt??"Never"}</td>
      <td>{!t.revokedAt&&<form method="post" action={`/admin/management-tokens/${t.id}/revoke`} class="revoke-management-token"><input type="hidden" name="csrf" value={csrf}/><button type="submit" class="danger">Revoke</button></form>}</td>
    </tr>)}{tokens.length===0&&<tr><td colspan={7} class="muted">No management tokens yet.</td></tr>}</tbody>
   </table></div>
   <script dangerouslySetInnerHTML={{__html:SCRIPT}}/>
 </Layout>
)
