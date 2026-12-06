// 합성 검토 회신의 정확한 귀속과 동일 사건 재전달 차단을 검증한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {receiveReview} from "../../packages/runtime/receive-github-review.mjs";
import {deniesDirectItemWait} from "../../packages/runtime/orca-wait-command-hook.mjs";

test("the Agent-One tool hook denies direct Orca waiting and preserves normal writes",()=>{
  for(const command of [
    'orca bot item set 137 --status waiting --note "later"',
    '& "C:\\Program Files\\Orca\\orca.exe" bot item set 137 --expected-version 1 --status="WAITING"',
    "orca.exe 'bot' 'item' 'set' 137 '--status' 'waiting'",
    "Write-Output test; orca bot item set 137 --status waiting",
  ]) assert.equal(deniesDirectItemWait(command),true,command);
  for(const command of [
    "orca bot item show 137", "orca bot item set 137 --status in-progress",
    'orca bot item set 137 --comment "waiting for a review"',
  ]) assert.equal(deniesDirectItemWait(command),false,command);
});

test("the registered Mac review wakes the original Item chat just once",()=>{
  using directory=mkdtempDisposableSync(join(tmpdir(),"agent-one-review-"));
  const args={issue:48,item:137,itemUid:"item-id",chat:"original-chat",commentId:10,ledger:join(directory.path,"receipt.sqlite")};
  const api="https://api.github.com/repos/YoonWoo87/Agent-One/issues/48";
  const url="https://github.com/YoonWoo87/Agent-One/issues/48";
  const reviewer={id:274031384,type:"User"};
  const review={id:10,user:reviewer,issue_url:api,html_url:url+"#issuecomment-10",body:"Synthetic signed review"};
  let sent=0;
  const github=path=>path.endsWith("/comments/10")?review:path.endsWith("/48")?
    {number:48,html_url:url,assignees:[reviewer]}:{id:1479445429,private:true};
  const orca=argv=>{
    if(argv[0]==="bot")return {ok:true,result:{item:{number:137,uid:"item-id",status:"planned",
      owner:{name:"Agent-One BISEO"},chat:{id:"original-chat"}}}};
    sent++;
    assert.equal(argv[2],"orca_session_id:original-chat");
    return {ok:true,result:{receipt:{orcaSessionId:"original-chat",requestId:"original-request"}}};
  };
  assert.throws(()=>receiveReview({...args,chat:"other-chat"},{github,orca}),/Original/);
  assert.throws(()=>receiveReview(args,{github:path=>path.endsWith("/comments/10")?{...review,user:{id:2,type:"User"}}:github(path),orca}),/outside/);
  assert.equal(receiveReview(args,{github,orca}).requestId,"original-request");
  const unavailable=()=>{throw Error("No lookup should be needed to read a previous receipt");};
  assert.deepEqual(receiveReview(args,{github:unavailable,orca:unavailable}),{state:"received",item:137,commentId:10,
    source:url+"#issuecomment-10",requestId:"original-request",duplicate:true});
  assert.throws(()=>receiveReview({...args,chat:"other-chat"},{github:unavailable,orca:unavailable}),/already been bound/);
  assert.equal(sent,1);
  assert.equal(receiveReview({...args,ledger:join(directory.path,"uncertain.sqlite")},{github,
    orca:argv=>argv[0]==="bot"?orca(argv):{ok:false}}).state,"delivery_unconfirmed");
  assert.equal(receiveReview({...args,ledger:join(directory.path,"uncertain.sqlite")},{github,orca}).state,"delivery_unconfirmed");
  assert.equal(sent,1);
});
