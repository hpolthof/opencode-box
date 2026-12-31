import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { app } from "../src/app";
import { db } from "../src/db/client";
import { createKey } from "../src/db/apiKeys";
import { createManagementToken, listManagementTokens, revokeManagementToken, authenticateManagementToken, REQUEST_LIMIT } from "../src/db/managementTokens";
import { ADMIN_SCOPES } from "../src/mcp/adminTool";
import { ADMIN_SESSION_COOKIE, signSession } from "../src/auth/adminSession";
const ids:number[]=[];
const keyIds:number[]=[];
const issue=(scopes:unknown,days:number|null=90,now=Date.now())=>{const result=createManagementToken("Test management",scopes,days,now);ids.push(result.token.id);return result};
function rpc(secret:string|null,method:string,params?:unknown,path="/mcp/admin",extra:Record<string,string>={}){
 return app.request(path,{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",...(secret?{Authorization:"Bearer "+secret}:{}),...extra},body:JSON.stringify({jsonrpc:"2.0",id:1,method,...(params===undefined?{}:{params})})});
}
async function result(secret:string,name:string,args:unknown={}){
 const response=await rpc(secret,"tools/call",{name,arguments:args});
 expect(response.status).toBe(200);
 expect(response.headers.get("cache-control")).toBe("no-store");
 return (await response.json() as any).result;
}
afterEach(()=>{
 for(const id of ids.splice(0))db.query("DELETE FROM management_mcp_tokens WHERE id=?").run(id);
 for(const id of keyIds.splice(0))db.query("DELETE FROM api_keys WHERE id=?").run(id);
});
describe("management MCP transport and permissions",()=>{
 test("strictly separates admin bearer, existing gateway bearer, web session and URL credentials",async()=>{
  const token=issue(["providers:read"]);
  const gateway=createKey("management-separation-fixture");keyIds.push(gateway.record.id);
  for(const secret of [null,"unknown",gateway.rawKey])expect((await rpc(secret,"tools/list")).status).toBe(401);
  expect((await rpc(null,"tools/list",undefined,"/mcp/admin",{Cookie:ADMIN_SESSION_COOKIE+"="+signSession()})).status).toBe(401);
  expect((await rpc(null,"tools/list",undefined,"/mcp/admin?token="+token.secret)).status).toBe(400);
  expect((await rpc(null,"tools/list",undefined,"/mcp/admin/"+token.secret)).status).not.toBe(200);
  expect((await rpc(token.secret,"tools/list",undefined,"/mcp")).status).toBe(401);
  expect((await app.request("/v1/models",{headers:{Authorization:"Bearer "+token.secret}})).status).toBe(401);
  expect((await app.request("/admin/management-tokens",{headers:{Authorization:"Bearer "+token.secret}})).status).toBe(302);
  expect((await rpc(token.secret,"tools/list",undefined,"/mcp/admin",{Origin:"https://evil.example"})).status).toBe(403);
  expect((await app.request("/mcp/admin",{method:"GET",headers:{Authorization:"Bearer "+token.secret}})).status).toBe(405);
  expect((await rpc(gateway.rawKey,"tools/list",undefined,"/mcp")).status).toBe(200);
 });
 test("official SDK initializes, lists only permitted tools and refuses forged scope calls",async()=>{
  const token=issue(["providers:read"]);
  const client=new Client({name:"management-test",version:"1.0.0"});
  const transport=new StreamableHTTPClientTransport(new URL("http://localhost/mcp/admin"),{
    requestInit:{headers:{Authorization:"Bearer "+token.secret}},
    fetch:(input,init)=>Promise.resolve(app.fetch(new Request(input.toString(),init))),
  });
  try {
   await client.connect(transport);
   const {tools}=await client.listTools();
   expect(tools.map(t=>t.name)).toEqual(["list_providers"]);
   expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
   const listed=await client.callTool({name:"list_providers",arguments:{}});
   expect(listed.structuredContent).toHaveProperty("providers");
   const denied=await result(token.secret,"create_custom_provider",{providerId:"forged"});
   expect(denied.isError).toBe(true);
   expect((await result(token.secret,"list_providers",{unexpected:"value"})).isError).toBe(true);
   revokeManagementToken(token.token.id);
   expect((await rpc(token.secret,"tools/list")).status).toBe(401);
  } finally {await client.close();}
 });
 test("all scoped tools are discoverable; body/issue/purge permission stays independent",async()=>{
  const all=issue([...ADMIN_SCOPES]);
  const response=await rpc(all.secret,"tools/list");
  const names=((await response.json() as any).result.tools as any[]).map(t=>t.name);
  expect(names.length).toBeGreaterThan(30);
  expect(names).toContain("get_request_log_body");
  expect(names).toContain("create_api_key");
  expect(names).toContain("purge_requests");
  for (const [scope,name] of [["logs:read","get_request_log_body"],["keys:write","create_api_key"],["maintenance:read","purge_requests"]] as const){
    const t=issue([scope]);expect((await result(t.secret,name,{})).isError).toBe(true);
  }
  expect(JSON.stringify(listManagementTokens())).not.toContain(all.secret);
  expect(db.query<{token_hash:string},[number]>("SELECT token_hash FROM management_mcp_tokens WHERE id=?").get(all.token.id)?.token_hash).not.toBe(all.secret);
 });
 test("supports named default, short, long, expired, individually revoked and unlimited tokens",async()=>{
  const now=Date.now();
  const expired=issue(["models:read"],1,now-86_400_000);
  expect((await rpc(expired.secret,"tools/list")).status).toBe(401);
  const a=issue(["models:read"],1,now), b=issue(["models:read"],365,now), c=issue(["models:read"],null,now);
  expect(a.token.expiresAt).toBe(new Date(now+86_400_000).toISOString());
  expect(b.token.expiresAt).toBe(new Date(now+365*86_400_000).toISOString());
  expect(c.token.expiresAt).toBeNull();
  revokeManagementToken(a.token.id);
  expect((await rpc(a.secret,"tools/list")).status).toBe(401);
  expect((await rpc(b.secret,"tools/list")).status).toBe(200);
  expect((await rpc(c.secret,"tools/list")).status).toBe(200);
  expect(()=>createManagementToken("bad",["models:read","unknown"])).toThrow();
  expect(()=>createManagementToken("empty",[])).toThrow();
 });
 test("quota shared across tools, renews next minute; forbids batches and oversized JSON",async()=>{
  const token=issue(["providers:read"]);
  const now=Date.now(),window=Math.floor(now/60_000);
  db.query("UPDATE management_mcp_tokens SET rate_window=?,rate_count=? WHERE id=?").run(window,REQUEST_LIMIT-1,token.token.id);
  expect(authenticateManagementToken(token.secret,now).status).toBe("ok");
  const limited=await rpc(token.secret,"tools/list");
  if(Math.floor(Date.now()/60_000)===window){expect(limited.status).toBe(429);expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);}
  expect(authenticateManagementToken(token.secret,now+60_000).status).toBe("ok");
  const separate=issue(["providers:read"]);
  const headers={"Content-Type":"application/json",Accept:"application/json, text/event-stream",Authorization:"Bearer "+separate.secret};
  expect((await app.request("/mcp/admin",{method:"POST",headers,body:JSON.stringify([{jsonrpc:"2.0",id:1,method:"tools/list"}])})).status).toBe(400);
  expect((await app.request("/mcp/admin",{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"list_providers",arguments:{huge:"x".repeat(132_000)}}})})).status).toBe(413);
 });
});
describe("management token administration UI",()=>{
 test("protected modal, CSRF, explicit permissions, one-time secret and revoke",async()=>{
  expect((await app.request("/admin/management-tokens")).status).toBe(302);
  const cookie=ADMIN_SESSION_COOKIE+"="+signSession();
  const headers={Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"};
  const page=await app.request("/admin/management-tokens",{headers});
  const html=await page.text();
  expect(html).toContain("management-token-modal");
  expect(html).toContain("Select all");
  expect(html).toContain("Safe read-only");
  expect(html).toContain("No expiry");
  expect(html).toContain('value="90"');
  const csrf=html.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
  expect(csrf).toBeDefined();
  const post=(params:Record<string,string>)=>app.request("/admin/management-tokens",{method:"POST",headers,body:new URLSearchParams(params)});
  expect((await post({name:"fixture",days:"90",scopes:"models:read"})).status).toBe(403);
  expect((await post({csrf:csrf!,name:"fixture",days:"90"})).status).toBe(400);
  const response=await post({csrf:csrf!,name:"fixture",days:"30",scopes:"models:read"});
  expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("no-store");
  const issued=await response.text();
  const secret=issued.match(/ocm_[A-Za-z0-9_-]{43}/)?.[0];
  expect(secret).toBeDefined();
  const token=listManagementTokens().find(t=>t.name==="fixture")!;ids.push(token.id);
  expect((await (await app.request("/admin/management-tokens",{headers})).text())).not.toContain(secret!);
  expect((await rpc(secret!,"tools/list")).status).toBe(200);
  expect((await app.request(`/admin/management-tokens/${token.id}/revoke`,{method:"POST",headers,body:new URLSearchParams({csrf:csrf!})})).status).toBe(303);
  expect((await rpc(secret!,"tools/list")).status).toBe(401);
 });
});
