import assert from "node:assert/strict";
import {mkdtempDisposableSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

const [oldPath,newPath]=process.argv.slice(2);
const load=(path,file)=>import(pathToFileURL(join(path,file)).href);
const [{GoalLedger:OldLedger},{GoalLedger:NewLedger},{buildArchiveManifest,sha256},{createFilesystemArchivePort}]
  =await Promise.all([load(oldPath,"packages/core/goal-ledger.mts"),load(newPath,"packages/core/goal-ledger.mts"),
    load(newPath,"contracts/archive-v1.mts"),load(newPath,"packages/library/filesystem-archive.mts")]);
using temp=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"aoh-"));
const root=realpathSync.native(temp.path);
const ownerId="fixture:owner";
const goal={ownerId,goalId:"fixture:goal",revision:1,objective:"Check the synthetic file",requiredTestIds:["original"],archiveRequired:true};
const config={ownerId,projectId:"fixture:project"};
const producer={...config,principalId:"fixture:producer",permissions:["manage","produce","accept","read"]};
const evaluator={...config,principalId:"fixture:ot",permissions:["evaluate"]};
const bytes=Buffer.from("synthetic\n");
const files=new Map([["report.txt",bytes]]);
const {goalId,revision}=goal;
const candidate={ownerId,goalId,revision,candidateSha256:sha256(bytes)};
const manifest=buildArchiveManifest({...candidate,idempotencyKey:"fixture:write:1",files:[{path:"report.txt",size:bytes.length,sha256:sha256(bytes)}]});
const request={manifest,requestRef:"fixture:write"};
const port=createFilesystemArchivePort({ownerId,kind:"owner-nas",sinkId:"fixture:sink",root},ownerId);
const archived=await port.capture(request,files);
assert.equal(archived.state,"verified",JSON.stringify(archived));
const proof={port,request,receipt:archived.receipt};
const observation={...candidate,environment:"fixture-native",sourceRef:"report.txt",expected:"synthetic",observed:"",
  verdict:"PASS"};
const pm={...observation,id:"fixture:pm",testId:"original",submittedBy:producer.principalId};
const ot={...observation,id:"fixture:ot",testId:"ot:original",submittedBy:evaluator.principalId,observed:"synthetic"};
const verdict={...candidate,verdict:"PASS",evaluatorId:evaluator.principalId,evidenceIds:[ot.id]};
const db=join(root,"state.sqlite");
const old=new OldLedger(db);
let accepted,report;
try{
  old.recordGoal(producer,goal,0);
  old.recordCandidate(producer,candidate,observation.environment);
  old.recordEvidence(producer,pm);
  old.recordEvidence(evaluator,ot);
  old.recordOt(evaluator,verdict);
  old.recordDefectReview(producer,candidate,0);
  accepted=await old.evaluate(producer,candidate,proof);
  assert.equal(accepted.state,"accepted");
  report=old.readReport(producer,candidate);
}finally{old.close();}
const upgraded=new NewLedger(db);
try{
  assert.deepEqual(await upgraded.evaluate(producer,candidate),accepted);
  assert.deepEqual(upgraded.readReport(producer,candidate),report);
}finally{upgraded.close();}
const fresh=new NewLedger(":memory:");
try{
  fresh.recordGoal(producer,goal,0);
  fresh.recordCandidate(producer,candidate,observation.environment);
  assert.throws(()=>fresh.recordEvidence(producer,pm),/PASS evidence requires/);
  assert.throws(()=>fresh.recordEvidence(evaluator,{...ot,observed:"   "}),/PASS evidence requires/);
  assert.equal(fresh.readReport(producer,candidate),undefined);
}finally{fresh.close();}
console.log("PASS: Existing accepted SQLite report from v1.1.12 is preserved, while new empty PM and OT PASS observations are rejected.");
