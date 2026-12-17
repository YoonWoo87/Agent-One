// 난이도별 팀원 파일의 생성과 비서 본 대화의 직접 작업 차단을 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {installTeam,readTiers,renderTeam,teamRule,teams} from "../../packages/profile-binding/team-agents.mts";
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
    assert.match(text,new RegExp(`\nmodel: ${{light:"haiku",standard:"sonnet",deep:"opus"}[member.tier]}\n`));
    assert.match(text,/\nmaxTurns: \d+\ntools: (?:Read|Grep|Glob|Bash|Edit|Write|, )+\n---\n/);
    assert.equal(/Edit|Write/.test(member.tools),Boolean(member.writes));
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
});

test("each PM with a team is told whom to use and when, and a role without one is not",()=>{
  assert.match(teamRule("ui_ux_pm")!,/ui-scout[\s\S]*ui-builder[\s\S]*ui-critic/u);
  assert.match(teamRule("quant_pm")!,/quant-scout[\s\S]*quant-modeler[\s\S]*quant-verifier/u);
  assert.equal(teamRule("audit_pm"),undefined);
  assert.equal(teamRule("secretary"),undefined);
});

// 깊은 판단 팀원은 SOUL의 팀원 활용 절이 언제 쓰는지 알려 줄 때만 쓰인다. 팀에 deep 팀원이 있으면 그 역할 SOUL이 이름과 조건을 적어야 한다.
test("a role whose team has a deep member says in its SOUL template when to use it",()=>{
  for (const [role,members] of Object.entries(teams)) {
    const deep=members.find(member=>member.tier==="deep");
    if (!deep) continue;
    const soul=readFileSync(join(import.meta.dirname,"..","..","profiles","roles",role,"SOUL.template.md"),"utf8");
    assert.match(soul,new RegExp("`"+deep.name+"`"),`${role} SOUL must name ${deep.name}`);
    assert.match(soul,/`deep` 배정이거나 `standard` 시도로/u,`${role} SOUL must say when to use ${deep.name}`);
  }
});
