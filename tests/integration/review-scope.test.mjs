// 다시 검수할 때의 기준 후보 선택을 확인하는 시험
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { changedSinceReview, reviewedCommit } from "../../packages/runtime/review-scope.mjs";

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

test("a goal without a registered candidate continues from the last fully reviewed commit", () => {
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,revision INTEGER,role TEXT,reply TEXT,replied_at INTEGER)");
  const add=(role,requiredOutputs,at)=>db.prepare("INSERT INTO runtime_assignment VALUES('s','g',1,?,?,?)").run(role,JSON.stringify({disposition:"ready",requiredOutputs}),at);
  const last=()=>reviewedCommit(db,"s",{goalId:"g",revision:1});
  assert.equal(last(),undefined);
  add("software_pm",{reviewedCommit:"c".repeat(40)},9);
  add("ot",{reviewedCommit:"abc1234"},8);
  assert.equal(last(),undefined);
  add("ot",{reviewedCommit:"a".repeat(40)},1);
  add("ot",{reviewedCommit:"b".repeat(40)},2);
  add("ot",{verdict:"UNPROVEN"},3);
  assert.equal(last(),"b".repeat(40));
  assert.equal(reviewedCommit(db,"s",{goalId:"g",revision:2}),undefined);
  db.close();
});
