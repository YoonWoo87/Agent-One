import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const skills={secretary:"tdd",software_pm:"tdd",ui_ux_pm:"ui-ux-pro-max",quant_pm:"quant-research",
  audit_pm:"verification-before-completion",wiki:"obsidian-markdown",ot:"product-acceptance"};

export function createFormalWorkflowFixture(directory,projectId) {
  const path=join(directory,"skill.md"), skill=Buffer.from("Synthetic role workflow");
  writeFileSync(path,skill);
  const botId=role=>"formal-fixture-"+role.replaceAll("_","-");
  const roleProfiles=Object.entries(skills).map(([role,source])=>({ownerId:"fixture-owner",roleId:role,botId:botId(role),
    provider:"codex",model:"fixture",effort:"fixture",displayName:role,memoryRef:"fixture",permissionRef:"fixture",
    projectRevision:"fixture",skills:{[source]:{path,sha256:sha256(skill)}}}));
  const run="run_formal", sender="term_formal", origin="formal-secretary-"+sha256(Buffer.from(projectId)).slice(0,12);
  const config={ownerId:"fixture-owner",projectId,libraryId:"fixture-library",producerId:botId("secretary"),evaluatorId:botId("ot"),
    origin:"https://example.invalid",report:{runId:run,senderHandle:sender},roleProfiles};
  const archive=createFilesystemArchivePort({ownerId:config.ownerId,kind:"owner-nas",sinkId:"fixture-sink",root:directory},config.ownerId);
  const tasks=[],handoffs=[],mail=[],handoffAttempts=[];
  const item={uid:"fixture-formal-item",number:30,version:1,lastEventId:"e1",status:"in_progress",owner:{botId:botId("secretary")},
    assignee:{kind:"bot",botId:botId("secretary")},chat:{id:origin},links:[]};
  const itemWrites=[], itemEvents=[];
  let nextItemWrite, nextTaskUpdate, nextHandoff, beforeNative, loseTaskList;
  const readyWakes=[], retriedWakes=[];
  const assistantReports=[];
  let historyRead, workerChats;
  let loseHandoff=false;
  let historySequence=0;
  let continueSecretary;
  let interruptWake=false;
  let provider;
  const callOrca=async(args,bytes)=>{
    const arg=name=>args[args.indexOf(name)+1];
    switch (args[1]) {
      case "list":return {ok:true,result:{bots:provider ? roleProfiles.map(({botId})=>({id:botId,agent:provider})) : []}};
      case "chats":{
        const bot=arg("--bot");
        if (bot===botId("secretary")) return {ok:true,result:{chats:[{id:origin}]}};
        const chats=handoffs.filter(h=>h.bot===bot);
        return {ok:true,result:workerChats ? await workerChats(chats) : {chats}};
      }
      case "item":{
        if (args[2]==="show" && Number(args[3])===item.number) {
          const after=args.includes("--after") ? Number(arg("--after").slice(1)) : 0;
          return {ok:true,result:{item:structuredClone(item),events:itemEvents.filter(e=>Number(e.id.slice(1))>after)}};
        }
        if (args[2]!=="set" || args[3]!==item.uid || Number(arg("--expected-version"))!==item.version)
          return {ok:false,error:{code:"item_changed"}};
        const fault=nextItemWrite;
        nextItemWrite=undefined;
        if (fault==="conflict") {
          item.lastEventId="e"+ ++item.version;
          itemEvents.push({id:item.lastEventId,kind:"commented",actor:{kind:"owner"},data:{text:"Owner comment"}});
          return {ok:false,error:{code:"item_changed"}};
        }
        item.status=arg("--status").replace("-","_");
        item.version++;
        item.lastEventId="e"+item.version;
        itemWrites.push({status:item.status,comment:Buffer.from(bytes).toString()});
        itemEvents.push({id:item.lastEventId,kind:"commented",actor:{kind:"bot",botId:item.owner.botId,chatId:origin},
          data:{text:itemWrites.at(-1).comment}});
        if (fault==="lost_receipt") throw Error("Fixture write receipt lost");
        return {ok:true,result:{item:structuredClone(item),eventId:item.lastEventId}};
      }
      case "rename":handoffs.find(h=>h.id===arg("--session")).title=arg("--name");return {ok:true};
      case "task-create":{
        const task={id:"task_formal"+tasks.length,run_id:run,status:"ready",task_title:arg("--task-title"),spec:Buffer.from(bytes).toString()};
        tasks.push(task);
        return {ok:true,result:{task}};
      }
      case "task-update":{
        const task=tasks.find(task=>task.id===arg("--id"));
        const fault=nextTaskUpdate;
        nextTaskUpdate=undefined;
        if (fault==="before") throw Error("Fixture Task update response lost before its effect");
        task.status=arg("--status");
        task.result=arg("--result");
        if (fault==="after") throw Error("Fixture Task update response lost after its effect");
        return {ok:true,result:{task}};
      }
      case "task-list":
        if (loseTaskList) {
          loseTaskList=false;
          throw Error("Fixture task list unavailable");
        }
        return {ok:true,id:"read-tasks-"+ ++historySequence,result:{tasks}};
      case "send":{
        if (args[0]==="agent") {
          const wake=readyWakes.find(row=>row.requestId===arg("--retry-request")&&row.target===args[2]&&row.text===args[3]);
          if (!wake) throw Error("Unknown wake receipt");
          retriedWakes.push(wake.requestId);
          await continueSecretary?.(wake.text);
          return {ok:true,result:{receipt:{orcaSessionId:origin,requestId:wake.requestId}}};
        }
        const subject=arg("--subject"), body=Buffer.from(bytes).toString(), messageId="msg_formal"+mail.length;
        const type=arg("--type");
        if (type==="handoff") handoffAttempts.push(arg("--task-id"));
        if (type==="handoff" && nextHandoff) {
          nextHandoff=false;
          throw Error("Fixture handoff response lost without an observable result");
        }
        const target=arg("--to");
        let recipient=target;
        if (type==="handoff") {
          const id=origin+"-role-"+handoffs.length;
          recipient="orca_session_id:"+id;
          handoffs.push({id,title:subject,bot:target.slice(4),spec:JSON.parse(body),messageId});
        }
        const from=args.includes("--from") ? arg("--from") : "orca_session_id:"+origin;
        mail.push({id:messageId,type,run_id:run,from_handle:from,to_handle:recipient,subject,body});
        if (type==="handoff" && loseHandoff) {
          loseHandoff=false;
          throw Error("Fixture handoff receipt lost after delivery");
        }
        return {ok:true,result:{messageId}};
      }
      case "inbox":{
        const extra=await historyRead?.(args);
        // Orca는 최신 메일부터 --limit 개수만 돌려준다.
        const limit=args.includes("--limit") ? Number(arg("--limit")) : Infinity;
        return {ok:true,id:"read-mail-"+ ++historySequence,
          result:{messages:mail.filter(message=>!args.includes("--terminal")||message.to_handle===arg("--terminal")).slice(-limit),...extra}};
      }
      case "read":return {ok:true,result:{state:"done",entries:args.includes("orca_session_id:"+origin) ? assistantReports : []}};
      default:throw Error("Unexpected CLI call "+args[1]);
    }
  };
  function handoff(assignmentId) { return handoffs.find(h=>h.spec.assignment===assignmentId); }
  function reply(assignmentId,fields={},from,disposition="ready",at,beside={}) {
    const sent=handoff(assignmentId);
    const requiredOutputs={...Object.fromEntries(sent.spec.profile.lock.requiredOutputs.map(key=>[key,"Observed in the synthetic project"])),...fields};
    mail.push({id:"msg_formal"+mail.length,type:"status",run_id:run,from_handle:"orca_session_id:"+(from??sent.id),to_handle:"run:"+run,
      thread_id:sent.messageId,created_at:at && new Date(at).toISOString(),payload:{requestId:sent.messageId,botAnswer:{}},body:JSON.stringify({disposition,requiredOutputs,...beside})});
    return mail.at(-1).id;
  }
  function job(goal,role,assignmentId=role) {
    return {goalId:goal.goalId,revision:goal.revision,role,assignmentId,skill:skills[role],criteria:[goal.requiredTestIds[0]],instructions:goal.objective};
  }
  async function sendItemRecovery({target,text,requestId,prepare,begin}) {
    if (target!=="orca_session_id:"+origin || !await prepare() || !begin()) return null;
    readyWakes.push({target,text,requestId});
    if (interruptWake) {
      interruptWake=false;
      throw Error("Wake admitted before the connection closed");
    }
    await continueSecretary?.(text);
    return {ok:true,result:{receipt:{orcaSessionId:origin,requestId}}};
  }
  const wakes=[];
  async function sendWake({target,text,requestId,begin}) {
    if (!begin()) return null;
    wakes.push({target,text});
    return {ok:true,result:{receipt:{orcaSessionId:target.slice("orca_session_id:".length),requestId}}};
  }
  function open(nativeSession) {
    const coordinator=nativeSession ? "orca_session_id:"+nativeSession : sender;
    const callAsCoordinator=(args,bytes)=>args[1]==="run-current"
      ? {ok:true,result:{run:{id:run,objective:"Agent-One "+projectId,coordinator_handle:coordinator}}}
      : callOrca(args,bytes);
    callAsCoordinator.prepare=async args=>{
      if (beforeNative?.operation!==args[1]) return;
      const {callback}=beforeNative;
      beforeNative=undefined;
      await callback();
    };
    return openRuntime(config,directory,{archive,sendWake,callOrca:callAsCoordinator,environment:"macos-native",nativeSession,
      terminalHandle:nativeSession ? undefined : sender,sendItemRecovery});
  }
  function ownerDecision(question,prerequisite,answer="승인") {
    const at=Date.now();
    const secretary={kind:"bot",botId:item.owner.botId,chatId:origin}, owner={kind:"owner"};
    function event(kind,actor,data) {
      item.lastEventId="e"+ ++item.version;
      itemEvents.push({id:item.lastEventId,kind,actor,data,at});
      return item.lastEventId;
    }
    event("commented",secretary,{ask:{context:"선행 조건 — "+prerequisite,
      questions:[{prompt:question,options:[{label:"승인"},{label:"보류"}]}]}});
    event("status",secretary,{from:"in_progress",to:"needs_you"});
    const receipt=event("commented",owner,{requestId:"fixture-owner-decision",answers:[answer]});
    event("status",owner,{from:"needs_you",to:"in_progress",cause:"answer"});
    return receipt;
  }
  return {open,job,reply,handoff,origin,item,itemWrites,readyWakes,wakes,retriedWakes,tasks,mail,handoffAttempts,
    ownerComment(text){
      item.lastEventId="e"+ ++item.version;
      itemEvents.push({id:item.lastEventId,kind:"commented",actor:{kind:"owner"},data:{text},at:Date.now()});
      return item.lastEventId;
    },
    onHistoryRead:callback=>{historyRead=callback;},
    onWorkerChats:callback=>{workerChats=callback;},
    interruptItemWrite:fault=>{nextItemWrite=fault;},
    loseNextHandoff:()=>{loseHandoff=true;},
    interruptTaskUpdate:fault=>{nextTaskUpdate=fault;},
    interruptTaskList:()=>{loseTaskList=true;},
    interruptHandoff:()=>{nextHandoff=true;},
    interruptBeforeNative:(operation,callback)=>{beforeNative={operation,callback};},
    ownerDecision,
    onWake:callback=>{continueSecretary=callback;},
    provider:value=>{provider=value;},
    interruptNextWake:()=>{interruptWake=true;},
    recoveryDue:()=>{
      using db=new DatabaseSync(join(directory,"runtime.sqlite"));
      db.exec("UPDATE runtime_item_recovery SET checked_at=0");
    },
    confirmReport:text=>assistantReports.push({kind:"message",role:"assistant",text})};
}
