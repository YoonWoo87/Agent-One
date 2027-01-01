// Item 점검기가 상태별 시간에 맞춰 멈춘 Item만 담당 대화에 한 번씩 알리는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {LIMITS,checkItems,closableChats,findIssues,prNumbers,successors} from "../../packages/runtime/item-health.mjs";

const SECRETARY="318f3493-5863-4ee8-b259-bb107e736b98", OT="83c661c7-bf62-42ac-bc4b-8e3c853cb1b0";
const NOW=Date.UTC(2026,11,19,3), H=3600_000;
const item=(number,fields={})=>({uid:`u${number}`,number,title:`Item ${number}`,status:"in_progress",owner:{botId:SECRETARY},
  chat:{id:"travel",title:"여행 · Claude"},links:[],lastEventId:`e${number}`,createdAt:NOW-H,updatedAt:NOW-H,...fields});
const rules=(items,extra={})=>Object.fromEntries(findIssues({items,secretary:SECRETARY,tag:"v2",now:NOW,...extra}).issues.map(issue=>[issue.item.number,issue.rule]));

test("Agent-One PR numbers come from links and from Agent-One text only",()=>{
  assert.deepEqual(prNumbers(item(1,{title:"PR #213: 안전선 확인"}),"Agent-One GitHub 자동 처리"),[213]);
  assert.deepEqual(prNumbers(item(1,{title:"PR #12 여행 화면"}),"여행 · Claude"),[]);
  assert.deepEqual(prNumbers(item(1,{links:[{kind:"pr",ref:"https://github.com/YoonWoo87/Agent-One/pull/239"}]})),[239]);
});

test("a handed-over Item is found from the Item that took it",()=>{
  const map=successors([item(196,{description:"Item 195를 이어받은 새 대화용 Item."}),item(143,{title:"V2 마무리 (이전 126)"})]);
  assert.equal(map.get(195),196);
  assert.equal(map.get(126),143);
});

test("each state is checked after its own time",()=>{
  const items=[
    item(1,{updatedAt:NOW-3*H}),                                                     // 진행 중, 3시간 조용함
    item(2,{updatedAt:NOW-3*H,links:[{kind:"dispatch",ref:"d",state:"running"}]}), // 돌고 있는 작업이 있으면 일하는 중
    item(10,{updatedAt:NOW-3*H,links:[{kind:"automation",active:true}]}),          // 예약만 있으면 대기로 바꿔야 한다
    item(3,{status:"waiting",updatedAt:NOW-7*H}),                                   // 예약 없는 대기 7시간
    item(4,{status:"waiting",updatedAt:NOW-5*H}),                                   // 아직 6시간 전
    item(11,{status:"waiting",updatedAt:NOW-30*H,wait:{text:"Agent-One [item:212:uid-212] Item 212이 끝나면 재개 · 종결 확인"}}), // 다른 Item 대기는 런타임이 깨운다
    item(12,{status:"waiting",updatedAt:NOW-30*H,wait:{text:"Agent-One 대기 · 2026-12-20 09:05까지 · V3 자동 작업"}}), // 시각을 정한 대기도 런타임이 깨운다
    item(5,{status:"in_progress",createdAt:NOW-30*H,updatedAt:NOW-H}),              // 하루 넘게 진행 중
    item(6,{status:"planned",updatedAt:NOW-30*H}),                                  // 비서 예정 Item은 런타임이 첫날 본다
    item(7,{status:"planned",updatedAt:NOW-30*H,owner:{botId:OT}}),                 // 다른 봇 예정 Item은 여기서 본다
    item(8,{status:"planned",updatedAt:NOW-8*24*H}),                                // 일주일 넘은 예정
    item(9,{status:"needs_you",updatedAt:NOW-30*H}),                                // 소유자 답은 깨우지 않는다
  ];
  assert.deepEqual(rules(items),{1:"idle_working",10:"idle_working",3:"quiet_waiting",5:"long_working",7:"planned_stale",8:"planned_stale"});
  assert.deepEqual(findIssues({items,secretary:SECRETARY,tag:"v2",now:NOW}).owner.map(row=>row.number),[9]);
});

test("a merged PR, an update and repeated checks are named before the time rules",()=>{
  const prs=new Map([[213,{state:"closed",merged:true,at:"2026-12-18T16:29:18Z"}]]);
  const items=[
    item(192,{status:"waiting",title:"PR #213: 안전선",chat:{id:"gh",title:"Agent-One GitHub 자동 처리"},updatedAt:NOW-30*H}),
    item(179,{links:[{kind:"automation",active:true,name:"여행 179 범위 승인 결함 수정 확인"}]}),
    item(180,{links:Array.from({length:6},()=>({kind:"automation",active:false}))}),
    item(195,{status:"planned"}),item(196,{description:"Item 195를 이어받은 새 대화용 Item."}),
  ];
  assert.deepEqual(rules(items,{prs,lastTag:"v1"}),{192:"pr_done",179:"agent_one_updated",180:"repeated_checks",195:"superseded"});
  assert.equal(rules(items,{prs,lastTag:"v2"})[179],undefined);
  // 반복 알림은 5, 10, 20개째마다 한 번이다.
  const key=count=>findIssues({items:[item(1,{links:Array.from({length:count},()=>({kind:"automation"}))})],secretary:SECRETARY,tag:"v2",now:NOW}).issues[0].key;
  assert.equal(key(5),key(9));
  assert.notEqual(key(9),key(10));
  assert.equal(key(10),key(19));
});

test("a chat with no open Item is listed as closable after a quiet day, but assignment chats are not",()=>{
  const chats=[{id:"home",home:true},{id:"busy",lastActivityAt:0},{id:"old",title:"V2",lastActivityAt:NOW-2*24*H},{id:"new",lastActivityAt:NOW-H},
    {id:"pm",title:"Agent-One BISEO: [개발] travel · 화면 수정",lastActivityAt:NOW-2*24*H}];
  assert.deepEqual(closableChats(chats,[item(1,{chat:{id:"busy"}})],NOW).map(chat=>chat.id),["old"]);
});

test("only waits for an Agent-One fix wake an Item after an update, and webhook automations are not repeated checks",()=>{
  const waits=[item(1,{links:[{kind:"automation",active:true,name:"Agent-One 결함 수정 확인"}]}),
    item(2,{links:[{kind:"automation",active:true,name:"Agent-One BISEO 회신 확인"}]}),
    item(3,{links:Array.from({length:6},()=>({kind:"automation",active:true,on:{webhook:"github"}}))})];
  assert.deepEqual(rules(waits,{lastTag:"v1"}),{1:"agent_one_updated"});
});

test("findings go once to the Item's chat, or to Home when that chat is closed",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"item-health-"));
  const statePath=join(dir.path,"item-health.json"), sent=[];
  const prs={213:{state:"closed",merged:true,at:"2026-12-18T16:29:18Z"}};
  const run=(file,args)=>{
    const key=args.slice(0,3).join(" ");
    if (file==="gh") return JSON.stringify(prs[Number(args[1].split("/").at(-1))]);
    if (key==="bot list --json") return JSON.stringify({ok:true,result:{bots:[{id:SECRETARY,name:"Agent-One BISEO"},{id:OT,name:"Agent-One 독립 OT"},{id:"63efb4a3-d320-4382-9cb3-565091a7b66b",name:"워크스페이스 정리"}]}});
    if (key===`bot chats --bot`) return JSON.stringify({ok:true,result:{chats:args[3]===SECRETARY
      ? [{id:"home",home:true},{id:"travel",title:"여행 · Claude",lastActivityAt:NOW},{id:"gh",title:"Agent-One GitHub 자동 처리",closed:true}]
      : [{id:"ot-home",home:true},{id:"ot",title:"V3",lastActivityAt:NOW}]}});
    if (key===`bot item list`) return JSON.stringify({ok:true,result:{items:args[4]===SECRETARY
      ? [item(192,{status:"waiting",title:"PR #213: 안전선",chat:{id:"gh",title:"Agent-One GitHub 자동 처리"}}),item(180,{updatedAt:NOW-3*H}),item(9,{status:"needs_you",updatedAt:NOW-30*H})]
      : [item(170,{status:"planned",owner:{botId:OT},chat:{id:"ot"},updatedAt:NOW-3*24*H})]}});
    if (args[0]==="agent") { sent.push({chat:args[2],text:args[3]}); return JSON.stringify({ok:true,result:{status:"accepted"}}); }
    throw new Error("unexpected "+args.join(" "));
  };
  const first=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW});
  assert.deepEqual(first.delivered.map(row=>[row.item,row.rule,row.chat]),
    [[192,"pr_done","home"],[180,"idle_working","travel"],[170,"planned_stale","ot"]]);
  assert.equal(sent.length,4);
  assert.match(sent.find(row=>row.chat==="orca_session_id:home" && row.text.startsWith("[Item 점검] ")).text,/PR #213이 병합됐습니다/u);
  assert.match(sent.at(-1).text,/하루 넘게 소유자 답을 기다리는 Item:\n- Item 9/u);
  assert.equal(checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW+10_000}).state,"recent");
  const again=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW+LIMITS.run});
  assert.deepEqual(again.delivered,[]);
  assert.equal(again.digest,null);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).tag,"v2");
});

test("a finding for a chat stopped by a usage limit is kept until the limit clears",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"item-health-"));
  const statePath=join(dir.path,"item-health.json"), sent=[];
  const run=(file,args)=>{
    const key=args.slice(0,3).join(" ");
    if (key==="bot list --json") return JSON.stringify({ok:true,result:{bots:[{id:SECRETARY,name:"Agent-One BISEO"}]}});
    if (key==="bot chats --bot") return JSON.stringify({ok:true,result:{chats:[{id:"travel",title:"여행 · Claude",lastActivityAt:NOW}]}});
    if (key==="bot item list") return JSON.stringify({ok:true,result:{items:[item(180,{updatedAt:NOW-3*H,chat:{id:"travel"}})]}});
    if (args[0]==="agent") { sent.push(args[2]); return JSON.stringify({ok:true,result:{status:"accepted"}}); }
    throw new Error("unexpected "+args.join(" "));
  };
  const check=(now,stopped)=>checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now,chatStopped:()=>stopped});
  assert.deepEqual(check(NOW,true).delivered,[]);
  assert.deepEqual(sent,[]);
  assert.equal(check(NOW+LIMITS.run,false).delivered.length,1);
  assert.deepEqual(sent,["orca_session_id:travel"]);
});

test("a failed send is retried later without repeating the chats that already got it, and the digest lists each chat once",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"item-health-"));
  const statePath=join(dir.path,"item-health.json"), sent=[];
  let broken=true;
  const quietChats=Array.from({length:12},(_,n)=>({id:`q${n}`,title:`조용한 대화 ${n}`,lastActivityAt:NOW-3*24*H}));
  const run=(file,args)=>{
    const key=args.slice(0,3).join(" ");
    if (key==="bot list --json") return JSON.stringify({ok:true,result:{bots:[{id:SECRETARY,name:"Agent-One BISEO"}]}});
    if (key==="bot chats --bot") return JSON.stringify({ok:true,result:{chats:[{id:"home",home:true},{id:"a"},{id:"b"},...quietChats]}});
    if (key==="bot item list") return JSON.stringify({ok:true,result:args.includes("--cursor")
      ? {items:[item(2,{chat:{id:"b"},updatedAt:NOW-3*H})]}
      : {items:[item(1,{chat:{id:"a"},updatedAt:NOW-3*H})],nextCursor:"next"}});
    if (args[0]==="agent") {
      if (args[2]==="orca_session_id:b" && broken) throw new Error("session closed");
      sent.push(args[2]); return JSON.stringify({ok:true,result:{status:"accepted"}});
    }
    throw new Error("unexpected "+args.join(" "));
  };
  const first=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW});
  assert.deepEqual(first.delivered.map(row=>row.item),[1]);
  assert.deepEqual(first.failed.map(row=>row.chat),["b"]);
  assert.equal(first.digest.chats,12);
  assert.equal(sent.filter(chat=>chat==="orca_session_id:home").length,1);
  broken=false;
  const later=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW+2*24*H});
  assert.deepEqual(later.delivered.map(row=>row.item),[2]);
  assert.equal(later.digest,null);
  assert.deepEqual(sent,["orca_session_id:a","orca_session_id:home","orca_session_id:b"]);
});

// Item 180(2026-12-19)의 실제 기록 모양: 카드가 거부돼 비서가 댓글로 승인을 청했고, 바로 뒤에 Agent-One 막힘 기록이 붙었다.
const bot={kind:"bot",botId:SECRETARY,chatId:"travel"};
const asking=[
  {id:"e5387",kind:"commented",actor:bot,data:{text:"483ea003 운영 확인 결과(개발 PM). 표를 만드는 일은 운영 DB 변경이라 스크립트와 sha256이 준비되면 한 번에 승인을 여쭙겠습니다."}},
  {id:"e5392",kind:"commented",actor:bot,data:{text:"소유자 승인 요청 — 운영 DB에 빠진 새 표 적용 (Agent-One이 승인 질문 등록을 거부해 댓글로 요청합니다)"}},
  {id:"e5393",kind:"commented",actor:bot,data:{text:"차단됨 (blocked_no_wake)\n확인되지 않은 근거 — 현재 실행 또는 검증된 회신 경로 없음"}},
  {id:"e5394",kind:"status",actor:bot,data:{from:"waiting",to:"waiting",note:"Agent-One 막힘"}}];

test("a question the secretary asked in a plain comment is found, but not once answered, carded or followed by its own decision",async()=>{
  const {hiddenAsk}=await import("../../packages/runtime/item-health.mjs");
  const owned=item(180,{status:"waiting"});
  assert.equal(hiddenAsk(owned,asking)?.id,"e5392");
  assert.equal(hiddenAsk(owned,[...asking,{id:"e5416",kind:"commented",actor:{kind:"owner"},data:{text:"승인",plain:true}}]),undefined);
  assert.equal(hiddenAsk(owned,[...asking,{id:"e5395",kind:"commented",actor:bot,data:{text:"비서 결정 — 다음 판에 함께 적용한다."}}]),undefined);
  assert.equal(hiddenAsk(owned,[{...asking[1],data:{...asking[1].data,ask:{questions:[{prompt:"적용할까요?"}]}}}]),undefined);
  // 다른 봇이 단 글은 이 Item의 질문이 아니다.
  assert.equal(hiddenAsk(owned,[{...asking[1],actor:{kind:"bot",botId:OT}}]),undefined);
  assert.equal(hiddenAsk(owned,[asking[0]]),undefined);
});

test("a hidden comment question is sent once to the Item's chat to post it as a card",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"item-health-"));
  const statePath=join(dir.path,"item-health.json"), sent=[], shows=[];
  let events=asking;
  const run=(file,args)=>{
    const key=args.slice(0,3).join(" ");
    if (key==="bot list --json") return JSON.stringify({ok:true,result:{bots:[{id:SECRETARY,name:"Agent-One BISEO"}]}});
    if (key==="bot chats --bot") return JSON.stringify({ok:true,result:{chats:[{id:"home",home:true},{id:"travel",lastActivityAt:NOW}]}});
    if (key==="bot item list") return JSON.stringify({ok:true,result:{items:[item(180,{status:"waiting",lastEventId:events.at(-1).id,updatedAt:NOW-10*60_000,
      links:[{kind:"automation",active:true}]})]}});
    if (key==="bot item show") { shows.push(args.slice(3)); return JSON.stringify({ok:true,result:{item:{},events}}); }
    if (args[0]==="agent") { sent.push(args[3]); return JSON.stringify({ok:true,result:{status:"accepted"}}); }
    throw new Error("unexpected "+args.join(" "));
  };
  const first=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW});
  assert.deepEqual(first.delivered.map(row=>[row.item,row.rule]),[[180,"hidden_ask"]]);
  assert.deepEqual(shows,[["180","--after","e5384","--json"]]);
  assert.match(sent[0],/댓글\(e5392\)로 물었습니다[^\n]*approvalQuestion/u);
  // 기록이 그대로면 다시 읽지도 보내지도 않는다.
  const again=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW+LIMITS.run});
  assert.deepEqual(again.delivered,[]);
  assert.equal(shows.length,1);
  // 소유자가 답하면 기록이 바뀌어 다시 읽고, 숨은 질문이 없으니 보내지 않는다.
  events=[...asking,{id:"e5416",kind:"commented",actor:{kind:"owner"},data:{text:"승인",plain:true}}];
  const answered=checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now:NOW+2*LIMITS.run});
  assert.deepEqual(answered.delivered,[]);
  assert.equal(shows.length,2);
});

test("a GitHub reply Orca did not wake the Item for is found once, and the owner's own comment is not a reply",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"item-health-"));
  const statePath=join(dir.path,"item-health.json"), sent=[], at=NOW-3*H;
  const waits=(number,subject)=>item(number,{status:"waiting",wait:{text:"Agent-One [automation:w] 답 대기",at},
    links:[{kind:"automation",ref:"w",active:true,on:[{source:"github",event:"comment",subject}]}]});
  const comment=(id,user,created)=>({id,user:{id:user},created_at:new Date(created).toISOString(),html_url:`https://example.test/${id}`});
  const comments={181:[comment(1,7,at-H),comment(2,7,at+H),comment(3,1,at+2*H)],182:[comment(4,7,at-H),comment(5,1,at+H)]};
  const run=(file,args)=>{
    const key=args.slice(0,3).join(" ");
    if (file==="gh" && args[1]==="user") return JSON.stringify({id:1});
    if (file==="gh") return JSON.stringify(comments[/^repositories\/20\/issues\/(\d+)\/comments\?/u.exec(args[1])[1]]);
    if (key==="bot list --json") return JSON.stringify({ok:true,result:{bots:[{id:SECRETARY,name:"Agent-One BISEO"}]}});
    if (key==="bot chats --bot") return JSON.stringify({ok:true,result:{chats:[{id:"travel",lastActivityAt:NOW}]}});
    if (key==="bot item list") return JSON.stringify({ok:true,result:{items:[waits(314,"github:10:20:181"),waits(331,"github:10:20:182")]}});
    if (args[0]==="agent") { sent.push(args[3]); return JSON.stringify({ok:true,result:{status:"accepted"}}); }
    throw new Error("unexpected "+args.join(" "));
  };
  const check=now=>checkItems({statePath,tag:"v2",botId:SECRETARY,orca:"orca",gh:"gh",run,now,chatStopped:()=>false}).delivered.map(row=>[row.item,row.rule]);
  assert.deepEqual(check(NOW),[[314,"reply_missed"]]);
  assert.match(sent[0],/https:\/\/example\.test\/2\)/u);
  assert.deepEqual(check(NOW+LIMITS.run),[]);
});
