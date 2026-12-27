// 새 Claude 모델이 나오면 Agent-One 봇이 따라가도록, 조용할 때 Claude Code를 업데이트하고 버전이 박힌 봇 모델을 별칭으로 바꾼다.
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {existsSync,readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {sendLocal} from "./receive-github-review.mjs";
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

const canonical=value=>value && typeof value==="object" && !Array.isArray(value)
  ? `{${Object.keys(value).sort().map(key=>JSON.stringify(key)+":"+canonical(value[key])).join(",")}}` : JSON.stringify(value);

// 대화 하나의 모델을 바꾸는 CLI가 없어, Orca 앱의 모델 선택기와 같은 로컬 요청(agentSession.setOption)을 보낸다.
export async function setChatOption({chat,fence,key,value,orca,run}) {
  const method="agentSession.setOption", fields={key,value};
  const reply=await sendLocal({method,begin:()=>true,params:{...fields,envelope:{sessionId:chat,
    clientOperationId:`${Date.now()}-${randomUUID().replaceAll("-","")}`,expectedRuntimeFence:fence,
    payloadFingerprint:createHash("sha256").update(canonical({method,sessionId:chat,fields})).digest("hex")}}},
  args=>JSON.parse(run(orca,args)));
  if (reply?.ok!==true || reply.result?.ok!==true) throw new Error(reply?.error?.message ?? reply?.result?.refusal?.message ?? "Orca did not change the chat model");
}

// 별칭(sonnet, opus 등)으로 두면 Orca가 대화를 시작하거나 이어받을 때마다 그 계열의 최신 모델이 된다.
// 계열과 추론 강도는 대화마다 지금 값을 유지한다. `orca bot set`은 그 봇의 모든 대화를 기본값으로 바꾸므로, 뒤에 대화별 값을 되돌린다.
// 대화를 먼저 바꿔 보는 것은 되돌리는 길이 막힌 Orca에서 `orca bot set`을 실행하지 않기 위해서다.
export async function followLatest({run,orca,botsRoot,dataDir,setOption=setChatOption}) {
  const profile=read(join(dataDir,"orca-profile-index.json"))?.activeProfileId;
  if (typeof profile!=="string" || !/^[\w-]+$/u.test(profile)) return {state:"unavailable",reason:"active Orca profile is unknown"};
  const row=query(join(dataDir,"profiles",profile,"profile-state.db"),db=>
    db.prepare("SELECT payload FROM profile_state_documents WHERE domain='bots'").get());
  const mine=new Set(agentOneBots(botsRoot));
  const records=ids=>query(join(dataDir,"agent-session-domain.db"),db=>{
    const record=db.prepare("SELECT record_json FROM agent_session_records WHERE session_id=?");
    return ids.flatMap(id=>{ const found=record.get(id); return found ? [{id,...JSON.parse(found.record_json)}] : []; });
  });
  const align=async wanted=>{
    let count=0;
    for (const chat of records([...wanted.keys()])) for (const [key,value] of Object.entries(wanted.get(chat.id))) {
      if (value===undefined || chat.options?.[key]===value) continue;
      try { await setOption({chat:chat.id,fence:chat.lease?.runtimeFence,key,value,orca,run}); count++; }
      catch (error) { throw new Error(`chat ${chat.id} ${key}=${value}: ${error.message}`); }
    }
    return count;
  };
  const changed=[], kept=[];
  let models;
  for (const bot of JSON.parse(row?.payload ?? "[]").filter(bot=>mine.has(bot.id) && bot.agent==="claude")) {
    const entry={bot:bot.name,...(bot.launch?.model ? {from:bot.launch.model} : {})};
    try {
      const chats=JSON.parse(run(orca,["bot","chats","--bot",bot.id,"--json"])).result.chats;
      const claude=records(chats.map(chat=>chat.id)).filter(chat=>chat.provider==="claude" && chat.options);
      const pinned=PINNED.test(bot.launch?.model ?? "");
      if (!pinned && !claude.some(chat=>PINNED.test(chat.options.model))) continue;
      models??=JSON.parse(run(orca,["agent","models","--agent","claude","--json"])).result?.models ?? [];
      const alias=pinned ? family(bot.launch.model) : undefined;
      if ([alias,...claude.map(chat=>family(chat.options.model))].some(name=>name && !models.some(model=>model.id===name))) {
        kept.push({...entry,reason:"alias_not_listed"}); continue;
      }
      // 계열을 읽지 못하는 표기(opus[1m], default 등)는 원래 값을 그대로 지킨다.
      const wanted=new Map(claude.map(chat=>[chat.id,{model:family(chat.options.model) ?? chat.options.model,effort:chat.options.effort}]));
      const count=await align(wanted), effort=bot.launch?.options?.effort;
      if (alias) {
        // 그런 값은 위에서 바꿔 보지 않았으므로, 되돌려 쓸 수 있는지 같은 값을 먼저 써 본다.
        for (const chat of claude.filter(chat=>chat.options.model!==undefined && !family(chat.options.model))) {
          try { await setOption({chat:chat.id,fence:chat.lease?.runtimeFence,key:"model",value:chat.options.model,orca,run}); }
          catch (error) { throw new Error(`chat ${chat.id} model=${chat.options.model}: ${error.message}`); }
        }
        const reply=JSON.parse(run(orca,["bot","set","--bot",bot.id,"--model",alias,...(effort ? ["--effort",effort] : []),"--json"]));
        if (reply.ok!==true) throw new Error(reply.error?.message ?? "orca bot set was refused");
        await align(wanted);
      }
      changed.push({...entry,...(alias ? {to:alias} : {}),chats:count});
    } catch (error) { kept.push({...entry,reason:error.message}); }
  }
  return {state:changed.length ? "changed" : kept.length ? "kept" : "following",changed,kept};
}

// CHECK_EVERY마다 한 번, 일하는 대화가 없을 때만 실행한다. 바쁘면 시각을 적지 않아 다음 실행에서 다시 본다.
export async function keepLatest({statePath,claude,orca,run,botsRoot,dataDir=orcaData(),now=Date.now(),setOption}) {
  if (now-(read(statePath)?.checkedAt ?? 0)<CHECK_EVERY) return {state:"skipped"};
  if (working(run,orca)) return {state:"waiting_for_quiet_window"};
  const update=updateClaude({run,claude});
  let bots;
  try { bots=await followLatest({run,orca,botsRoot,dataDir,setOption}); } catch (error) { bots={state:"unavailable",reason:error.message}; }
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
    process.stdout.write(JSON.stringify(await keepLatest({statePath,orca,botsRoot,claude:findClaude({run:execute}),run:execute})));
  } catch (error) { process.stderr.write(error.message); process.exitCode=1; }
}
