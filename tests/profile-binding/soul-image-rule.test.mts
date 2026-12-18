// 모든 역할 SOUL이 스크린샷을 직접 열지 않고 팀원에게 맡기는 규칙을 공통 실행 계약에 담는지 확인한다.
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import test from "node:test";

test("every role SOUL tells the bot to hand screenshots to a team member instead of opening them",()=>{
  for (const role of readdirSync("profiles/roles")) {
    const soul=readFileSync(`profiles/roles/${role}/SOUL.template.md`,"utf8");
    const section=soul.slice(soul.indexOf("## 공통 실행 계약"));
    assert.match(section.slice(0,section.indexOf("\n## ",5)),/스크린샷·이미지 파일은 대화에 직접 열지 않는다/u,role);
  }
});
