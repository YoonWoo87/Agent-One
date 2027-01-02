// 난이도별 팀원 파일의 생성과 비서 본 대화의 직접 작업 차단을 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {installTeam,readTiers,renderTeam,compactTeamRule,teamRule,teams} from "../../packages/profile-binding/team-agents.mts";
import {secretaryPolicy} from "../../packages/runtime/orca-wait-command-hook.mjs";

const scratch=()=>{
  const directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"team-agents-"));
  return Object.assign(directory,{home:directory.path});
};

test("every team member has its tier's model, a turn limit and no way to start more agents",()=>{
  const names=Object.values(teams).flat().map(({name})=>name);
  assert.equal(new Set(names).size,names.length);
  for (const role of Object.keys(teams)) for (const {provider,path,text} of renderTeam(role,readTiers())) {
    if (provider!=="claude") continue;
    const member=teams[role].find(({name})=>path.endsWith(`/${name}.md`))!;
    assert.match(text,new RegExp(`\nmodel: ${{light:"haiku",standard:"sonnet",deep:"opus",critical:"fable"}[member.tier]}\n`));
    assert.match(text,/\nmaxTurns: \d+\ntools: (?:Read|Grep|Glob|Bash|Edit|Write|, )+\n---\n/);
    assert.equal(/Edit|Write/.test(member.tools),Boolean(member.writes));
    // 명령을 실행하는 팀원만 저장된 문맥이 사라지기 전에 나눠 기다리게 한다.
    assert.equal(text.includes("명령 하나를 3분 넘게 기다리지 않는다"),member.tools.includes("Bash"));
  }
  assert.deepEqual(renderTeam("ot",readTiers()),[]);
});

test("installation updates generated files and keeps the owner's edits",()=>{
  using directory=scratch();
  const {home}=directory;
  const table=join(home,"providers.json"), builder=join(home,".claude/agents/dev-builder.md"), scout=join(home,".claude/agents/dev-scout.md");
  assert.ok(installTeam(home,"software_pm",readTiers()).every(({state})=>state==="installed"));
  writeFileSync(builder,readFileSync(builder,"utf8")+"Owner's note\n");
  writeFileSync(table,JSON.stringify({general:["claude"],providers:{claude:{light:{model:"fixture-light",effort:"low"}}}}));
  const second=installTeam(home,"software_pm",readTiers(table));
  assert.deepEqual(second.filter(({state})=>state==="preserved").map(({path})=>path),[".claude/agents/dev-builder.md"]);
  assert.match(readFileSync(scout,"utf8"),/model: fixture-light\neffort: low/);
  assert.match(readFileSync(builder,"utf8"),/Owner's note/);
  writeFileSync(table,JSON.stringify({providers:{claude:{deep:{model:"x\ntools: Agent",effort:"low"}}}}));
  assert.throws(()=>readTiers(table),/Invalid claude deep model setting/);
});

test("the secretary's main chat delegates edits and starts only its own helpers",()=>{
  using directory=scratch();
  const {home}=directory;
  const project=join(homedir(),"synthetic-project","app.ts");
  const use=(tool_name:string,tool_input:object,extra={})=>secretaryPolicy({hook_event_name:"PreToolUse",cwd:home,tool_name,tool_input,...extra},home);
  assert.equal(use("Write",{file_path:project}),null,"Bots without helpers keep their tools");
  assert.match(use("Agent",{subagent_type:"biseo-lookup"})!,/PM/);
  installTeam(home,"secretary",readTiers());
  for (const name of ["biseo-lookup","biseo-helper"]) assert.equal(use("Agent",{subagent_type:name}),null);
  for (const name of ["general-purpose","dev-builder",undefined]) assert.match(use("Agent",{subagent_type:name})!,/PM/);
  assert.match(use("Agent",{subagent_type:"biseo-helper"},{agent_id:"a1"})!,/PM/);
  for (const tool of ["Edit","Write"]) assert.match(use(tool,{file_path:project})!,/biseo-helper/);
  assert.match(use("NotebookEdit",{notebook_path:project})!,/biseo-helper/);
  assert.match(use("Write",{})!,/biseo-helper/);
  assert.match(use("Write",{file_path:join(home,"..","..","..","app.ts")},{cwd:home})!,/biseo-helper/);
  assert.equal(use("Write",{file_path:project},{agent_id:"a1",agent_type:"biseo-helper"}),null);
  assert.equal(use("Write",{file_path:"memory/note.md"}),null);
  for (const own of [".claude/settings.json",".CODEX/hooks.json",".agents/agent-one-role-policy.mjs"])
    assert.match(use("Write",{file_path:join(home,own)})!,/biseo-helper/);
  assert.equal(use("Write",{file_path:join(homedir(),".claude","projects","synthetic","memory","note.md")}),null);
  assert.equal(use("Write",{file_path:join(tmpdir(),"comment.md")}),null);
  assert.match(use("Bash",{command:"orca orchestration worker-start --task x"},{agent_id:"a1"})!,/PM/);
  // 소유자에게 묻는 질문은 종류를 확인하는 advance_item으로만 올린다.
  for (const command of ["orca bot item set 12 --status needs-you --comment x --ask '닫을까요?' --option 닫기",
    "orca bot item set 12 --ask=배포할까요?","orca bot item set 12 --status=needs-you"])
    assert.match(use("Bash",{command})!,/approvalKind/u,command);
  assert.equal(use("Bash",{command:"orca bot item set 12 --status in-progress --comment 'needs-you 표시는 하지 않음'"}),null);
});

test("each PM with a team is told whom to use and when, and a role without one is not",()=>{
  assert.match(teamRule("ui_ux_pm")!,/ui-scout[\s\S]*ui-builder[\s\S]*ui-critic/u);
  assert.match(teamRule("quant_pm")!,/quant-scout[\s\S]*quant-modeler[\s\S]*quant-verifier/u);
  assert.equal(teamRule("secretary"),undefined);
});

// 모든 PM 팀은 같은 네 직급을 갖고, PM은 직접 일하지 않고 나눠 맡긴다.
test("every PM team has one member of each grade and the rule names them by grade",()=>{
  for (const role of ["software_pm","ui_ux_pm","quant_pm","audit_pm"]) {
    const byTier=Object.groupBy(teams[role],({tier})=>tier);
    assert.deepEqual(Object.keys(byTier).sort(),["critical","deep","light","standard"],role);
    assert.equal(byTier.deep!.length,1);
    assert.equal(byTier.critical!.length,1);
    assert.equal(teams[role].filter(({writes,turns})=>writes && !turns).length,1,role);
    const rule=teamRule(role)!;
    for (const {name} of teams[role].filter(({turns})=>!turns)) assert.ok(rule.includes(name),role+" "+name);
    assert.match(rule,/You plan, assign and check[\s\S]*수석연구원[\s\S]*model line/u);
  }
  assert.match(renderTeam("audit_pm",readTiers()).find(({path})=>path.endsWith("audit-chief.md"))!.text,/수석연구원, critical/u);
});

test("each PM template lets the 책임연구원 be used once, and the secretary names the basis a critical assignment needs",()=>{
  const roles=join(import.meta.dirname,"..","..","profiles","roles");
  const text=(role:string)=>readFileSync(join(roles,role,"SOUL.template.md"),"utf8");
  for (const [role,prefix] of [["software_pm","dev"],["ui_ux_pm","ui"],["quant_pm","quant"],["audit_pm","audit"]])
    assert.match(text(role),new RegExp(`선임연구원이 결론을 내지 못했을 때만 \`${prefix}-investigator\`\\(책임연구원\\)를 한 번 쓴다`,"u"),role);
  assert.doesNotMatch(text("audit_pm"),/대조은/u);
  assert.match(text("secretary"),/`tierBasis`/u);
});

test("the secretary does not ask the owner to change a model or provider when its chat is stuck, and closes a moved Item on checked evidence",()=>{
  const text=readFileSync(join(import.meta.dirname,"..","..","profiles","roles","secretary","SOUL.template.md"),"utf8");
  assert.match(text,/소유자에게 모델이나 공급자를 바꿔 달라고 묻지 않는다/u);
  assert.match(text,/`chat_turn_failed`\)로 멈췄으면/u);
  assert.match(text,/`list_stuck_item_chats`로 그 Item을 찾아 `transfer_item_chat`으로 옮겨 이어간다/u);
  assert.match(text,/유료 추가 크레딧은 소유자 승인 없이 쓰지 않는다/u);
  assert.match(text,/옮긴 Item도 완료 근거를 확인했으면 `basis`와 `evidence`로 닫는다/u);
  assert.doesNotMatch(text,/확인된 완료 근거|인계 카드와 함께 옮겨|gpt-|claude-/u);
});

test("the secretary puts small requests into the release Item for one assignment to fix and ship, and runs large features side by side",()=>{
  const text=readFileSync(join(import.meta.dirname,"..","..","profiles","roles","secretary","SOUL.template.md"),"utf8");
  assert.match(text,/작은 요청은 따로 Item을 만들지 않는다/u);
  assert.match(text,/"검증 끝, 다음 배포에 포함"이라고 보고하고 운영에 반영됐다고 말하지 않는다/u);
  assert.match(text,/개발 PM 배정 하나에 원인 확인과 수정부터 배포 파일까지 모두 맡긴다/u);
  assert.match(text,/다른 Item의 배포나 묶음 잠금은 시작 조건이 아니다/u);
  assert.match(text,/`item_progress` 결과에 `split`이 있으면/u);
});

test("members who build run only the tests of what they changed, and audit members keep the scope they were given",()=>{
  for (const [role,file] of [["software_pm","dev-builder.md"],["ui_ux_pm","ui-builder.md"],["quant_pm","quant-modeler.md"]])
    assert.match(renderTeam(role,readTiers()).find(({path})=>path.endsWith(file))!.text,/실패한 시험만 다시 돌려 고치고[\s\S]*전체 시험은 지시에 있을 때만/u);
  for (const {text} of renderTeam("audit_pm",readTiers())) assert.doesNotMatch(text,/전체 시험은 지시에 있을 때만/u);
});

test("the secretary builds screen choices first and decides doubtful questions by whether they can be undone",()=>{
  const text=readFileSync(join(import.meta.dirname,"..","..","profiles","roles","secretary","SOUL.template.md"),"utf8");
  assert.match(text,/화면 배치·문구·색·동작과 제품 결정도 묻지 않는다/u);
  assert.match(text,/물을지 애매하면 되돌릴 수 있는지로 가른다/u);
  assert.match(text,/질문을 올려도 Item을 세우지 않는다/u);
  assert.doesNotMatch(text,/애매하면 묻는 쪽/u);
});

// 닫기 거절 조건은 코드(closeBlockedBy)와 같아야 한다. 회신 없는 옛 배정 기록은 닫기를 막지 않는다.
test("secretary close rule matches what complete_existing_item refuses",()=>{
  const text=readFileSync(join(import.meta.dirname,"..","..","profiles","roles","secretary","SOUL.template.md"),"utf8");
  assert.doesNotMatch(text,/끝나지 않은 배정이 있으면 닫지 않는다/u);
  assert.match(text,/담당이 지금 일하고 있거나 아직 읽지 않은 회신이 있으면 닫지 않는다/u);
  assert.match(text,/회신 없이 남은 배정 기록은 닫기를 막지 않고/u);
});

test("a project with shared notes has the runner merge and test, and uses the reviewer only for sensitive changes",()=>{
  const rule=compactTeamRule("software_pm")!;
  for (const name of ["dev-scout","dev-builder","dev-runner","dev-reviewer","dev-investigator","dev-chief"]) assert.ok(rule.includes(name),name);
  assert.match(rule,/dev-reviewer only when release\.sensitive is not empty/u);
  assert.doesNotMatch(rule,/before you reply/u);
  assert.ok(compactTeamRule("quant_pm")!.endsWith(teamRule("quant_pm")!));
  assert.equal(compactTeamRule("wiki"),undefined);
  // 쪽지를 읽으라는 말은 모든 공급자의 팀원 파일에 같게 들어간다.
  const files=renderTeam("software_pm",readTiers());
  for (const {path,text} of files) assert.match(text,/작업 쪽지\(handoff 폴더의 \.md\) 경로가 있으면 가장 먼저 읽고/u,path);
  const runner=files.find(({path})=>path.endsWith("dev-runner.md"))!.text;
  assert.match(runner,/model: haiku\n[\s\S]*maxTurns: 60/u);
  // 완료 표시 파일의 경로를 잘못 짚은 대기가 한 시간 동안 깨어나지 않았다(2027-01-01 여행 1.42).
  assert.match(runner,/끝났음을 알리는 파일의 전체 경로/u);
  // 배포 준비에 15분을 주어 마지막 단계에서 멈추고 처음부터 다시 돌렸다(2027-01-02 여행 371).
  assert.match(runner,/timeout을 가장 길게/u);
  assert.match(rule,/background wait end by itself within 10 minutes/u);
  // 담당이 sleep으로 기다려 끝난 팀원의 답을 5분씩 늦게 보았다(2027-01-02 여행 372).
  assert.match(rule,/end the turn: their answer wakes you at once/u);
  assert.doesNotMatch(runner,/실패한 시험만 다시 돌려 고치고/u);
});
