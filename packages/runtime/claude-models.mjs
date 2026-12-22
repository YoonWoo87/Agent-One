// 새 Claude 모델이 나오면 Agent-One 봇이 따라가도록, 조용할 때 Claude Code를 업데이트하고 버전이 박힌 봇 모델을 별칭으로 바꾼다.
import {execFileSync} from "node:child_process";
import {existsSync,readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {agentOneBots} from "./update-drain.mjs";

// Orca의 모델 목록은 설치된 Claude Code가 정한다. 옛 Claude Code에는 새 모델이 나타나지 않는다.
export const CHECK_EVERY=6*3600_000;
const UPDATE_TIMEOUT=5*60_000;
const PINNED=/^claude-(opus|sonnet|haiku|fable)-\d[\w.-]*$/u;
const ALIAS=/^(opus|sonnet|haiku|fable)$/u;
const family=model=>PINNED.exec(model ?? "")?.[1] ?? ALIAS.exec(model ?? "")?.[1];

export const orcaData=({platform=process.platform,env=process.env,home=homedir()}={})=>
  platform==="win32" ? join(env.APPDATA ?? join(home,"AppData","Roaming"),"orca") : join(home,"Library","Application Support","orca");

const read=path=>{ try { return JSON.parse(readFileSync(path,"utf8")); } catch { return undefined; } };
const working=(run,orca)=>{
  const reply=JSON.parse(run(orca,["agent","list","--state","working","--environment","local","--json"]));
  if (reply.ok!==true || !Array.isArray(reply.result?.agents)) throw new Error("Orca did not list working agents");
  return reply.result.agents.length>0;
};
const version=(run,claude)=>/\d+\.\d+\.\d+/u.exec(run(claude,["--version"]))?.[0];

function updateClaude({run,claude}) {
  if (!claude) return {state:"claude_not_found"};
  try {
    const from=version(run,claude);
    run(claude,["update"],{timeout:UPDATE_TIMEOUT});
    const to=version(run,claude);
    return {state:from===to ? "current" : "updated",from,to};
  } catch (error) { return {state:"failed",reason:error.message}; }
}

// Orca CLI는 봇의 현재 모델을 보여 주지 않으므로 Orca 저장소를 읽기 전용으로 연다. 바꾸는 것은 공식 `orca bot set`으로만 한다.
function query(path,use) {
  const db=new DatabaseSync(path,{readOnly:true,timeout:2000});
  try { return use(db); } finally { db.close(); }
}

// 별칭(sonnet, opus 등)으로 두면 Orca가 대화를 시작하거나 이어받을 때마다 그 계열의 최신 모델이 된다.
// `orca bot set`은 그 봇의 모든 대화를 바꾸므로, 열린 대화에 다른 계열이 섞여 있으면 소유자의 선택으로 보고 건드리지 않는다.
// 추론 강도만 다른 대화는 봇의 기본 강도로 맞춰진다. 그 대화 하나 때문에 봇 전체가 옛 모델에 남는 것보다 낫다.
export function followLatest({run,orca,botsRoot,dataDir}) {
  const profile=read(join(dataDir,"orca-profile-index.json"))?.activeProfileId;
  if (typeof profile!=="string" || !/^[\w-]+$/u.test(profile)) return {state:"unavailable",reason:"active Orca profile is unknown"};
  const row=query(join(dataDir,"profiles",profile,"profile-state.db"),db=>
    db.prepare("SELECT payload FROM profile_state_documents WHERE domain='bots'").get());
  const mine=new Set(agentOneBots(botsRoot));
  const pinned=JSON.parse(row?.payload ?? "[]").filter(bot=>mine.has(bot.id) && bot.agent==="claude" && PINNED.test(bot.launch?.model ?? ""));
  if (!pinned.length) return {state:"following",changed:[],kept:[]};
  const models=JSON.parse(run(orca,["agent","models","--agent","claude","--json"])).result?.models ?? [];
  const changed=[], kept=[];
  for (const bot of pinned) {
    const alias=family(bot.launch.model), effort=bot.launch.options?.effort, entry={bot:bot.name,from:bot.launch.model};
    if (!models.some(model=>model.id===alias)) { kept.push({...entry,reason:"alias_not_listed"}); continue; }
    try {
      const chats=JSON.parse(run(orca,["bot","chats","--bot",bot.id,"--json"])).result.chats.filter(chat=>!chat.closed);
      const options=query(join(dataDir,"agent-session-domain.db"),db=>{
        const record=db.prepare("SELECT record_json FROM agent_session_records WHERE session_id=?");
        return chats.map(chat=>record.get(chat.id)).filter(Boolean).map(found=>JSON.parse(found.record_json))
          .filter(found=>found.provider==="claude").map(found=>found.options ?? {});
      });
      if (options.some(option=>option.model && family(option.model)!==alias)) {
        kept.push({...entry,reason:"mixed_chats"}); continue;
      }
      const reply=JSON.parse(run(orca,["bot","set","--bot",bot.id,"--model",alias,...(effort ? ["--effort",effort] : []),"--json"]));
      if (reply.ok!==true) throw new Error(reply.error?.message ?? "orca bot set was refused");
      changed.push({...entry,to:alias});
    } catch (error) { kept.push({...entry,reason:error.message}); }
  }
  return {state:changed.length ? "changed" : "kept",changed,kept};
}

// CHECK_EVERY마다 한 번, 일하는 대화가 없을 때만 실행한다. 바쁘면 시각을 적지 않아 다음 실행에서 다시 본다.
export function keepLatest({statePath,claude,orca,run,botsRoot,dataDir=orcaData(),now=Date.now()}) {
  if (now-(read(statePath)?.checkedAt ?? 0)<CHECK_EVERY) return {state:"skipped"};
  if (working(run,orca)) return {state:"waiting_for_quiet_window"};
  const update=updateClaude({run,claude});
  let bots;
  try { bots=followLatest({run,orca,botsRoot,dataDir}); } catch (error) { bots={state:"unavailable",reason:error.message}; }
  const result={state:"checked",update,bots};
  writeFileSync(statePath+".tmp",JSON.stringify({checkedAt:now,...result},null,2)+"\n",{mode:0o600});
  renameSync(statePath+".tmp",statePath);
  return result;
}

// 예약 작업의 PATH에서 claude를 찾는다. launchd의 PATH는 짧으므로 Mac은 로그인 셸에도 묻는다.
export function findClaude({run,platform=process.platform,home=homedir()}) {
  if (platform==="win32") {
    try { return run("where.exe",["claude"]).split(/\r?\n/u).find(path=>/\.(?:exe|cmd)$/iu.test(path)); } catch { return undefined; }
  }
  const local=join(home,".local","bin","claude");
  if (existsSync(local)) return local;
  try { return run("/bin/zsh",["-lc","command -v claude"]).trim().split("\n").at(-1) || undefined; } catch { return undefined; }
}

// npm으로 설치한 Windows의 claude는 .cmd라서 cmd.exe로 실행해야 한다.
export function execute(file,args,options={}) {
  const base={encoding:"utf8",timeout:60_000,maxBuffer:32*1024*1024,stdio:["ignore","pipe","pipe"],windowsHide:true,...options};
  return /\.cmd$/iu.test(file)
    ? execFileSync(process.env.ComSpec ?? "cmd.exe",["/d","/s","/c",`""${file}" ${args.join(" ")}"`],{...base,windowsVerbatimArguments:true})
    : execFileSync(file,args,base);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: node claude-models.mjs <상태 파일> <orca 실행 파일> <봇 폴더>
  try {
    const [statePath,orca,botsRoot]=process.argv.slice(2);
    if ([statePath,orca,botsRoot].some(value=>!value)) throw new Error("Usage: claude-models.mjs <state> <orca> <bots root>");
    process.stdout.write(JSON.stringify(keepLatest({statePath,orca,botsRoot,claude:findClaude({run:execute}),run:execute})));
  } catch (error) { process.stderr.write(error.message); process.exitCode=1; }
}
