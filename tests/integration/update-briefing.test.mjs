// 업데이트 브리핑이 판본마다 한 번, 같은 업데이트 소식 대화로 가는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {SUBJECT,briefingBody,deliverBriefing,findChat,pickReleases,tagForCommit,userNotes} from "../../packages/runtime/update-briefing.mjs";

const tags=["agent-one-windows-x64-v1.1.20","agent-one-windows-x64-v1.1.19","agent-one-v1.1.16","agent-one-v1.1.9","dashboard-v0.1.9","agent-one-intake-74"];

test("releases after the last briefing are picked oldest first, and only the new one on a first run",()=>{
  assert.deepEqual(pickReleases(tags,"agent-one-v1.1.16","agent-one-windows-x64-v1.1.20").map(row=>row.tag),
    ["agent-one-windows-x64-v1.1.19","agent-one-windows-x64-v1.1.20"]);
  assert.deepEqual(pickReleases(tags,undefined,"agent-one-windows-x64-v1.1.20").map(row=>row.tag),["agent-one-windows-x64-v1.1.20"]);
  assert.throws(()=>pickReleases(tags,undefined,"dashboard-v0.1.9"),/Unknown release tag/u);
});

test("the briefing keeps what changed and leaves out the verification part",()=>{
  const notes=userNotes("## 바뀐 점\r\n\r\n- **고침** 회신을 받습니다.\r\n\r\n## 확인\r\n\r\n- 커밋 abc");
  assert.equal(notes,"## 바뀐 점\n\n- **고침** 회신을 받습니다.");
  const body=briefingBody([{tag:"agent-one-v1.1.21",version:[1,1,21],body:"## 바뀐 점\n\n- **새 기능** 브리핑"}]);
  assert.match(body,/v1\.1\.21/u);
  assert.match(body,/5줄 이내/u);
  assert.match(body,/### v1\.1\.21 \(agent-one-v1\.1\.21\)/u);
  assert.match(body,/CHANGELOG\.md$/u);
});

test("the open update chat is found by its title",()=>{
  const chats=[{id:"a",title:SUBJECT,closed:true,lastActivityAt:9},{id:"b",title:SUBJECT,lastActivityAt:1},{id:"c",title:SUBJECT,lastActivityAt:5},{id:"d",title:"V2"}];
  assert.equal(findChat(chats,"b").id,"b");
  assert.equal(findChat(chats,"a").id,"c");
  assert.equal(findChat([{id:"d",title:"V2"}]),null);
});

function fake({chats=[{id:"home",title:"Home",home:true,lastActivityAt:0}],refuse=false}={}) {
  const calls=[];
  const run=(file,args)=>{
    calls.push([file,...args]);
    if (file==="gh" && args[0]==="api") return tags.join("\n")+"\n";
    if (file==="gh") return JSON.stringify({body:`## 바뀐 점\n\n- **고침** ${args[2]}\n\n## 확인\n\n- 서명`});
    if (args[0]==="bot") return JSON.stringify({ok:true,result:{chats}});
    if (refuse) return JSON.stringify({ok:false,error:{message:"refused"}});
    const chat=chats.find(row=>`orca_session_id:${row.id}`===args[2]);
    chat.lastAsked=args[3];
    // Home Chat에 부탁하면 비서가 명령을 실행해 소식 대화를 연다.
    if (chat.home) chats.push({id:"news",title:SUBJECT,lastActivityAt:1,lastAsked:readFileSync(/--body-file "([^"]+)"/u.exec(args[3])[1],"utf8").slice(0,80)});
    return JSON.stringify({ok:true,result:{}});
  };
  return {calls,run,chats};
}

test("the first update asks the Home Chat to open the news chat, later ones go straight there, once per version",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json"), orca=fake(), base={statePath,botId:"bot-1",orca:"orca",gh:"gh",run:orca.run};
  const sends=()=>orca.calls.filter(call=>call[1]==="agent").map(call=>call[3]);
  const first=deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19"});
  assert.deepEqual([first.state,first.home],["requested","home"]);
  assert.match(orca.chats[0].lastAsked,/--chat new --type handoff --subject "Agent-One 업데이트 소식"/u);
  // 다음 실행은 비서가 연 대화에 이미 맡긴 것을 알아보고 다시 보내지 않는다.
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19"}).state,"already_briefed");
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19"}).state,"already_briefed");
  assert.equal(sends().length,1);
  const second=deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.20"});
  assert.deepEqual([second.state,second.chat,second.versions],["briefed","news",["agent-one-windows-x64-v1.1.20"]]);
  assert.equal(sends().length,2);
  assert.ok(orca.chats[1].lastAsked.startsWith("[agent-one-windows-x64-v1.1.20] "));
  assert.doesNotMatch(orca.chats[1].lastAsked,/서명/u);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).briefed,"agent-one-windows-x64-v1.1.20");
});

test("an unconfirmed earlier send is not repeated when the chat already has it",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json");
  writeFileSync(statePath,JSON.stringify({chat:"news",pending:"agent-one-v1.1.16"}));
  const orca=fake({chats:[{id:"news",title:SUBJECT,lastActivityAt:1,lastAsked:"[agent-one-v1.1.16] Agent-One이 v1.1.16(으)로"}]});
  const result=deliverBriefing({statePath,botId:"bot-1",orca:"orca",gh:"gh",run:orca.run,toTag:"agent-one-v1.1.16"});
  assert.equal(result.state,"already_briefed");
  assert.equal(orca.calls.filter(call=>call[1]==="agent").length,0);
});

test("a refused send leaves the version pending so the next update retries it",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json"), orca=fake({refuse:true});
  assert.throws(()=>deliverBriefing({statePath,botId:"bot-1",orca:"orca",gh:"gh",run:orca.run,toTag:"agent-one-v1.1.16"}),/refused/u);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).pending,"agent-one-v1.1.16");
});

test("a Mac install finds the joint release tag of its installed commit",()=>{
  const commits={"agent-one-v1.1.16":"a".repeat(40),"agent-one-v1.1.9":"b".repeat(40)};
  const calls=[];
  const run=(file,args)=>{ calls.push(args); return args.includes("--paginate") ? tags.join("\n") : commits[args[1].split("/").at(-1)]+"\n"; };
  assert.equal(tagForCommit({commit:"a".repeat(40),gh:"gh",run}),"agent-one-v1.1.16");
  // Windows 전용 태그는 Mac 설치를 가리키지 않으므로 조회하지 않는다.
  assert.ok(!calls.some(args=>args[1]?.includes("windows-x64")));
  assert.throws(()=>tagForCommit({commit:"c".repeat(40),gh:"gh",run}),/No published release/u);
  assert.throws(()=>tagForCommit({commit:"short",gh:"gh",run}),/unknown/u);
});
