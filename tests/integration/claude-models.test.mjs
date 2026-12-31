// 조용할 때만 Claude Code를 업데이트하고, 봇과 대화가 쓰던 계열을 유지한 채 최신 모델을 따라가게 하는지 확인한다.
import assert from "node:assert/strict";
import {mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {CHECK_EVERY,execute,findClaude,keepLatest} from "../../packages/runtime/claude-models.mjs";

// 봇 이름은 폴더 이름이다. chats는 열린 대화의 저장된 모델이고, role이 false면 Agent-One 봇이 아니다.
function world(t,bots,{working=[],updateFails=false,aliases=["opus","sonnet","haiku","fable"],versions=["2.1.346","2.1.354"],refuseChats=false,refuseValues=[]}={}) {
  const folder=mkdtempDisposableSync(join(tmpdir(),"claude-models-"));
  t.after(()=>folder.remove());
  const dataDir=join(folder.path,"orca"), botsRoot=join(folder.path,"bots");
  mkdirSync(join(dataDir,"profiles","p1"),{recursive:true});
  writeFileSync(join(dataDir,"orca-profile-index.json"),JSON.stringify({activeProfileId:"p1"}));
  const profile=new DatabaseSync(join(dataDir,"profiles","p1","profile-state.db"));
  profile.exec("CREATE TABLE profile_state_documents(domain TEXT,payload TEXT)");
  profile.prepare("INSERT INTO profile_state_documents VALUES('bots',?)").run(JSON.stringify(bots.map(({name,agent="claude",launch})=>({id:"id-"+name,name,agent,launch}))));
  profile.close();
  const sessions=new DatabaseSync(join(dataDir,"agent-session-domain.db"));
  sessions.exec("CREATE TABLE agent_session_records(session_id TEXT,record_json TEXT)");
  for (const {name,chats=[],role=true} of bots) {
    mkdirSync(join(botsRoot,name),{recursive:true});
    writeFileSync(join(botsRoot,name,"SOUL.md"),role ? "# 봇\n\nAgent-One 역할 ID: software_pm\n" : "# 내 봇\n");
    writeFileSync(join(botsRoot,name,"bot.json"),JSON.stringify({id:"id-"+name}));
    chats.forEach((options,index)=>sessions.prepare("INSERT INTO agent_session_records VALUES(?,?)").run(`${name}-${index}`,JSON.stringify({provider:options.provider ?? "claude",options,lease:{runtimeFence:index+1}})));
  }
  sessions.close();
  const calls=[]; let updated=false;
  const store=(change,only)=>{ const db=new DatabaseSync(join(dataDir,"agent-session-domain.db"));
    for (const {session_id,record_json} of db.prepare("SELECT * FROM agent_session_records").all()) {
      if (!only(session_id)) continue;
      const record=JSON.parse(record_json); Object.assign(record.options,change);
      db.prepare("UPDATE agent_session_records SET record_json=? WHERE session_id=?").run(JSON.stringify(record),session_id);
    } db.close(); };
  const setOption=async({chat,fence,key,value})=>{
    calls.push(`chat ${chat} fence=${fence} ${key}=${value}`);
    if (refuseChats || refuseValues.includes(value)) throw new Error("not supported");
    store({[key]:value},id=>id===chat);
  };
  const chat=id=>{ const db=new DatabaseSync(join(dataDir,"agent-session-domain.db"),{readOnly:true});
    const {options:{model,effort}}=JSON.parse(db.prepare("SELECT record_json FROM agent_session_records WHERE session_id=?").get(id).record_json); db.close(); return `${model}/${effort}`; };
  const run=(file,args)=>{
    calls.push([file,...args].join(" "));
    if (file==="claude" && args[0]==="--version") return versions[updated ? 1 : 0]+" (Claude Code)\n";
    if (file==="claude" && args[0]==="update") { if (updateFails) throw new Error("npm failed"); updated=true; return "ok"; }
    if (args[1]==="list") return JSON.stringify({ok:true,result:{agents:working}});
    if (args[1]==="models") return JSON.stringify({ok:true,result:{models:aliases.map(id=>({id}))}});
    if (args[1]==="chats") { const bot=bots.find(bot=>"id-"+bot.name===args[3]);
      return JSON.stringify({ok:true,result:{chats:(bot.chats ?? []).map((options,index)=>({id:`${bot.name}-${index}`,closed:Boolean(options.closed)}))}}); }
    // 실제 Orca처럼 봇의 모든 Claude 대화를 봇 기본값으로 덮어쓴다.
    if (args[1]==="set") { const bot=args[3].slice(3), effort=args.indexOf("--effort");
      store({model:args[5],effort:effort<0 ? undefined : args[effort+1]},id=>id.startsWith(bot+"-")); return JSON.stringify({ok:true,result:{}}); }
    throw new Error("unexpected "+file);
  };
  const statePath=join(folder.path,"claude-models.json");
  return {calls,chat,statePath,sets:()=>calls.filter(call=>call.includes("bot set")),
    check:(options={})=>keepLatest({statePath,claude:"claude",orca:"orca",run,botsRoot,dataDir,setOption,now:CHECK_EVERY*10,...options})};
}
const sonnet={model:"claude-sonnet-5-5",effort:"high"};

test("a quiet check updates Claude Code and moves a pinned bot to the alias with its effort kept",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5",options:{effort:"high"}},chats:[sonnet,{model:"sonnet",effort:"high"},{provider:"codex",model:"gpt-6"}]}]);
  const result=await w.check();
  assert.deepEqual(result.update,{state:"updated",from:"2.1.346",to:"2.1.354"});
  assert.deepEqual(result.bots.changed,[{bot:"pm",from:"claude-sonnet-5-5",to:"sonnet",chats:1}]);
  assert.deepEqual(w.sets(),["orca bot set --bot id-pm --model sonnet --effort high --json"]);
  assert.equal(JSON.parse(readFileSync(w.statePath,"utf8")).checkedAt,CHECK_EVERY*10);
  // 6시간이 지나기 전에는 아무것도 실행하지 않는다.
  const before=w.calls.length;
  assert.deepEqual(await w.check({now:CHECK_EVERY*11-1}),{state:"skipped"});
  assert.equal(w.calls.length,before);
  assert.equal((await w.check({now:CHECK_EVERY*11})).state,"checked");
});

test("nothing is touched while a chat is working, and the next run looks again",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5"},chats:[sonnet]}],{working:[{orcaSessionId:"x"}]});
  assert.deepEqual(await w.check(),{state:"waiting_for_quiet_window"});
  assert.deepEqual(await w.check(),{state:"waiting_for_quiet_window"});
  assert.ok(w.calls.every(call=>call.startsWith("orca agent list")));
});

test("every chat keeps its own model family and effort while the version moves",async t=>{
  const w=world(t,[{name:"mixed",launch:{model:"claude-sonnet-5-5"},
    chats:[{model:"claude-sonnet-5-5",effort:"medium"},{model:"claude-opus-5-5",effort:"high"},{model:"claude-opus-5-5",effort:"low",closed:true}]}]);
  const {bots}=await w.check();
  assert.deepEqual(bots,{state:"changed",changed:[{bot:"mixed",from:"claude-sonnet-5-5",to:"sonnet",chats:3}],kept:[]});
  assert.deepEqual(["mixed-0","mixed-1","mixed-2"].map(w.chat),["sonnet/medium","opus/high","opus/low"]);
  assert.ok(w.calls.includes("chat mixed-1 fence=2 model=opus"));
});

test("a pinned chat of a bot that already follows is moved without touching the bot",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"sonnet"},chats:[{model:"claude-opus-5-5",effort:"high"},{model:"sonnet",effort:"low"}]}]);
  assert.deepEqual((await w.check()).bots.changed,[{bot:"pm",from:"sonnet",chats:1}]);
  assert.deepEqual([w.chat("pm-0"),w.chat("pm-1"),w.sets().length],["opus/high","sonnet/low",0]);
});

test("the bot is not reset when Orca refuses to change a single chat",async t=>{
  const w=world(t,[{name:"mixed",launch:{model:"claude-sonnet-5-5"},chats:[{model:"claude-opus-5-5",effort:"high"}]}],{refuseChats:true});
  const {bots}=await w.check();
  assert.match(bots.kept[0].reason,/^chat mixed-0 model=opus: not supported$/u);
  assert.deepEqual([w.sets(),w.chat("mixed-0")],[[],"claude-opus-5-5/high"]);
});

test("bots on an alias, on the default, on another agent or outside Agent-One are left alone",async t=>{
  const w=world(t,[{name:"alias",launch:{model:"sonnet"}},{name:"default"},{name:"codex",agent:"codex",launch:{model:"gpt-6"}},
    {name:"mine",role:false,launch:{model:"claude-sonnet-5-5"}}]);
  assert.deepEqual((await w.check()).bots,{state:"following",changed:[],kept:[]});
  assert.deepEqual(w.sets(),[]);
});

test("a chat whose model names no family keeps its own value when the bot is moved",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5",options:{effort:"high"}},
    chats:[{model:"opus[1m]",effort:"low"},{model:"default",effort:"medium"}]}]);
  assert.equal((await w.check()).bots.changed[0].to,"sonnet");
  assert.deepEqual(["pm-0","pm-1"].map(w.chat),["opus[1m]/low","default/medium"]);
});

test("the bot is not reset when Orca cannot write such a value back",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5"},chats:[{model:"opus[1m]",effort:"low"}]}],{refuseValues:["opus[1m]"]});
  assert.match((await w.check()).bots.kept[0].reason,/^chat pm-0 model=opus\[1m\]: not supported$/u);
  assert.deepEqual([w.sets(),w.chat("pm-0")],[[],"opus[1m]/low"]);
});

test("a failed update or a missing claude is recorded and the bots are still moved; an unlisted alias is not used",async t=>{
  const bots=[{name:"pm",launch:{model:"claude-opus-5-5"},chats:[]}];
  const failed=await world(t,bots,{updateFails:true}).check();
  assert.deepEqual([failed.update.state,failed.bots.changed[0].to],["failed","opus"]);
  assert.equal((await world(t,bots).check({claude:undefined})).update.state,"claude_not_found");
  assert.equal((await world(t,bots,{aliases:["claude-opus-5-5"]}).check()).bots.kept[0].reason,"alias_not_listed");
});

test("an unreadable Orca store changes no bot",async t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5"}}]);
  const {bots}=await w.check({dataDir:join(tmpdir(),"no-such-orca-data")});
  assert.equal(bots.state,"unavailable");
  assert.deepEqual(w.sets(),[]);
});

test("Windows uses the .cmd that npm installs, and it runs from a folder with a space",{skip:process.platform!=="win32"},async t=>{
  assert.equal(findClaude({platform:"win32",run:()=>"C:\\npm\\claude\r\nC:\\npm\\claude.cmd\r\n"}),"C:\\npm\\claude.cmd");
  const folder=mkdtempDisposableSync(join(tmpdir(),"claude cmd "));
  t.after(()=>folder.remove());
  writeFileSync(join(folder.path,"claude.cmd"),"@echo got %1\r\n");
  assert.equal(execute(join(folder.path,"claude.cmd"),["update"]).trim(),"got update");
});
