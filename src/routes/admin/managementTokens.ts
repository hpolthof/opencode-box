import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { ADMIN_SESSION_COOKIE } from "../../auth/adminSession";
import { CONFIG } from "../../config";
import { createManagementToken, listManagementTokens, revokeManagementToken, MAX_EXPIRY_DAYS } from "../../db/managementTokens";
import { ManagementTokens } from "../../views/managementTokens";

const router=new Hono();
function csrf(c:Context):string {
  return createHmac("sha256",CONFIG.adminSessionSecret).update("management-token-form\0").update(getCookie(c,ADMIN_SESSION_COOKIE)??"").digest("hex");
}
function checkCsrf(c:Context,value:unknown):boolean {
  return typeof value==="string"&&/^[0-9a-f]{64}$/.test(value)&&timingSafeEqual(Buffer.from(value),Buffer.from(csrf(c)));
}
function render(c:Context, error?:string, issued?:ReturnType<typeof createManagementToken>, status:200|400|403=200) {
  c.header("Cache-Control","no-store");c.header("Referrer-Policy","no-referrer");
  return c.html(ManagementTokens({tokens:listManagementTokens(),csrf:csrf(c),error,issued}) as string,status);
}
router.get("/management-tokens",c=>render(c));
router.post("/management-tokens",async c=>{
  const body=await c.req.parseBody({all:true});
  if (!checkCsrf(c,body.csrf)) return render(c,"Invalid form. Reload and try again.",undefined,403);
  const scopes=typeof body.scopes==="string"?[body.scopes]:body.scopes;
  const rawDays=body.days;
  const days=body.unlimited==="on"?null:typeof rawDays==="string"&&/^\d+$/.test(rawDays)?Number(rawDays):NaN;
  if (days!==null&&(!Number.isInteger(days)||days<1||days>MAX_EXPIRY_DAYS)) return render(c,"Choose a validity in days or explicitly select unlimited.",undefined,400);
  if (typeof body.name!=="string") return render(c,"Enter a token name.",undefined,400);
  let issued;
  try {issued=createManagementToken(body.name,scopes,days);}
  catch {return render(c,"Could not create token. Check its name, validity and selected permissions.",undefined,400);}
  return render(c,undefined,issued);
});
router.post("/management-tokens/:id/revoke",async c=>{
  const body=await c.req.parseBody();
  if (!checkCsrf(c,body.csrf)) return render(c,"Invalid form. Reload and try again.",undefined,403);
  const id=Number(c.req.param("id"));
  if (!Number.isSafeInteger(id)||id<1) return render(c,"Invalid token.",undefined,400);
  revokeManagementToken(id);
  c.header("Cache-Control","no-store");
  return c.redirect("/admin/management-tokens",303);
});
export const managementTokensRouter=router;
