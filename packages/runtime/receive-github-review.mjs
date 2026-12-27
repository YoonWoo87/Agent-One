// 등록한 Agent-One의 GitHub 검토 회신을 원래 Orca Item 대화에 한 번 전달한다.
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {lstatSync,readFileSync} from "node:fs";
import {createConnection} from "node:net";
import {homedir} from "node:os";
import {dirname,isAbsolute,join} from "node:path";
import {DatabaseSync} from "node:sqlite";

const repository="YoonWoo87/Agent-One";
const repositoryId=1479445429;
const reviewerId=274031384;
const urlPrefix="https://github.com/"+repository+"/issues/";
const apiPrefix="https://api.github.com/repos/"+repository+"/issues/";
const positive=value=>Number.isSafeInteger(value)&&value>0;

export async function receiveReview({issue,item,itemUid,chat,commentId,ledger}, {github,orca,send}) {
  if(![issue,item,commentId].every(positive)||typeof ledger!=="string"||!isAbsolute(ledger))
    throw Error("Use the registered issue, original Item, exact comment and an absolute ledger path");
  if(typeof itemUid!=="string"||!itemUid||typeof chat!=="string"||!chat)
    throw Error("Register the exact original Item and chat");
  using db=new DatabaseSync(ledger);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS review_receipt (
      repository INTEGER NOT NULL, comment INTEGER NOT NULL, issue INTEGER NOT NULL,
      item_uid TEXT NOT NULL, chat TEXT NOT NULL, source TEXT NOT NULL, request TEXT,
      PRIMARY KEY(repository,comment)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS review_delivery (
      repository INTEGER NOT NULL, comment INTEGER NOT NULL, transport_id TEXT NOT NULL,
      submitted INTEGER NOT NULL DEFAULT 0 CHECK(submitted IN (0,1)),
      PRIMARY KEY(repository,comment)
    ) STRICT`);
  const stored=()=>db.prepare("SELECT * FROM review_receipt WHERE repository=? AND comment=?").get(repositoryId,commentId);
  const report=(row,duplicate)=>({state:row.request?"received":"delivery_unconfirmed",
    item,commentId,source:row.source,requestId:row.request,duplicate});
  const replay=row=>{
    if(row.issue!==issue||row.item_uid!==itemUid||row.chat!==chat)
      throw Error("Review has already been bound to another Item or chat");
    return report(row,true);
  };
  const previous=stored();
  if(previous) {
    const known=replay(previous);
    if(known.requestId)return known;
  }
  const source=urlPrefix+issue+"#issuecomment-"+commentId;
  const text=[
    `Agent-One 검토 수신 역할이 GitHub 원본에서 등록 Mac 담당자의 회신을 확인했습니다. Item ${item}, 이슈 #${issue}, 댓글 ID ${commentId}입니다.`,
    source,
    "원본과 최신 main을 읽고 무엇을 확인한 회신인지 대조하세요. 회신 한 건을 전체 서명·게재 승인으로 처리하지 마세요.",
    "원래 Item에 결과와 다음 실행 가능 작업을 연결하세요. Planned에서 진행할 조치가 있으면 같은 Item을 진행 중으로 옮겨 기존 담당과 작업을 이어가세요.",
    "이 전달에는 외부 게시나 추가 승인이 포함되지 않습니다.",
  ].join("\n");
  const delivery=()=>db.prepare("SELECT transport_id,submitted FROM review_delivery WHERE repository=? AND comment=?")
    .get(repositoryId,commentId);
  const verifyOriginal=()=>{
    const itemView=orca(["bot","item","show",String(item),"--environment","local","--json"]);
    const original=itemView?.ok&&itemView.result?.item;
    if(original?.number!==item||original.uid!==itemUid||original.chat?.id!==chat||original.chat.gone||
        original.owner?.name!=="Agent-One BISEO"||["done","canceled"].includes(original.status))
      throw Error("Original Agent-One Item and registered issue link could not be verified");
  };
  // Earlier installations did not reserve an Orca request ID. An incomplete old row is ambiguous.
  if(previous&&!delivery())return replay(previous);

  if(!previous){
    const mailbox=github("repos/"+repository);
    const ticket=github("repos/"+repository+"/issues/"+issue);
    const comment=github("repos/"+repository+"/issues/comments/"+commentId);
    if(mailbox?.id!==repositoryId||mailbox.private!==true||ticket?.number!==issue||
        ticket.html_url!==urlPrefix+issue||!Array.isArray(ticket.assignees)||
        !ticket.assignees.some(person=>person.id===reviewerId)||comment?.id!==commentId||
        comment.user?.id!==reviewerId||comment.user?.type!=="User"||comment.issue_url!==apiPrefix+issue||
        comment.html_url!==source||typeof comment.body!=="string"||!comment.body.trim())
      throw Error("Review is outside the registered private Agent-One mailbox");
    verifyOriginal();

    db.exec("BEGIN IMMEDIATE");
    try{
      const claim=db.prepare("INSERT INTO review_receipt VALUES(?,?,?,?,?,?,NULL) ON CONFLICT DO NOTHING")
        .run(repositoryId,commentId,issue,itemUid,chat,source);
      if(claim.changes)db.prepare("INSERT INTO review_delivery VALUES(?,?,?,0)").run(repositoryId,commentId,randomUUID());
      db.exec("COMMIT");
    }catch(error){db.exec("ROLLBACK");throw error;}
  }
  const bound=replay(stored());
  const pending=delivery();
  if(bound.requestId||!pending)return bound;
  let delivered;
  try{
    const target="orca_session_id:"+chat;
    if(previous&&!pending.submitted)verifyOriginal();
    delivered=pending.submitted
      ? orca(["agent","send",target,text,"--retry-request",pending.transport_id,"--environment","local","--json"])
      : await send({target,text,requestId:pending.transport_id,begin:()=>db.prepare(
        "UPDATE review_delivery SET submitted=1 WHERE repository=? AND comment=? AND submitted=0"
      ).run(repositoryId,commentId).changes===1});
  }catch{
    return report(stored(),Boolean(previous));
  }
  const envelope=delivered?.ok&&delivered.result?.receipt;
  if(envelope?.orcaSessionId!==chat||envelope.requestId!==pending.transport_id)
    return report(stored(),Boolean(previous));
  db.prepare("UPDATE review_receipt SET request=? WHERE repository=? AND comment=? AND request IS NULL")
    .run(envelope.requestId,repositoryId,commentId);
  return report(stored(),Boolean(previous));
}

// First admission uses the same authenticated local RPC as the CLI, with an ID reserved before any write.
export async function sendLocal({target,text,requestId,prepare,begin,method="agent.send",params={id:target,text}},orca){
  const current=await orca(["status","--environment","local","--json"]);
  const folder=process.env.ORCA_USER_DATA_PATH??(process.platform==="win32"
    ? join(process.env.APPDATA,"orca"):join(homedir(),"Library","Application Support","orca"));
  if(!isAbsolute(folder)||!current?.ok)throw Error("Local Orca profile is unavailable");
  const metadata=JSON.parse(readFileSync(join(folder,"orca-runtime.json"),"utf8"));
  const windows=process.platform==="win32";
  const endpoint=metadata.transports?.find(row=>row.kind===(windows?"named-pipe":"unix"))?.endpoint;
  if(!metadata.authToken||metadata.runtimeId!==current._meta?.runtimeId||typeof endpoint!=="string"||
      (windows?!endpoint.startsWith("\\\\.\\pipe\\"):!isAbsolute(endpoint)))
    throw Error("Local Orca runtime identity differs");
  if(!windows){
    const socket=lstatSync(endpoint),parent=lstatSync(dirname(endpoint));
    if(!socket.isSocket()||socket.uid!==process.getuid()||!parent.isDirectory()||
        parent.uid!==process.getuid()||(parent.mode&0o022))throw Error("Local Orca socket is not private to this user");
  }
  return new Promise((resolve,reject)=>{
    const wireId=randomUUID();
    const conn=createConnection(endpoint);
    let buffer="";
    const timer=setTimeout(()=>conn.destroy(Error("Orca admission receipt timed out")),25000);
    conn.setEncoding("utf8");
    conn.once("error",reject);
    conn.once("close",()=>{clearTimeout(timer);resolve(null);});
    conn.once("connect",async ()=>{
      try{
        if((prepare&&!await prepare())||conn.destroyed||!begin()){conn.destroy();return;}
        conn.write(JSON.stringify({id:wireId,method,authToken:metadata.authToken,
          orchestrationRequestId:requestId,params})+"\n");
      }catch(error){conn.destroy(error);}
    });
    conn.on("data",chunk=>{
      buffer+=chunk;
      if(buffer.length>1024*1024){conn.destroy(Error("Invalid local Orca receipt"));return;}
      for(let end=buffer.indexOf("\n");end>=0;end=buffer.indexOf("\n")){
        const line=buffer.slice(0,end);
        buffer=buffer.slice(end+1);
        try{
          const result=JSON.parse(line);
          if(result.id!==wireId)continue;
          if(result._meta?.runtimeId!==metadata.runtimeId)throw Error("Orca response identity differs");
          resolve(result);
          conn.destroy();
          return;
        }catch(error){conn.destroy(error);return;}
      }
    });
  });
}

if(import.meta.main){
  const [routePath,commentId,ledger]=process.argv.slice(2);
  if(typeof routePath!=="string"||!isAbsolute(routePath)) throw Error("Use the operator's registered route file");
  const route=JSON.parse(readFileSync(routePath,"utf8"));
  const read=(exe,args)=>JSON.parse(execFileSync(exe,args,{encoding:"utf8",timeout:30000,windowsHide:true,stdio:["ignore","pipe","ignore"]}));
  const orca=args=>read("orca",args);
  const result=await receiveReview({...route,commentId:Number(commentId),ledger},{
    github:path=>read("gh",["api","--method","GET",path]),
    orca,send:input=>sendLocal(input,orca),
  });
  console.log(JSON.stringify(result));
  if(result.state!=="received") process.exitCode=2;
}
