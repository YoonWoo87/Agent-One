import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openChatMetadata } from "../../../platform/macos/work-chat-metadata.mjs";

test("chats on one authorized Codex home share its current quota even without a thread",async()=>{
  const home=mkdtempSync(join(tmpdir(),"agent-one-quota-")), database=join(home,"fixture.db");
  const db=new DatabaseSync(database);
  db.exec(`CREATE TABLE agent_session_records(session_id, record_json);
    CREATE TABLE journal_items(session_id,epoch,ordinal,hidden,item_id,kind,message_role,turn_item_id,payload_json);
    CREATE TABLE journal_chat_state(session_id,epoch);`);
  const insert=db.prepare("INSERT INTO agent_session_records VALUES (?,?)");
  for(const [id,provider,path] of [["a","codex",home],["b","codex",home],["c","codex",home+"-other"],["d","other",home]])
    insert.run(id,JSON.stringify({sessionId:id,provider,accountHome:{path}}));
  db.close();
  const snapshot={observed:Date.now(),windows:[{minutes:300,remaining:71,reset:Date.now()+60000}]};
  const homes=[];
  const metadata=openChatMetadata(database,[home],async path=>{homes.push(path);return snapshot;});
  try {
    const [a,b,c,d]=await Promise.all(["a","b","c","d"].map(chat=>metadata.read(chat)));
    assert.deepEqual(a.usage,snapshot);
    assert.deepEqual(b.usage,snapshot);
    assert.equal(c.usage,null);
    assert.equal(d.usage,null);
    assert.deepEqual(homes,[home]);
  } finally {metadata.close();}
});

test("uses absolute reset times and only Codex account windows",async()=>{
  const {quotaSnapshot}=await import("../../../platform/macos/work-chat-metadata.mjs");
  const observed=1700000000000;
  const weekly={usedPercent:78,windowDurationMins:10080,resetsAt:1700100000};
  const codex={limitId:"codex",primary:null,secondary:weekly};
  const window={minutes:10080,remaining:22,reset:1700100000000};
  assert.deepEqual(quotaSnapshot({rateLimits:codex},observed),{observed,windows:[window]});
  assert.deepEqual(quotaSnapshot({rateLimitsByLimitId:{codex},ordinaryUsageAllowed:false},observed),
    {observed,windows:[window],limited:true});
  for(const bad of [{usedPercent:101},{usedPercent:-11},{windowDurationMins:null},{resetsAt:observed/1000-1}])
    assert.equal(quotaSnapshot({rateLimits:{primary:{...weekly,...bad}}},observed),null);
  assert.deepEqual(quotaSnapshot({rateLimitsByLimitId:{other:codex},rateLimits:codex,ordinaryUsageAllowed:false},observed),
    {observed,windows:[],limited:true});
  assert.equal(quotaSnapshot({rateLimitsByLimitId:{other:codex},rateLimits:codex},observed),null);
  assert.equal(quotaSnapshot({rateLimits:{...codex,limitId:"other"}},observed),null);
});

test("reads quota over Codex stdio for the selected home and omits account identifiers",async()=>{
  const {spawn}=await import("node:child_process");
  const {readAccountQuota}=await import("../../../platform/macos/work-chat-metadata.mjs");
  const {realpath}=await import("node:fs/promises");
  const home=await realpath(mkdtempSync(join(tmpdir(),"agent-one-quota-rpc-")));
  const fixture=`
    const rl=require("node:readline").createInterface({input:process.stdin});
    const methods=[];
    rl.on("line",line=>{
      const req=JSON.parse(line);
      methods.push(req.method);
      if(req.id===1)console.log(JSON.stringify({id:1,result:{}}));
      if(req.id===2){
        if(methods.join(",")!=="initialize,initialized,account/rateLimits/read")process.exit(2);
        console.log(JSON.stringify({id:2,result:{accountId:"fixture-private",rateLimitsByLimitId:{
          codex:{primary:{usedPercent:100,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600}}
        }}}));
      }
    });
  `;
  const launch=(executable,args,options)=>{
    assert.equal(options.env.CODEX_HOME,home);
    assert.equal(options.cwd,home);
    assert.deepEqual(args.slice(-3),["app-server","--listen","stdio://"]);
    return spawn(process.execPath,["-e",fixture],options);
  };
  const quota=await readAccountQuota(home,launch);
  assert.equal(quota.windows[0].remaining,0);
  assert.deepEqual(Object.keys(quota).sort(),["observed","windows"]);
});
