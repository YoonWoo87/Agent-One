import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";

const label = value => typeof value === "string" && /^[\w./:-]{1,100}$/.test(value) ? value : null;

export function openChatMetadata(databasePath, codexHomes, readQuota=readAccountQuota) {
  let db;
  try {
    db = new DatabaseSync(databasePath, {readOnly:true, timeout:200});
    db.exec("PRAGMA query_only=ON");
    const session = db.prepare("SELECT record_json FROM agent_session_records WHERE session_id=?");
    const history = db.prepare(`SELECT item_id,kind,message_role,turn_item_id,payload_json FROM journal_items
      WHERE session_id=? AND epoch=(SELECT epoch FROM journal_chat_state WHERE session_id=?)
        AND hidden=0 AND kind IN ('message','turn') AND payload_json IS NOT NULL
      ORDER BY ordinal DESC LIMIT 240`);
    const cached = new Map();
    return {
      async read(chat) {
        const row = session.get(chat);
        if (!row) return {};
        const record = JSON.parse(row.record_json);
        if (record.sessionId !== chat) return {};
        const journal = history.all(chat,chat).map(row=>({...row, data:JSON.parse(row.payload_json)}));
        const turns = new Map(journal.filter(row=>row.kind==="turn").map(row=>[row.item_id,row.data.body?.durationMs]));
        const marks = journal.filter(row=>row.kind==="message").map(row=>({
          role:row.message_role,
          text:row.data.body?.blocks?.filter(block=>block.type==="text").map(block=>block.text).join("\n"),
          at:row.data.observedAt,
          durationMs:turns.get(row.turn_item_id),
        }));
        let usage = null;
        const home = record.accountHome?.path;
        if (record.provider==="codex" && codexHomes.includes(home)) {
          let entry = cached.get(home);
          if (!entry || Date.now()-entry.checkedAt>30_000) {
            entry={checkedAt:Date.now(),value:readQuota(home).catch(()=>null)};
            cached.set(home,entry);
          }
          usage = await entry.value;
        }
        const latestTurn=journal.find(row=>row.kind==="turn")?.data.body;
        const startedAt=latestTurn?.startedAt;
        return {model:label(record.options?.model),effort:label(record.options?.effort),marks,usage,
          startedAt:!latestTurn?.completedAt && Number.isFinite(startedAt) && startedAt>0 ? startedAt : null};
      },
      close:()=>db.close(),
    };
  } catch {
    db?.close();
    return null;
  }
}

export function quotaSnapshot(result, observed=Date.now()) {
  const rates=result?.rateLimitsByLimitId
    ? result.rateLimitsByLimitId.codex : result?.rateLimits;
  const limited=result?.ordinaryUsageAllowed===false;
  if (!rates || (rates.limitId != null && rates.limitId!=="codex"))
    return limited ? {observed,windows:[],limited:true} : null;
  const windows=[rates.primary,rates.secondary].filter(window=>
    Number.isFinite(window?.usedPercent) && window.usedPercent>=0 && window.usedPercent<=100 &&
    Number.isSafeInteger(window.windowDurationMins) && window.windowDurationMins>0 &&
    Number.isSafeInteger(window.resetsAt) && window.resetsAt*1000>observed && window.resetsAt*1000<=8.64e15
  ).map(window=>({minutes:window.windowDurationMins,remaining:100-window.usedPercent,reset:window.resetsAt*1000}));
  return windows.length || limited ? {observed,windows,...(limited ? {limited:true} : {})} : null;
}

export async function readAccountQuota(home, launch=spawn) {
  if (await realpath(home)!==home) return null;
  const macCli="/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  let executable=process.platform==="darwin" && existsSync(macCli) ? macCli : "codex";
  const args=["app-server","--listen","stdio://"];
  if(process.platform==="win32" && process.env.APPDATA){
    const npmCli=join(process.env.APPDATA,"npm","node_modules","@openai","codex","bin","codex.js");
    if(existsSync(npmCli)){executable=process.execPath;args.unshift(npmCli);}
  }
  const env={...process.env,CODEX_HOME:home};
  if (process.platform==="darwin")
    env.PATH=["/opt/homebrew/bin","/usr/local/bin",env.PATH || "/usr/bin:/bin"].join(delimiter);
  const child=launch(executable,args,{
    cwd:home,env,stdio:["pipe","pipe","ignore"],windowsHide:true,
  });
  return new Promise(resolve=>{
    let pending="",received=0,initialized=false,done=false;
    const timer=setTimeout(()=>finish(null),4500);
    function finish(result) {
      if(done)return;
      done=true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill("SIGKILL");
      resolve(result);
    }
    function send(request) {
      child.stdin.write(JSON.stringify(request)+"\n");
    }
    child.on("error",()=>finish(null));
    child.on("close",()=>finish(null));
    child.stdin.on("error",()=>finish(null));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>{
      received+=Buffer.byteLength(chunk);
      if(received>1024*1024)return finish(null);
      pending+=chunk;
      const lines=pending.split("\n");
      pending=lines.pop();
      for(const line of lines){
        if(done)return;
        let message;
        try{message=JSON.parse(line);}catch{return finish(null);}
        if(message.id===1 && !initialized){
          if(!message.result)return finish(null);
          initialized=true;
          send({method:"initialized"});
          send({id:2,method:"account/rateLimits/read",params:{excludeResetCreditDetails:true}});
        } else if(message.id===2 && initialized){
          return finish(quotaSnapshot(message.result));
        }
      }
    });
    send({id:1,method:"initialize",params:{clientInfo:{name:"agent_one_dashboard",version:"1"},capabilities:null}});
  });
}
