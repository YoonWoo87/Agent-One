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
  const tasks=[],handoffs=[],mail=[];
  const item={uid:"fixture-formal-item",number:30,version:1,lastEventId:"e1",status:"in_progress",owner:{botId:botId("secretary")},
    assignee:{kind:"bot",botId:botId("secretary")},chat:{id:origin},links:[]};
  const itemWrites=[];
  const readyWakes=[], retriedWakes=[];
  const assistantReports=[];
  let continueSecretary;
  let interruptWake=false;
  const callOrca=async(args,bytes)=>{
    const arg=name=>args[args.indexOf(name)+1];
    switch (args[1]) {
      case "chats":return {ok:true,result:{chats:arg("--bot")===botId("secretary")?[{id:origin}]:handoffs.filter(h=>h.bot===arg("--bot"))}};
      case "run-current":return {ok:true,result:{run:{id:run,objective:"Agent-One "+projectId}}};
      case "item":{
        if (args[2]==="show" && Number(args[3])===item.number) return {ok:true,result:{item:structuredClone(item),events:[]}};
        if (args[2]!=="set" || args[3]!==item.uid || Number(arg("--expected-version"))!==item.version)
          return {ok:false,error:{code:"item_changed"}};
        item.status=arg("--status");
        item.version++;
        item.lastEventId="e"+item.version;
        itemWrites.push({status:item.status,comment:Buffer.from(bytes).toString()});
        return {ok:true,result:{item:structuredClone(item),eventId:item.lastEventId}};
      }
      case "rename":handoffs.find(h=>h.id===arg("--session")).title=arg("--name");return {ok:true};
      case "task-create":{
        const task={id:"task_formal"+tasks.length,run_id:run,status:"ready"};
        tasks.push(task);
        return {ok:true,result:{task}};
      }
      case "task-update":{
        const task=tasks.find(task=>task.id===arg("--id"));
        task.status=arg("--status");
        return {ok:true,result:{task}};
      }
      case "task-list":return {ok:true,result:{tasks}};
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
        const target=arg("--to");
        let recipient=target;
        if (type==="handoff") {
          const id=origin+"-role-"+handoffs.length;
          recipient="orca_session_id:"+id;
          handoffs.push({id,title:subject,bot:target.slice(4),spec:JSON.parse(body),messageId});
        }
        const from=args.includes("--from") ? arg("--from") : "orca_session_id:"+origin;
        mail.push({id:messageId,type,run_id:run,from_handle:from,to_handle:recipient,subject,body});
        return {ok:true,result:{messageId}};
      }
      case "inbox":return {ok:true,result:{messages:mail.filter(message=>!args.includes("--terminal")||message.to_handle===arg("--terminal"))}};
      case "read":return {ok:true,result:{state:"done",entries:args.includes("orca_session_id:"+origin) ? assistantReports : []}};
      default:throw Error("Unexpected CLI call "+args[1]);
    }
  };
  function handoff(assignmentId) { return handoffs.find(h=>h.spec.assignment===assignmentId); }
  function reply(assignmentId,fields={},from) {
    const sent=handoff(assignmentId);
    const requiredOutputs={...Object.fromEntries(sent.spec.profile.lock.requiredOutputs.map(key=>[key,"Observed in the synthetic project"])),...fields};
    mail.push({id:"msg_formal"+mail.length,type:"status",run_id:run,from_handle:"orca_session_id:"+(from??sent.id),to_handle:"run:"+run,
      thread_id:sent.messageId,payload:{requestId:sent.messageId,botAnswer:{}},body:JSON.stringify({disposition:"ready",requiredOutputs})});
  }
  function job(goal,role,assignmentId=role) {
    return {goalId:goal.goalId,revision:goal.revision,role,assignmentId,skill:skills[role],instructions:goal.objective};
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
  function open(nativeSession) { return openRuntime(config,directory,{archive,callOrca,environment:"macos-native",nativeSession,sendItemRecovery}); }
  return {open,job,reply,handoff,origin,item,itemWrites,readyWakes,retriedWakes,
    onWake:callback=>{continueSecretary=callback;},
    interruptNextWake:()=>{interruptWake=true;},
    recoveryDue:()=>{
      using db=new DatabaseSync(join(directory,"runtime.sqlite"));
      db.exec("UPDATE runtime_item_recovery SET checked_at=0");
    },
    confirmReport:text=>assistantReports.push({kind:"message",role:"assistant",text})};
}
