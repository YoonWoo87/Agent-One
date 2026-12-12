// 판본이 바뀔 때 팀원 파일과 SOUL의 팀 운영 구간이 사용자 본문을 지키며 맞춰지는지 확인한다.
import assert from "node:assert/strict";
import {existsSync,mkdirSync,mkdtempDisposableSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {syncRoleTeam,syncSoul} from "../../packages/profile-binding/team-sync.mts";

const scratch=()=>mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"team-sync-"));
const template=(rule:string)=>`# 개발 PM\n\n## 핵심 규칙\n\n${rule}\n\n## 팀원 활용\n\n팀원에게 맡긴다.\n\n## 인계 카드\n\n카드를 쓴다.\n\n## 반환 계약\n\n짧게 답한다.\n`;
function release(root:string,name:string,rule:string) {
  const directory=join(root,name,"profiles","roles","software_pm");
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,"SOUL.template.md"),template(rule));
  return join(root,name);
}

test("a SOUL the owner wrote keeps its text and gains the team sections once",()=>{
  using dir=scratch();
  const home=join(dir.path,"bot"), backups=join(dir.path,"backups");
  mkdirSync(home);
  const soul=join(home,"SOUL.md"), own="﻿# 내 개발 봇\r\n\r\n내가 쓴 지침이다.\r\n";
  writeFileSync(soul,own);
  const old=release(dir.path,"a".repeat(64),"오래된 규칙이다."), next=release(dir.path,"b".repeat(64),"바뀐 규칙이다.");
  const first=syncRoleTeam({home,role:"software_pm",release:next,baseline:old,backups});
  assert.equal(first.soul,"added");
  assert.ok(first.team.some(({path})=>path===".claude/agents/dev-builder.md"));
  const text=readFileSync(soul,"utf8");
  assert.ok(text.startsWith(own));
  assert.match(text,/위의 지침과 다르면 이 구간을 따른다\.\r\n\r\n## 바뀐 운영 기준\r\n\r\n바뀐 규칙이다\.\r\n\r\n## 팀원 활용\r\n\r\n팀원에게 맡긴다\.\r\n\r\n## 인계 카드/u);
  assert.doesNotMatch(text,/반환 계약|오래된 규칙/u);
  assert.equal(readFileSync(join(backups,"bot-SOUL-before-bbbbbbbb.md"),"utf8"),own);
  assert.equal(syncRoleTeam({home,role:"software_pm",release:next,baseline:old,backups}).soul,"verified");
  // The next update compares with the release just replaced. The rule carried in the block stays.
  const later=release(dir.path,"c".repeat(64),"바뀐 규칙이다.");
  assert.equal(syncRoleTeam({home,role:"software_pm",release:later,baseline:next}).soul,"verified");
  assert.equal(readFileSync(soul,"utf8"),text);
});

test("a SOUL that already has the sections is left alone, and an edited block is kept",()=>{
  using dir=scratch();
  const next=release(dir.path,"b".repeat(64),"바뀐 규칙이다."), path=join(dir.path,"SOUL.md");
  const full=template("바뀐 규칙이다.");
  writeFileSync(path,full);
  const templateFile=join(next,"profiles","roles","software_pm","SOUL.template.md");
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"no_section");
  assert.equal(readFileSync(path,"utf8"),full);

  writeFileSync(path,"# 내 봇\n");
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"added");
  const edited=readFileSync(path,"utf8").replace("팀원에게 맡긴다.","팀원에게 내가 정한 방식으로 맡긴다.");
  writeFileSync(path,edited);
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"preserved_custom");
  assert.equal(readFileSync(path,"utf8"),edited);
  assert.equal(existsSync(path+".agent-one-tmp"),false);
});
