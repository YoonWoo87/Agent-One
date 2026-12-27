// 다시 검수할 때의 기준 후보 선택을 확인하는 시험
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { changedSinceReview } from "../../packages/runtime/review-scope.mjs";

test("a candidate with only an unfinished verdict is not treated as reviewed", () => {
  const db=new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE runtime_ot_verdict(scope TEXT,goal TEXT,revision INTEGER,candidate TEXT,assignment TEXT,value TEXT);
    CREATE TABLE runtime_history(scope TEXT,goal TEXT,revision INTEGER,request TEXT)`);
  const manifest=(candidateSha256,sha256)=>({candidateSha256,files:[{path:"a",sha256}]});
  const add=(candidate,verdict)=>{
    db.prepare("INSERT INTO runtime_history VALUES('s','g',1,?)").run(JSON.stringify({manifest:manifest(candidate,candidate)}));
    db.prepare("INSERT INTO runtime_ot_verdict VALUES('s','g',1,?,?,?)").run(candidate,"ot-"+candidate,JSON.stringify({verdict}));
  };
  const since=()=>changedSinceReview(db,"s",{goalId:"g",revision:1},manifest("now","now"))?.reviewedCandidateSha256;
  add("unproven","UNPROVEN");
  add("notrun","NOT_RUN");
  assert.equal(since(),undefined);
  add("failed","FAIL");
  add("later","UNPROVEN");
  assert.equal(since(),"failed");
  db.close();
});
