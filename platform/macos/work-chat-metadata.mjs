import { DatabaseSync } from "node:sqlite";
import { glob, open, realpath } from "node:fs/promises";
import { join, dirname, sep } from "node:path";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const label = value => typeof value === "string" && /^[\w./:-]{1,100}$/.test(value) ? value : null;

export function openChatMetadata(databasePath, codexHomes) {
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
        const thread = record.providerHandleChain?.at(-1)?.handle;
        const home = record.accountHome?.path;
        if (record.provider==="codex" && uuid.test(thread?.threadId ?? "") && codexHomes.includes(home)) {
          const key = JSON.stringify([home,thread.threadId]);
          let entry = cached.get(key);
          if (!entry || Date.now()-entry.checkedAt>30_000) {
            entry={checkedAt:Date.now(),value:readRateSnapshot(home,thread.threadId).catch(()=>null)};
            if(cached.size>=64 && !cached.has(key))cached.delete(cached.keys().next().value);
            cached.set(key,entry);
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

// Only inspect the selected provider thread's usage records. Never read auth files.
async function readRateSnapshot(home, thread) {
  const sessions=join(home,"sessions");
  if (await realpath(sessions)!==sessions) return null;
  for await (const name of glob(`*/*/*/rollout-*-${thread}.jsonl`,{cwd:sessions})) {
    const path=join(sessions,name);
    if (await realpath(path)!==path || !dirname(path).startsWith(sessions+sep)) continue;
    const file=await open(path,"r");
    try {
      const {size}=await file.stat();
      const offset=Math.max(0,size-1024*1024);
      const buffer=Buffer.alloc(size-offset);
      const {bytesRead}=await file.read(buffer,0,buffer.length,offset);
      const lines=buffer.subarray(0,bytesRead).toString("utf8").split("\n");
      for (const line of lines.reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        let event;
        try { event=JSON.parse(line); } catch { continue; }
        const rates=event.payload?.rate_limits;
        const observed=Date.parse(event.timestamp);
        if (event.payload?.type!=="token_count" || rates?.limit_id!=="codex" || !Number.isFinite(observed)) continue;
        const windows=[rates.primary,rates.secondary].filter(window=>Number.isFinite(window?.used_percent)
          && Number.isFinite(window.resets_at) && window.resets_at*1000>Date.now()
          && Number.isFinite(window.window_minutes) && window.window_minutes>0)
          .map(window=>({remaining:Math.max(0,Math.min(100,100-window.used_percent)),
            minutes:window.window_minutes,reset:window.resets_at*1000}));
        if(windows.length)return {observed,windows};
      }
    } finally { await file.close(); }
  }
  return null;
}
