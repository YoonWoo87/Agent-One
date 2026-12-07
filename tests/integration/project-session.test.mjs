import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readProjectBrief, updateProjectProgress, formatSessionName } from "../../packages/runtime/project-session.mjs";

test("project brief survives new sessions, rejects stale revisions, and keeps project and owner boundaries",()=>{
  const root=mkdtempSync(join(tmpdir(),"agent-one-brief-"));
  const update=(revision,summary)=>updateProjectProgress(root,"owner","project:alpha",{
    goalId:"launch",revision,summary,next:"test restart",evidence:"test #12"});
  update(2,"Web launch accepted");
  update(1,"stale proposal");
  const brief=readProjectBrief(root,"owner","project:alpha");
  assert.match(brief,/Web launch accepted/);
  assert.doesNotMatch(brief,/stale proposal/);
  assert.match(brief,/test restart/);
  assert.match(brief,/test #12/);
  assert.doesNotMatch(readProjectBrief(root,"owner","project:beta"),/Web launch accepted/);
  assert.doesNotMatch(readProjectBrief(root,"another","project:alpha"),/Web launch accepted/);
  const folder=join(root,"project-briefs");
  const files=readdirSync(folder).map(id=>join(folder,id,"PROJECT_STATUS.md"));
  const file=files.find(p=>readFileSync(p,"utf8").includes("Web launch accepted"));
  writeFileSync(file,brief.replace("## 인수인계","## 인수인계\n결정: 모바일 우선."));
  update(3,"new baseline");
  assert.match(readProjectBrief(root,"owner","project:alpha"),/모바일 우선/);
  unlinkSync(file);
  assert.throws(()=>readProjectBrief(root,"owner","project:alpha"));
});

test("role-prefixed titles are stable for retries and unique for concurrent tasks",()=>{
  const name=formatSessionName("ot","project:Alpha","릴리스 검토","req1");
  assert.match(name,/^\[검수\] Alpha · 릴리스 검토 · [0-9a-f]{8}$/);
  assert.equal(name,formatSessionName("ot","project:Alpha","릴리스 검토","req1"));
  assert.notEqual(name,formatSessionName("ot","project:Alpha","릴리스 검토","req2"));
});

test("goal replay and automatic ledger updates preserve a PM decision and its next action",()=>{
  const root=mkdtempSync(join(tmpdir(),"agent-one-replay-"));
  const write=extra=>updateProjectProgress(root,"owner","A",{goalId:"g",revision:1,
    summary:"사용자가 승인함",next:"서명 확인",evidence:"결정 원본 3",...extra});
  write({});
  write({summary:"초기 등록",initial:true});
  write({summary:"보고됨",next:"없음",status:"공식 회신 발송"});
  const text=readProjectBrief(root,"owner","A");
  for(const fragment of ["사용자가 승인함","서명 확인","결정 원본 3","공식 회신 발송"])assert.ok(text.includes(fragment));
  assert.doesNotMatch(text,/초기 등록/);
});

test("a brief copied from another scope is rejected before injection",()=>{
  const root=mkdtempSync(join(tmpdir(),"agent-one-scoped-"));
  const first=readProjectBrief(root,"owner","A");
  readProjectBrief(root,"owner","B");
  const folders=join(root,"project-briefs");
  const target=readdirSync(folders).map(id=>join(folders,id,"PROJECT_STATUS.md"))
    .find(file=>readFileSync(file,"utf8").startsWith("# B "));
  writeFileSync(target,first);
  assert.throws(()=>readProjectBrief(root,"owner","B"),/scope/);
});

test("business projects in the same installation keep separate handoff files",()=>{
  const directory=mkdtempSync(join(tmpdir(),"agent-one-projects-"));
  updateProjectProgress(directory,"owner","installation",{projectRef:"V3",goalId:"g",revision:1,
    summary:"V3 배포 승인",next:"배포",evidence:"PM 회신"});
  assert.match(readProjectBrief(directory,"owner","installation","V3"),/V3 배포 승인/);
  for(const ref of ["MyFolio","업무일지","가계부",undefined])
    assert.doesNotMatch(readProjectBrief(directory,"owner","installation",ref),/V3 배포 승인/);
});
