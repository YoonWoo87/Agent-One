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

test("a chat with no open Item is listed as closable after a quiet day",()=>{
  const chats=[{id:"home",home:true},{id:"busy",lastActivityAt:0},{id:"old",title:"V2",lastActivityAt:NOW-2*24*H},{id:"new",lastActivityAt:NOW-H}];
  assert.deepEqual(closableChats(chats,[item(1,{chat:{id:"busy"}})],NOW).map(chat=>chat.id),["old"]);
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
