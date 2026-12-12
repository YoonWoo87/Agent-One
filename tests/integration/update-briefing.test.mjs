// 업데이트 브리핑이 판본마다 한 번, 같은 업데이트 소식 대화로 가는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {SUBJECT,briefingBody,deliverBriefing,findChat,pickReleases,requestCleanup,tagForCommit,userNotes} from "../../packages/runtime/update-briefing.mjs";

const BOT="318f3493-5863-4ee8-b259-bb107e736b98";
const tags=["agent-one-windows-x64-v1.1.20","agent-one-windows-x64-v1.1.19","agent-one-v1.1.16","agent-one-v1.1.9","dashboard-v0.1.9","agent-one-intake-74"];

test("releases after the last briefing are picked oldest first, once per version and per OS",()=>{
  const both=["agent-one-v1.2.3","agent-one-windows-x64-v1.2.3","agent-one-v1.2.2","agent-one-windows-x64-v1.2.4"];
  assert.deepEqual(pickReleases(both,"agent-one-v1.2.1","agent-one-windows-x64-v1.2.4").map(row=>row.tag),["agent-one-v1.2.2","agent-one-windows-x64-v1.2.3","agent-one-windows-x64-v1.2.4"]);
  assert.deepEqual(pickReleases(both,"agent-one-v1.2.1","agent-one-v1.2.3","mac").map(row=>row.tag),["agent-one-v1.2.2","agent-one-v1.2.3"]);
  const split=["agent-one-v1.2.2","agent-one-windows-x64-v1.2.3","agent-one-macos-arm64-v1.2.3","agent-one-macos-arm64-v1.2.4"];
  assert.deepEqual(pickReleases(split,"agent-one-v1.2.1","agent-one-macos-arm64-v1.2.4","mac").map(row=>row.tag),["agent-one-v1.2.2","agent-one-macos-arm64-v1.2.3","agent-one-macos-arm64-v1.2.4"]);
  assert.deepEqual(pickReleases(split,"agent-one-v1.2.1","agent-one-windows-x64-v1.2.3").map(row=>row.tag),["agent-one-v1.2.2","agent-one-windows-x64-v1.2.3"]);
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
    return JSON.stringify({ok:true,result:{}});
  };
  return {calls,run,chats};
}

test("the first update asks the Home Chat once, counts the news chat as briefed, then sends there directly",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json"), orca=fake(), base={statePath,botId:BOT,orca:"orca",gh:"gh",run:orca.run};
  const sends=()=>orca.calls.filter(call=>call[1]==="agent");
  const first=deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19",now:0});
  assert.deepEqual([first.state,first.home],["requested","home"]);
  const command=/^orca orchestration send .+$/mu.exec(orca.chats[0].lastAsked)[0];
  assert.match(command,new RegExp(`--to bot:${BOT} --chat new --type handoff --subject 'Agent-One 업데이트 소식' --body-file '.+briefing\\.md'$`,"u"));
  // 비서가 아직 대화를 열지 않았으면 하루 동안 다시 부탁하지 않는다.
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19",now:3600_000}).state,"waiting");
  assert.equal(sends().length,1);
  // 대화가 생기면 그 첫 메시지가 무엇으로 보이든 브리핑을 받은 것으로 본다.
  orca.chats.push({id:"news",title:SUBJECT,lastActivityAt:1,lastAsked:"──── From: Agent-One BISEO ────"});
  assert.deepEqual(Object.values(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19",now:7200_000})).slice(0,3),["briefed","agent-one-windows-x64-v1.1.19","news"]);
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19"}).state,"already_briefed");
  assert.equal(sends().length,1);
  const second=deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.20"});
  assert.deepEqual([second.state,second.chat,second.versions],["briefed","news",["agent-one-windows-x64-v1.1.20"]]);
  assert.equal(sends().length,2);
  assert.ok(orca.chats[1].lastAsked.startsWith("[agent-one-windows-x64-v1.1.20] "));
  assert.doesNotMatch(orca.chats[1].lastAsked,/서명/u);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).briefed,"agent-one-windows-x64-v1.1.20");
});

test("a Home Chat request is repeated only after a day, and a newer version found meanwhile is still sent",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json"), orca=fake(), base={statePath,botId:BOT,orca:"orca",gh:"gh",run:orca.run};
  deliverBriefing({...base,toTag:"agent-one-v1.1.16",now:0});
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19",now:1000}).state,"waiting");
  assert.equal(deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.19",now:25*3600_000}).state,"requested");
  orca.chats.push({id:"news",title:SUBJECT,lastActivityAt:1});
  const result=deliverBriefing({...base,toTag:"agent-one-windows-x64-v1.1.20",now:26*3600_000});
  assert.deepEqual([result.state,result.versions],["briefed",["agent-one-windows-x64-v1.1.20"]]);
  assert.throws(()=>deliverBriefing({...base,botId:"x; rm -rf /",toTag:"agent-one-v1.1.16"}),/Invalid secretary/u);
});

test("an unconfirmed earlier send is not repeated when the chat already has it",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json");
  writeFileSync(statePath,JSON.stringify({chat:"news",pending:"agent-one-v1.1.16"}));
  const orca=fake({chats:[{id:"news",title:SUBJECT,lastActivityAt:1,lastAsked:"[agent-one-v1.1.16] Agent-One이 v1.1.16(으)로"}]});
  const result=deliverBriefing({statePath,botId:BOT,orca:"orca",gh:"gh",run:orca.run,toTag:"agent-one-v1.1.16"});
  assert.equal(result.state,"already_briefed");
  assert.equal(orca.calls.filter(call=>call[1]==="agent").length,0);
});

test("a refused send is retried on the next update run",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"briefing-"));
  t.after(()=>folder.remove());
  const statePath=join(folder.path,"briefing.json"), refused=fake({refuse:true});
  // 소식 대화가 없을 때 Home Chat 부탁이 거부되면 아무것도 기록하지 않아 다음에 다시 부탁한다.
  assert.throws(()=>deliverBriefing({statePath,botId:BOT,orca:"orca",gh:"gh",run:refused.run,toTag:"agent-one-v1.1.16"}),/refused/u);
  assert.equal(deliverBriefing({statePath,botId:BOT,orca:"orca",gh:"gh",run:fake().run,toTag:"agent-one-v1.1.16"}).state,"requested");
  // 소식 대화로 직접 보내다 거부되면 판본을 pending으로 남긴다.
  const direct=fake({refuse:true,chats:[{id:"news",title:SUBJECT,lastActivityAt:1}]});
  writeFileSync(statePath,JSON.stringify({chat:"news",briefed:"agent-one-v1.1.9"}));
  assert.throws(()=>deliverBriefing({statePath,botId:BOT,orca:"orca",gh:"gh",run:direct.run,toTag:"agent-one-v1.1.16"}),/refused/u);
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

test("scripts the release does not ship are put to the owner once per list, through the secretary",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"cleanup-"));
  const statePath=join(dir.path,"briefing.json");
  const orca=fake({chats:[{id:"home",title:"Home",home:true,lastActivityAt:0}]});
  const ask=files=>requestCleanup({statePath,folder:"C:\\Updater",files,botId:BOT,orca:"orca",run:orca.run});
  assert.equal(ask(["old.ps1"]).state,"waiting_for_news_chat");
  orca.chats.push({id:"news",title:SUBJECT,lastActivityAt:1});
  assert.equal(ask(["old.ps1","b.mjs","old.ps1"]).state,"requested");
  assert.match(orca.chats[1].lastAsked,/^\[cleanup\][\s\S]*- b\.mjs\n- old\.ps1\n[\s\S]*삭제해도 되는지/u);
  const sent=orca.calls.length;
  assert.equal(ask(["b.mjs","old.ps1"]).state,"already_requested");
  assert.equal(orca.calls.length,sent);
  assert.equal(ask([]).state,"clean");
  assert.equal(ask(["old.ps1"]).state,"requested");
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).chat,"news");
  writeFileSync(statePath,JSON.stringify({chat:"news",pending:"agent-one-windows-x64-v1.1.20"}));
  assert.equal(ask(["old.ps1"]).state,"waiting_for_briefing");
});
