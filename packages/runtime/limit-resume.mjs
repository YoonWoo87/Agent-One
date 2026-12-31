// Claude 사용 한도가 예정보다 일찍 풀렸을 때, Orca가 원래 초기화 시각까지 붙잡아 둔 봇 대화를 한 번 깨운다.
import {readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {execute,findClaude,orcaData} from "./claude-models.mjs";
import {agentOneBots} from "./update-drain.mjs";

// Orca가 한도 종류로 적는 이름과 사용량 기록의 이름. 여기 없는 한도는 풀렸는지 알 수 없으므로 깨우지 않는다.
const WINDOWS={"5h":"session","7d":"weekly"};
// 한도 안내는 차례가 끝난 직후에 적힌다. 이보다 떨어져 있으면 다른 차례의 기록이다.
const SAME_TURN_MS=60_000;
// 깨운 대화가 곧바로 다시 막혀도 이 시간 안에는 되풀이하지 않는다.
const REWAKE_MS=60*60_000;

export const RESUME_TEXT=[
  "Agent-One: Claude 사용 한도가 예정보다 일찍 풀렸습니다.",
  "한도 때문에 멈춘 마지막 요청을 멈춘 지점부터 이어서 끝내고, 원래 요청한 형식으로 회신하세요. 처음부터 다시 하지 마세요.",
  "뒤이어 이어서 진행하라는 같은 내용의 메일이 오면 중복이니 따로 처리하지 않아도 됩니다. 이 알림은 새 승인이나 완료 근거가 아닙니다."
].join("\n");

const read=path=>{ try { return JSON.parse(readFileSync(path,"utf8")); } catch { return undefined; } };

// 마지막 차례가 한도로 끝났고 Orca가 아는 초기화 시각이 아직 오지 않은 대화. 그 시각이 지나면 Orca가 스스로 이어 간다.
function limitStop(db,{session_id,record_json},now) {
  const record=JSON.parse(record_json), turn=record.lastTurn;
  if (record.provider!=="claude" || turn?.outcome!=="failure") return undefined;
  const notice=db.prepare(`SELECT payload_json FROM journal_items WHERE session_id=? AND kind='status'
    AND payload_json LIKE '%"usageLimitReached"%' ORDER BY sequence DESC LIMIT 1`).get(session_id);
  const item=JSON.parse(notice?.payload_json ?? "null"), limit=item?.body?.failure?.usageLimit;
  if (!limit || Math.abs(item.observedAt-turn.at)>SAME_TURN_MS || !(limit.resetsAt>now)) return undefined;
  const account=record.launchedAccount;
  return {chat:session_id,failedAt:item.observedAt,resetsAt:limit.resetsAt,
    scopes:(limit.blockers ?? []).map(blocker=>blocker.scope),account:(account?.route==="managed" && account.accountId) || "default"};
}

function stalled(path,now) {
  const db=new DatabaseSync(path,{readOnly:true,timeout:2000});
  try {
    return db.prepare(`SELECT session_id,record_json FROM agent_session_records WHERE record_json LIKE '%"outcome":"failure"%'`).all()
      .flatMap(row=>limitStop(db,row,now) ?? []);
  } finally { db.close(); }
}

// 한도로 멈춰 있는 대화인지 본다. 이런 대화에 보낸 알림은 차례마다 실패만 남기므로 자동 알림은 풀릴 때까지 보내지 않는다.
// 풀린 뒤 첫 차례는 Orca나 아래의 조기 초기화 알림이 연다. 기록을 읽지 못하면 막지 않는다.
export function stoppedByLimit(chat,{dataDir=orcaData(),now=Date.now()}={}) {
  try {
    const db=new DatabaseSync(join(dataDir,"agent-session-domain.db"),{readOnly:true,timeout:2000});
    try {
      const row=db.prepare("SELECT session_id,record_json FROM agent_session_records WHERE session_id=?").get(chat);
      return Boolean(row && limitStop(db,row,now));
    } finally { db.close(); }
  } catch { return false; }
}

// 멈춘 뒤에 새로 읽은 사용량이 100% 아래여야 풀린 것이다. 걸리지 않은 다른 한도가 지금 차 있어도 깨우지 않는다.
function recovered({failedAt,scopes,account},series,now) {
  const last=name=>series?.[`local|claude|${account}|${name}`]?.points?.at(-1);
  return scopes.length>0 && scopes.every(scope=>{ const point=last(WINDOWS[scope]); return point && point[0]*1000>failedAt && point[1]<100; })
    && Object.values(WINDOWS).every(name=>{ const point=last(name); return !point || point[1]<100 || point[2]*1000<=now; });
}

// Orca는 창이 앞에 있을 때만 사용량을 새로 읽는다. 자리를 비운 동안 풀린 한도는 가장 작은 모델로 짧은 요청을 하나 보내 확인한다.
// 막혀 있으면 요청이 거절돼 사용량이 들지 않는다. 구독 한도로 처리되지 않았거나 유료 추가 사용으로 통과한 것은 풀린 것으로 보지 않는다.
function limitCleared(run,claude) {
  try {
    const events=run(claude,["-p","OK","--model","haiku","--output-format","stream-json","--verbose","--tools=","--setting-sources=",
      "--strict-mcp-config","--no-session-persistence","--system-prompt","OK"],{cwd:tmpdir()}).split("\n").filter(line=>line.trim()).map(line=>JSON.parse(line));
    const limit=events.findLast(event=>event.type==="rate_limit_event")?.rate_limit_info;
    return events.some(event=>event.type==="result" && event.is_error===false) && /^allowed/u.test(limit?.status ?? "") && limit.isUsingOverage!==true;
  } catch { return false; }
}

export function resumeStalled({statePath,orca,run,claude,botsRoot,dataDir=orcaData(),now=Date.now()}) {
  const waiting=stalled(join(dataDir,"agent-session-domain.db"),now);
  if (!waiting.length) return {state:"none"};
  const series=read(join(dataDir,"orca-usage-readings.json"))?.series;
  // 멈출 때마다 대화당 한 번만 깨운다. 리셋권을 써도 초기화 시각은 그대로라, 그 시각이 아니라 멈춘 시각으로 구분한다.
  const sent=Object.fromEntries(Object.entries(read(statePath)?.sent ?? {}).filter(([,mark])=>mark.resetsAt>now));
  const due=waiting.filter(({chat,failedAt})=>!sent[chat] || sent[chat].failedAt!==failedAt && now-sent[chat].at>=REWAKE_MS);
  let ready=due.filter(chat=>recovered(chat,series,now));
  const unread=due.filter(chat=>!ready.includes(chat) && chat.account==="default" && chat.scopes.length>0 && chat.scopes.every(scope=>WINDOWS[scope]));
  if (unread.length && claude && limitCleared(run,claude)) ready=[...ready,...unread];
  if (!ready.length) return {state:"waiting",chats:waiting.length};
  const open=new Set(agentOneBots(botsRoot).flatMap(bot=>JSON.parse(run(orca,["bot","chats","--bot",bot,"--json"])).result.chats)
    .filter(chat=>!chat.closed).map(chat=>chat.id));
  const save=()=>{
    writeFileSync(statePath+".tmp",JSON.stringify({sent},null,2)+"\n",{mode:0o600});
    renameSync(statePath+".tmp",statePath);
  };
  // 닫힌 대화와 Orca의 기억 정리 대화는 깨우지 않는다. 봇 대화 목록은 한 번에 수십 초가 걸리므로 다시 묻지 않게 적어 둔다.
  const mark=({chat,failedAt,resetsAt})=>{ sent[chat]={failedAt,resetsAt,at:now}; };
  for (const one of ready) if (!open.has(one.chat)) mark(one);
  save();
  const resumed=[], failed=[];
  for (const one of ready.filter(({chat})=>open.has(chat))) {
    const {chat}=one;
    try {
      // 봇끼리 보내는 메일은 Orca가 초기화 시각까지 붙잡으므로 `agent send`로 보낸다.
      if (JSON.parse(run(orca,["agent","send",`orca_session_id:${chat}`,RESUME_TEXT,"--json"])).ok!==true) throw new Error("Orca did not accept the message");
    } catch (error) { failed.push({chat,reason:error.message}); continue; }
    mark(one); resumed.push(chat); save();
  }
  return {state:"checked",resumed,...(failed.length ? {failed} : {})};
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: node limit-resume.mjs <상태 파일> <orca 실행 파일> <봇 폴더>
  try {
    const [statePath,orca,botsRoot]=process.argv.slice(2);
    if ([statePath,orca,botsRoot].some(value=>!value)) throw new Error("Usage: limit-resume.mjs <state> <orca> <bots root>");
    process.stdout.write(JSON.stringify(resumeStalled({statePath,orca,botsRoot,claude:findClaude({run:execute}),run:execute})));
  } catch (error) { process.stderr.write(error.message); process.exitCode=1; }
}
