// 조용할 때만 Claude Code를 업데이트하고, 버전이 박힌 봇 모델을 별칭으로 바꾸는지 확인한다.
import assert from "node:assert/strict";
import {mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {CHECK_EVERY,execute,findClaude,keepLatest} from "../../packages/runtime/claude-models.mjs";

// 봇 이름은 폴더 이름이다. chats는 열린 대화의 저장된 모델이고, role이 false면 Agent-One 봇이 아니다.
function world(t,bots,{working=[],updateFails=false,aliases=["opus","sonnet","haiku","fable"],versions=["2.1.346","2.1.354"]}={}) {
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
    chats.forEach((options,index)=>sessions.prepare("INSERT INTO agent_session_records VALUES(?,?)").run(`${name}-${index}`,JSON.stringify({provider:options.provider ?? "claude",options})));
  }
  sessions.close();
  const calls=[]; let updated=false;
  const run=(file,args)=>{
    calls.push([file,...args].join(" "));
    if (file==="claude" && args[0]==="--version") return versions[updated ? 1 : 0]+" (Claude Code)\n";
    if (file==="claude" && args[0]==="update") { if (updateFails) throw new Error("npm failed"); updated=true; return "ok"; }
    if (args[1]==="list") return JSON.stringify({ok:true,result:{agents:working}});
    if (args[1]==="models") return JSON.stringify({ok:true,result:{models:aliases.map(id=>({id}))}});
    if (args[1]==="chats") { const bot=bots.find(bot=>"id-"+bot.name===args[3]);
      return JSON.stringify({ok:true,result:{chats:(bot.chats ?? []).map((options,index)=>({id:`${bot.name}-${index}`,closed:Boolean(options.closed)}))}}); }
    if (args[1]==="set") return JSON.stringify({ok:true,result:{}});
    throw new Error("unexpected "+file);
  };
  const statePath=join(folder.path,"claude-models.json");
  return {calls,statePath,sets:()=>calls.filter(call=>call.includes("bot set")),
    check:(options={})=>keepLatest({statePath,claude:"claude",orca:"orca",run,botsRoot,dataDir,now:CHECK_EVERY*10,...options})};
}
const sonnet={model:"claude-sonnet-5-5",effort:"high"};

test("a quiet check updates Claude Code and moves a pinned bot to the alias with its effort kept",t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5",options:{effort:"high"}},chats:[sonnet,{model:"sonnet",effort:"high"},{provider:"codex",model:"gpt-6"}]}]);
  const result=w.check();
  assert.deepEqual(result.update,{state:"updated",from:"2.1.346",to:"2.1.354"});
  assert.deepEqual(result.bots.changed,[{bot:"pm",from:"claude-sonnet-5-5",to:"sonnet"}]);
  assert.deepEqual(w.sets(),["orca bot set --bot id-pm --model sonnet --effort high --json"]);
  assert.equal(JSON.parse(readFileSync(w.statePath,"utf8")).checkedAt,CHECK_EVERY*10);
  // 6시간이 지나기 전에는 아무것도 실행하지 않는다.
  const before=w.calls.length;
  assert.deepEqual(w.check({now:CHECK_EVERY*11-1}),{state:"skipped"});
  assert.equal(w.calls.length,before);
  assert.equal(w.check({now:CHECK_EVERY*11}).state,"checked");
});

test("nothing is touched while a chat is working, and the next run looks again",t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5"},chats:[sonnet]}],{working:[{orcaSessionId:"x"}]});
  assert.deepEqual(w.check(),{state:"waiting_for_quiet_window"});
  assert.deepEqual(w.check(),{state:"waiting_for_quiet_window"});
  assert.ok(w.calls.every(call=>call.startsWith("orca agent list")));
});

test("open chats on another model family or effort keep the bot as it is, but closed ones do not",t=>{
  const launch={model:"claude-sonnet-5-5",options:{effort:"high"}};
  const w=world(t,[{name:"mixed",launch,chats:[sonnet,{model:"claude-opus-5-5",effort:"high"}]},
    {name:"effort",launch,chats:[{model:"claude-sonnet-5-5",effort:"low"}]},
    {name:"closed",launch,chats:[sonnet,{model:"claude-opus-5-5",effort:"high",closed:true}]}]);
  const {bots}=w.check();
  assert.deepEqual(bots.kept.map(({bot,reason})=>[bot,reason]),[["mixed","mixed_chats"],["effort","mixed_chats"]]);
  assert.deepEqual(bots.changed.map(({bot})=>bot),["closed"]);
});

test("bots on an alias, on the default, on another agent or outside Agent-One are left alone",t=>{
  const w=world(t,[{name:"alias",launch:{model:"sonnet"}},{name:"default"},{name:"codex",agent:"codex",launch:{model:"gpt-6"}},
    {name:"mine",role:false,launch:{model:"claude-sonnet-5-5"}}]);
  assert.deepEqual(w.check().bots,{state:"following",changed:[],kept:[]});
  assert.deepEqual(w.sets(),[]);
});

test("a failed update or a missing claude is recorded and the bots are still moved; an unlisted alias is not used",t=>{
  const bots=[{name:"pm",launch:{model:"claude-opus-5-5"},chats:[]}];
  const failed=world(t,bots,{updateFails:true}).check();
  assert.deepEqual([failed.update.state,failed.bots.changed[0].to],["failed","opus"]);
  assert.equal(world(t,bots).check({claude:undefined}).update.state,"claude_not_found");
  assert.equal(world(t,bots,{aliases:["claude-opus-5-5"]}).check().bots.kept[0].reason,"alias_not_listed");
});

test("an unreadable Orca store changes no bot",t=>{
  const w=world(t,[{name:"pm",launch:{model:"claude-sonnet-5-5"}}]);
  const {bots}=w.check({dataDir:join(tmpdir(),"no-such-orca-data")});
  assert.equal(bots.state,"unavailable");
  assert.deepEqual(w.sets(),[]);
});

test("Windows uses the .cmd that npm installs, and it runs from a folder with a space",{skip:process.platform!=="win32"},t=>{
  assert.equal(findClaude({platform:"win32",run:()=>"C:\\npm\\claude\r\nC:\\npm\\claude.cmd\r\n"}),"C:\\npm\\claude.cmd");
  const folder=mkdtempDisposableSync(join(tmpdir(),"claude cmd "));
  t.after(()=>folder.remove());
  writeFileSync(join(folder.path,"claude.cmd"),"@echo got %1\r\n");
  assert.equal(execute(join(folder.path,"claude.cmd"),["update"]).trim(),"got update");
});
