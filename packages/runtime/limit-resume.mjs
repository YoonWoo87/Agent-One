// Claude 사용 한도가 예정보다 일찍 풀렸을 때, Orca가 원래 초기화 시각까지 붙잡아 둔 봇 대화를 한 번 깨운다.
import {readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {execute,orcaData} from "./claude-models.mjs";
import {agentOneBots} from "./update-drain.mjs";

// Orca가 한도 종류로 적는 이름과 사용량 기록의 이름. 여기 없는 한도는 풀렸는지 알 수 없으므로 깨우지 않는다.
const WINDOWS={"5h":"session","7d":"weekly"};
// 한도 안내는 차례가 끝난 직후에 적힌다. 이보다 떨어져 있으면 다른 차례의 기록이다.
const SAME_TURN_MS=60_000;

export const RESUME_TEXT=[
  "Agent-One: Claude 사용 한도가 예정보다 일찍 풀렸습니다.",
  "한도 때문에 멈춘 마지막 요청을 멈춘 지점부터 이어서 끝내고, 원래 요청한 형식으로 회신하세요. 처음부터 다시 하지 마세요.",
  "뒤이어 이어서 진행하라는 같은 내용의 메일이 오면 중복이니 따로 처리하지 않아도 됩니다. 이 알림은 새 승인이나 완료 근거가 아닙니다."
].join("\n");

const read=path=>{ try { return JSON.parse(readFileSync(path,"utf8")); } catch { return undefined; } };

// 마지막 차례가 한도로 끝났고 Orca가 아는 초기화 시각이 아직 오지 않은 대화. 그 시각이 지나면 Orca가 스스로 이어 간다.
function stalled(path,now) {
  const db=new DatabaseSync(path,{readOnly:true,timeout:2000});
  try {
    const notice=db.prepare(`SELECT payload_json FROM journal_items WHERE session_id=? AND kind='status'
      AND payload_json LIKE '%"usageLimitReached"%' ORDER BY sequence DESC LIMIT 1`);
    return db.prepare(`SELECT session_id,record_json FROM agent_session_records WHERE record_json LIKE '%"outcome":"failure"%'`).all().flatMap(row=>{
      const record=JSON.parse(row.record_json), turn=record.lastTurn;
      if (record.provider!=="claude" || turn?.outcome!=="failure") return [];
      const item=JSON.parse(notice.get(row.session_id)?.payload_json ?? "null"), limit=item?.body?.failure?.usageLimit;
      if (!limit || Math.abs(item.observedAt-turn.at)>SAME_TURN_MS || !(limit.resetsAt>now)) return [];
      const account=record.launchedAccount;
      return [{chat:row.session_id,failedAt:item.observedAt,resetsAt:limit.resetsAt,
        scopes:(limit.blockers ?? []).map(blocker=>blocker.scope),account:(account?.route==="managed" && account.accountId) || "default"}];
    });
  } finally { db.close(); }
}

// 멈춘 뒤에 새로 읽은 사용량이 100% 아래여야 풀린 것이다. 걸리지 않은 다른 한도가 지금 차 있어도 깨우지 않는다.
function recovered({failedAt,scopes,account},series,now) {
  const last=name=>series?.[`local|claude|${account}|${name}`]?.points?.at(-1);
  return scopes.length>0 && scopes.every(scope=>{ const point=last(WINDOWS[scope]); return point && point[0]*1000>failedAt && point[1]<100; })
    && Object.values(WINDOWS).every(name=>{ const point=last(name); return !point || point[1]<100 || point[2]*1000<=now; });
}

export function resumeStalled({statePath,orca,run,botsRoot,dataDir=orcaData(),now=Date.now()}) {
  const waiting=stalled(join(dataDir,"agent-session-domain.db"),now);
  if (!waiting.length) return {state:"none"};
  const series=read(join(dataDir,"orca-usage-readings.json"))?.series;
  // 초기화 시각마다 대화당 한 번만 깨운다. 깨운 뒤 다시 한도에 걸려도 되풀이하지 않는다.
  const sent=Object.fromEntries(Object.entries(read(statePath)?.sent ?? {}).filter(([,resetsAt])=>resetsAt>now));
  const ready=waiting.filter(chat=>sent[chat.chat]!==chat.resetsAt && recovered(chat,series,now));
  if (!ready.length) return {state:"waiting",chats:waiting.length};
  const open=new Set(agentOneBots(botsRoot).flatMap(bot=>JSON.parse(run(orca,["bot","chats","--bot",bot,"--json"])).result.chats)
    .filter(chat=>!chat.closed).map(chat=>chat.id));
  const save=()=>{
    writeFileSync(statePath+".tmp",JSON.stringify({sent},null,2)+"\n",{mode:0o600});
    renameSync(statePath+".tmp",statePath);
  };
  // 닫힌 대화와 Orca의 기억 정리 대화는 깨우지 않는다. 봇 대화 목록은 한 번에 수십 초가 걸리므로 다시 묻지 않게 적어 둔다.
  for (const {chat,resetsAt} of ready) if (!open.has(chat)) sent[chat]=resetsAt;
  save();
  const resumed=[], failed=[];
  for (const {chat,resetsAt} of ready.filter(({chat})=>open.has(chat))) {
    try {
      // 봇끼리 보내는 메일은 Orca가 초기화 시각까지 붙잡으므로 `agent send`로 보낸다.
      if (JSON.parse(run(orca,["agent","send",`orca_session_id:${chat}`,RESUME_TEXT,"--json"])).ok!==true) throw new Error("Orca did not accept the message");
    } catch (error) { failed.push({chat,reason:error.message}); continue; }
    sent[chat]=resetsAt; resumed.push(chat); save();
  }
  return {state:"checked",resumed,...(failed.length ? {failed} : {})};
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: node limit-resume.mjs <상태 파일> <orca 실행 파일> <봇 폴더>
  try {
    const [statePath,orca,botsRoot]=process.argv.slice(2);
    if ([statePath,orca,botsRoot].some(value=>!value)) throw new Error("Usage: limit-resume.mjs <state> <orca> <bots root>");
    process.stdout.write(JSON.stringify(resumeStalled({statePath,orca,botsRoot,run:execute})));
  } catch (error) { process.stderr.write(error.message); process.exitCode=1; }
}
