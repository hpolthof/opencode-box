import { describe, expect, test } from "bun:test";
import { db } from "../src/db/client";
import { createKey, revokeKey } from "../src/db/apiKeys";
import { insertRequestLog, countRequestsOlderThan } from "../src/db/requests";
import { listLogMetadata, getLogMetadata, getLogChunk, getUsageSummary, getGroupedUsage, exportLogMetadata } from "../src/db/requestMonitoring";
import { previewPurge, confirmPurge, previewRetention, confirmRetention, maintenanceStats, previewVacuum, confirmVacuum, updateRetention } from "../src/db/adminMaintenance";
import { startActiveRequest, finishActiveRequest } from "../src/activeRequests";

// Own temporary rows only. Destructive tests run in an isolated test database
// and use rolled-back transactions so other suites' fixtures stay intact.
function isolated(run: () => void) {
  try {
    db.transaction(() => { run(); throw rollback; })();
  } catch (error) { if (error !== rollback) throw error; }
}
const rollback = Symbol("test rollback");
function seed(key: number | null, model: string, app: string, time: string, status: "ok"|"error" = "ok") {
  insertRequestLog({ apiKeyId:key, appName:app, model, variant:"low", alias:null, notes:"private-note", stream:false,
    status, httpStatus:status==="ok"?200:502, promptTokens:1_000_000,completionTokens:1_000_000,totalTokens:2_000_000,
    reasoningTokens:500,cacheReadTokens:0,cacheWriteTokens:0,latencyMs:100,errorMessage:"provider-secret",
    requestBody:"raw-secret-abcdef",responseBody:"raw-response-secret" });
  const id = db.query<{ id:number },[]>("SELECT last_insert_rowid() AS id").get()!.id;
  db.query("UPDATE requests SET created_at=? WHERE id=?").run(time,id);
  return id;
}

describe("management monitoring and maintenance", () => {
  test("period and group counts use actual rows, retain orphans, and never leak body data in metadata/CSV", () => isolated(() => {
    const key = createKey("monitor-test").record.id;
    const one = seed(key,"openai/gpt-5.4","=monitor-test","2020-01-02T00:00:00.000Z");
    seed(key,"anthropic/test","=monitor-test","2020-01-03T00:00:00.000Z","error");
    seed(null,"openai/gpt-5.4","=monitor-test","2020-01-03T00:00:00.001Z");
    seed(key,"openai/gpt-5.4","other","2020-01-02T00:00:00.000Z");
    const filters = { appName:"=monitor-test", from:"2020-01-01T00:00:00.000Z",to:"2020-01-03T00:00:00.001Z" };
    const total = getUsageSummary(filters);
    expect(total.requests).toBe(3); expect(total.errors).toBe(1); expect(total.totalTokens).toBe(6_000_000);
    const providers = getGroupedUsage(filters,"provider",{page:1,pageSize:5}).groups;
    expect(providers.map(p=>[p.value,p.requests])).toEqual([["openai",2],["anthropic",1]]);
    const keys = getGroupedUsage(filters,"key",{page:1,pageSize:5}).groups;
    expect(keys.map(p=>[p.value,p.requests])).toEqual([[String(key),2],["unassigned",1]]);
    const models = getGroupedUsage(filters,"model",{page:1,pageSize:1});
    expect(models.total).toBe(2); expect(models.hasMore).toBe(true);
    expect(getGroupedUsage(filters,"app",{page:1,pageSize:5}).groups[0]!.requests).toBe(3);
    const listed = listLogMetadata({...filters,provider:"openai"},{page:1,pageSize:1});
    expect(listed.total).toBe(2); expect(listed.hasMore).toBe(true);
    const detail = getLogMetadata(one)!;
    expect(detail).toMatchObject({id:one,apiKeyId:key,errorAvailable:true,notesAvailable:true,requestBodyAvailable:true,responseBodyAvailable:true});
    const csv = exportLogMetadata(filters,{page:1,pageSize:2});
    for(const result of [listed,detail,csv]) {
      const json = JSON.stringify(result);
      for(const secret of ["private-note","provider-secret","raw-secret-abcdef","raw-response-secret"]) expect(json).not.toContain(secret);
    }
    expect(csv.csv).toContain("'=monitor-test"); expect(csv.count).toBe(2); expect(csv.hasMore).toBe(true);
    expect(getLogChunk(one,"request",4,6)).toMatchObject({text:"secret",nextOffset:10});
    expect(getLogChunk(one,"error",0,100)?.text).toBe("provider-secret");
    expect(listLogMetadata({appName:"' OR 1=1 --"},{page:1,pageSize:5}).total).toBe(0);
  }));

  test("purge tickets bind actor/action/cutoff and do not include rows arriving after preview; soft keeps stats", () => isolated(() => {
    // All rows in the test DB are rolled back; never run destructive tests on production.
    const key=createKey("purge-monitor").record.id;
    const old=seed(key,"openai/test","purge-monitor","1901-01-01T00:00:00.000Z");
    const before=previewPurge(10,{operation:"purge_requests",days:36500,soft:true});
    expect(before.count).toBeGreaterThanOrEqual(1);
    expect(()=>confirmPurge(11,before.confirmationTicket,"purge_requests")).toThrow();
    expect(()=>confirmPurge(10,before.confirmationTicket,"purge_revoked_keys")).toThrow();
    const later=seed(key,"openai/test","purge-monitor","1901-01-01T00:00:00.000Z");
    expect(confirmPurge(10,before.confirmationTicket,"purge_requests").affected).toBe(before.count);
    expect(getLogMetadata(old)?.requestBodyAvailable).toBe(false);
    expect(getLogMetadata(later)?.requestBodyAvailable).toBe(true);
    expect(getLogChunk(old,"request",0,100)?.text).toBeNull();
    expect(()=>confirmPurge(10,before.confirmationTicket,"purge_requests")).toThrow();
    const stale=previewPurge(10,{operation:"purge_requests",days:36500,soft:false});
    db.query("DELETE FROM requests WHERE id=?").run(old);
    expect(()=>confirmPurge(10,stale.confirmationTicket,"purge_requests")).toThrow("Affected rows changed");
    expect(getLogMetadata(later)).not.toBeNull();
  }));

  test("revoked purge never deletes active keys; historical log loses key ID only",()=>isolated(()=>{
    const key=createKey("revoked-monitor").record.id;
    const active=createKey("active-monitor").record.id;
    revokeKey(key);
    db.query("UPDATE api_keys SET revoked_at=? WHERE id=?").run("1901-01-01T00:00:00.000Z",key);
    const entry=seed(key,"openai/test","revoked-monitor","1901-01-01T00:00:00.000Z");
    const p=previewPurge(10,{operation:"purge_revoked_keys",days:36500});
    confirmPurge(10,p.confirmationTicket,"purge_revoked_keys");
    expect(db.query("SELECT id FROM api_keys WHERE id=?").get(key)).toBeNull();
    expect(db.query("SELECT id FROM api_keys WHERE id=?").get(active)).not.toBeNull();
    expect(getLogMetadata(entry)?.apiKeyId).toBeNull();
  }));

  test("retention uses ISO timestamps on the cutoff day",()=>isolated(()=>{
    const key=createKey("cutoff-monitor").record.id;
    const before=countRequestsOlderThan(30);
    seed(key,"openai/test","cutoff-monitor",new Date(Date.now()-30*86400000-60000).toISOString());
    seed(key,"openai/test","cutoff-monitor",new Date(Date.now()-30*86400000+60000).toISOString());
    expect(countRequestsOlderThan(30)).toBe(before+1);
  }));

  test("retention changes are previewed and atomic; vacuum refuses while active",()=>isolated(()=>{
    updateRetention(30,true);
    const p=previewRetention(20,60,false);
    expect(p.current).toEqual({retentionDays:30,softPurgeEnabled:true});
    expect(()=>confirmRetention(21,p.confirmationTicket)).toThrow();
    expect(confirmRetention(20,p.confirmationTicket)).toEqual({retentionDays:60,softPurgeEnabled:false});
    const stale=previewRetention(20,null,true);
    updateRetention(45,true);
    expect(()=>confirmRetention(20,stale.confirmationTicket)).toThrow("configuration changed");
    expect(maintenanceStats().retentionDays).toBe(45);
    const id=startActiveRequest({endpoint:"/v1/chat/completions",appName:"test",requestedModel:"openai/test",variant:null,alias:null,stream:false,requestBytes:1});
    try {
      const v=previewVacuum(20);
      expect(v.activeRequests).toBeGreaterThan(0);
      expect(()=>confirmVacuum(20,v.confirmationTicket)).toThrow("Requests are active");
    } finally { finishActiveRequest(id); }
  }));
});
