import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { version } from "../../package.json";
import { authenticateManagementToken, hasActiveManagementScope, type ManagementToken } from "../db/managementTokens";
import { AdminToolError, type AdminTool } from "../mcp/adminTool";
import { adminAccessTools } from "../mcp/adminAccess";
import { adminProviderTools } from "../mcp/adminProviders";
import { adminMonitoringTools } from "../mcp/adminMonitoring";

const tools: readonly AdminTool[] = [...adminAccessTools, ...adminProviderTools, ...adminMonitoringTools];
if (new Set(tools.map(t=>t.name)).size !== tools.length) throw new Error("Duplicate management MCP tool");
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const HEADERS = { "cache-control":"no-store", "referrer-policy":"no-referrer", "x-content-type-options":"nosniff" };
function errorResult(message:string) {
  return { isError:true, content:[{type:"text" as const,text:message}] };
}
function createServer(token: ManagementToken) {
  const server = new McpServer({name:"opencode-box-management",version});
  // Scope-filter the registry, not merely the listing. Every execution repeats
  // the active-token check (including after a concurrent revoke/expiry).
  for (const tool of tools) {
    if (!token.scopes.includes(tool.scope)) continue;
    server.registerTool(tool.name, {
      description:tool.description, inputSchema:tool.schema, annotations:tool.annotations,
    }, async (args) => {
      if (!hasActiveManagementScope(token.id,tool.scope)) return errorResult("Action unavailable.");
      try {
        const data = await tool.run(args,{tokenId:token.id});
        if (!data || typeof data !== "object" || Array.isArray(data)) return errorResult("Could not complete the action.");
        const json = JSON.stringify(data);
        if (Buffer.byteLength(json) > MAX_RESULT_BYTES) return errorResult("Result too large. Use a smaller page or filter.");
        // Never log arguments, result bodies, exceptions with credentials, or
        // raw newly-issued gateway keys. They are returned to this client only.
        return {content:[{type:"text" as const,text:json}],structuredContent:data as Record<string,unknown>};
      } catch (error) {
        return errorResult(error instanceof AdminToolError ? error.message : "Could not complete the action. Check input, permissions or current configuration.");
      }
    });
  }
  return server;
}

// Read only a bounded single JSON-RPC message. Reject batch envelopes, so
// each authenticated request consumes exactly one unit of the token quota.
async function readMessage(req:Request):Promise<{value:unknown}|{error:400|413}> {
  const length = req.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length)>MAX_REQUEST_BYTES)) return {error:413};
  const reader=req.body?.getReader();
  if (!reader) return {error:400};
  let size=0, text="";
  const decode=new TextDecoder("utf-8",{fatal:true});
  try {
    for (;;) {
      const chunk=await reader.read();
      if (chunk.done) break;
      size+=chunk.value.byteLength;
      if (size>MAX_REQUEST_BYTES) { void reader.cancel().catch(()=>{}); return {error:413}; }
      text+=decode.decode(chunk.value,{stream:true});
    }
    text+=decode.decode();
    const value=JSON.parse(text);
    if (!value || typeof value!=="object" || Array.isArray(value)) return {error:400};
    return {value};
  } catch { return {error:400}; }
  finally { reader.releaseLock(); }
}

export const adminMcpRouter=new Hono<{Variables:{token:ManagementToken}}>();
adminMcpRouter.use("*",async(c,next)=>{
  // Bearer-only. No query credentials, cookies, regular API keys or web login.
  for (const [k,v] of Object.entries(HEADERS)) c.header(k,v);
  const url=new URL(c.req.url);
  const origin=c.req.header("origin");
  if (origin && origin!==url.origin) return c.json({error:"Invalid Origin"},403);
  if (url.search) return c.json({error:"Query parameters are not accepted."},400);
  const match=/^Bearer (ocm_[A-Za-z0-9_-]{43})$/i.exec(c.req.header("authorization")??"");
  const auth=match ? authenticateManagementToken(match[1]!) : {status:"unauthorized" as const};
  if (auth.status==="limited") { c.header("Retry-After",String(auth.retryAfter)); return c.json({error:"Rate limit exceeded."},429); }
  if (auth.status!=="ok") { c.header("WWW-Authenticate","Bearer"); return c.json({error:"Invalid management token."},401); }
  c.set("token",auth.token);
  await next();
  for (const [k,v] of Object.entries(HEADERS)) c.header(k,v);
});
adminMcpRouter.post("/",async(c)=>{
  const body=await readMessage(c.req.raw);
  if ("error" in body) return c.json({jsonrpc:"2.0",id:null,error:{code:body.error===413?-32600:-32700,message:body.error===413?"Request too large":"Expected a single JSON-RPC message"}},body.error);
  const server=createServer(c.get("token"));
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw,{parsedBody:body.value});
  } catch { return c.json({jsonrpc:"2.0",id:null,error:{code:-32603,message:"Management request failed."}},500); }
  finally { await server.close(); }
});
adminMcpRouter.all("/",c=>{c.header("Allow","POST");return c.json({error:"Method not allowed"},405)});
