// 양쪽 설치물에서 동일한 역할별 MCP 표준입출력 인터페이스를 제공한다.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { formalPmRoles } from "./assignments.mjs";
import { symptomNames } from "./improvement-cycle.mjs";
import { installedViewerRelease } from "./viewer-proof.mjs";
const string={type:"string"}, integer={type:"integer"}, verdict={enum:["PASS","FAIL","UNPROVEN","NOT_RUN"]};
const strings={type:"array",items:string};
const candidate={goalId:string,revision:integer,candidateSha256:string};
const checkpoint={goalId:string,revision:integer,kind:{enum:["decision","interim","test_finished"]},checkpointId:string};
const object=(properties)=>({type:"object",properties,required:Object.keys(properties),additionalProperties:false});
const baseline={goalId:string,revision:integer,objective:string,requiredTestIds:strings};
const files={type:"array",items:object({path:string,base64:string})};
const assignment={goalId:string,revision:integer,assignmentId:string};
const item={itemNumber:integer,expectedVersion:integer};
const purpose={
  criteria:{type:"array",items:string,description:"This goal's requiredTestIds that the work serves. Required for specialist roles; a replacement assignment inherits them. Put work that serves none of them in a separate Item."},
  reassessment:{type:"string",maxLength:1000,description:"Needed after two repairs of the same criterion without a pass: the source that requires the failing step, why earlier repairs failed and what is different now."},
  tier:{enum:["light","standard","deep","critical"],description:"Grade of the team member the PM starts with: light 연구원, standard 선임연구원, deep 책임연구원, critical 수석연구원. Defaults to standard. Use critical only after a deep assignment of this goal reported back without settling the question; name it in tierBasis. If the owner asked for the deepest judgment, assign deep first. Independent of the project's importance."},
  tierReason:{type:"string",maxLength:300,description:"Required for deep and critical: the one question to resolve, and what the earlier attempt found."},
  tierBasis:{type:"string",maxLength:200,description:"Required for critical: the assignmentId of the earlier deep assignment of this goal and role that already reported back without settling the question."},
};
const assignmentRequest=(properties,options={})=>({
  ...object(properties),
  properties:{...properties,taskTitle:{type:"string",maxLength:140,description:"Short user-facing task title, without credentials or private subject matter."},
    separateChat:{type:"boolean",description:"Use a distinct session when worktree, permissions, or review independence requires isolation."},...purpose,...options},
});
const progressFields={...item,nextActions:strings,attempts:strings,missing:string,prerequisite:string,wakeId:string};
const tools={
  advance_item:["producer","Manage progress in the original Item chat. Pass its current version and executable next actions. Only a linked live one-shot event can start a wait; use an empty wakeId if absent. Record attempts, missing evidence and the prerequisite. When the cause needs an authorized specialist, supply remediation for a goal registered in this chat. Agent-One assigns it once and links the verified reply back to this Item. When an explicit owner decision is the remaining prerequisite, use approvalQuestion to post Needs you in the original Item. Otherwise recovery_queued wakes this chat for diagnosis. On item_changed reread the Item.",{...object(progressFields),properties:{...progressFields,
    failedFollowupId:{type:"string",maxLength:128,description:"Exact original ID of a failed handoff or a handoff whose execution cannot be proven. Use an empty wakeId and omit remediation and approvalQuestion. Agent-One checks the recovery turn without resending the external operation."},
    approvalQuestion:{type:"string",maxLength:2000,description:"One line ending in ? asking the owner to approve a specific next step. Include the exact scope in prerequisite (up to 6000 characters). Agent-One repairs format problems instead of refusing: a missing ?, line breaks, a question of 140 characters or more (shortened on the card, full text in the body), empty attempts, missing or prerequisite, and options that do not fit (default 승인/보류); the result lists them in normalized. Always ask the owner through this card, never in a plain comment. Look first: check the owner's earlier answers, the project files and, for a factual question, the web, and put what you looked up in attempts. Put work that does not need the answer in nextActions and assign it in the same turn, because an open question does not stop the Item. Screen and product choices are not asked: build the recommended option, show it and record it with record_decision. Omit when work can proceed without approval. Use an empty wakeId and omit remediation. Requires approvalKind."},
    approvalKind:{enum:["scope","cost","irreversible","external","permission","owner_action","operation"],description:"Why only the owner can decide: scope (changing or widening the goal), cost (new paid service, subscription or usage over the limit), irreversible (deleting source data, irreversible DB change or migration), external (sending to others, real money), permission (widening access), owner_action (login, materials or a device check only the owner can do), operation (only NAS work the secretary may not decide itself: data deletion, account permissions, sending outside, or no way to undo it; put the operation name or script, its full sha256, effect and rollback in prerequisite. A registered operation is never asked again per deployment). Deployment, closing an Item, whether to keep waiting, and how to do the work are not owner decisions: decide them and record why. A question without a valid kind is refused."},
    approvalOptions:{type:"array",minItems:2,maxItems:4,items:{type:"string",maxLength:120},description:"Only for scope or owner_action: 2 to 4 choices for the owner, such as the results of a check (됨 / 안 됨), each up to 40 characters. Defaults to 승인 and 보류, which cannot answer a question about a result. For a goal revision (scope), put goal_status revisionProposal.confirmation as the first choice (the only choice allowed over 40 characters). Agent-One shows it in the question body and labels the button 승인; the owner's 승인 answer then works as approvalEventId. Never ask the owner to paste the confirmation."},
    approvalReview:{type:"string",maxLength:500,description:"Needed when the owner already answered a question on this Item: why none of those answers covers this step. Bundle every remaining decision into this one question."},
    externalBlock:{...object({evidenceId:string,owner:string}),description:"The owner comment must be the latest native Item event, or be followed only by the owner's automatic answer status change. It contains exactly the compact JSON produced by JSON.stringify({state:\"external_block_confirmed\",itemUid,owner,missing,prerequisite}) in that order. Pass its native event ID. Applicable only when the original chat is idle and there is no active worker, wake, owner decision or verified registered wait. Send it with empty nextActions and wakeId, and put the work to resume afterwards in attempts or prerequisite."},
    waitForItem:{type:"integer",minimum:1,description:"When this Item's remaining work moved to another open Item, the number of that Item. The Item waits instead of being marked blocked, and Agent-One wakes this chat once when that Item is done or canceled, and once for each successful deployment of it and each question on it that only the owner can answer. The order is valid for two hours, then Agent-One wakes this chat to judge it again (sooner when that Item is not moving). Wait only when a result of that Item is needed, never because both touch the same files or because no slot is free. Requires waitResult and remainingWork; it is refused while any remaining work does not need the result, when the result already exists, and for a release Item unless its deployment is the result. Use an empty wakeId and empty nextActions, and omit the other routes."},
    waitResult:{...object({result:{enum:["code","deployed","redeployed","closed"]},what:{type:"string",maxLength:150}}),description:"With waitForItem: the result needed. code: its fix on the bundle branch. deployed: its release live in production, however it was installed. redeployed: a release that goes live after now. closed: only when that Item's ending itself is needed; not for a release Item. what names it in plain Korean, such as 새 NAS에서 1.37 서버가 켜짐."},
    waitUntil:{...object({at:{type:"string",maxLength:40},what:{type:"string",maxLength:120},source:{type:"object",properties:{producer:{enum:["item","schedule","owner"]},itemNumber:{type:"integer",minimum:1},result:{enum:["deployed","replied","closed"]}},required:["producer"],additionalProperties:false}}),description:"When nothing on this Item can be done until a known time, such as tomorrow's scheduled job, or until the owner has a moment, such as a phone check they postponed. at: when to look again, ISO 8601 with offset, within 7 days (for the owner's convenience, usually the next day). what: what is awaited, in plain Korean. source: who produces that result. producer item: an open Item that has this work assigned or planned, with itemNumber and result: deployed (a release of it goes live after now), replied (a worker assigned on it reports, such as a shared phone check) or closed; the wait then ends as soon as it happens. schedule: a job that is already scheduled and running. owner: the owner's free moment. If nobody is doing the work that produces the result, waiting never ends: assign it or create its Item first, or decide without it. Refused after two waits in a row (six for schedule) without new work on this Item. The Item shows as waiting and Agent-One wakes this chat once at that time or when that result arrives, whichever is first; do not add an automation or re-check in between. If the owner answers earlier, just continue. Requires remainingWork; refused while any remaining work can start now. Use an empty wakeId and empty nextActions, and omit the other routes."},
    remainingWork:{type:"array",minItems:1,maxItems:20,items:object({work:{type:"string",maxLength:200},needsResult:{type:"boolean"}}),description:"With waitForItem or waitUntil: every piece of work left on this Item, one per entry, and whether it truly cannot start without the result (or before that time). Design, building, tests, scripts and card text usually can."},
    ownerSteps:{type:"array",minItems:1,maxItems:20,items:{type:"string",maxLength:200},description:"With approvalQuestion: everything this Item will need from the owner until it ends (approvals, logins, values to enter, phone checks), including steps that are not ready yet, so the owner is asked once. Shown on the card. Optional only for a scope or owner_action question with its own approvalOptions."},
    undeliveredLinks:object({...candidate,links:{type:"array",minItems:2,maxItems:2,
      items:object({assignmentId:string,successorId:string,messageId:string,replyId:string})}}),
    resumeBlockedTask:{...object({...assignment,taskId:string}),
      properties:{...assignment,taskId:string,approvalEventId:{type:"string",description:"Owner's approval event for this exact stopped Task. Omit to read the required approval scope without writing."}}},
    remediation:{...object({goalId:string,revision:integer,role:string,skill:string,instructions:string}),
      properties:{goalId:string,revision:integer,role:string,skill:string,instructions:string,...purpose,taskTitle:string,continueFrom:string,
        supersedes:{type:"string",description:"Exact collected, blocked OT linked by undeliveredLinks in this Item. Omit continueFrom."},
        registerOperation:{...object({requestId:string,operationId:string}),
          properties:{requestId:string,operationId:string,changeRef:{type:"string",description:"Existing evidence ID of a changed registration input or authority after the previous registration repair failed."}},
          description:"Use for a confirmed absent operation. Assign its implementation and registration, with operational readback as the result. Keep the original request and operation IDs across retries."}}}}}],
  nas_deploy_preflight:["producer","Read the NAS baseline for this Item's registered project before planning deployment.",object({itemNumber:integer,project:string})],
  nas_deploy_submit:["producer","Submit this Item's exact preapproved candidate through the existing registered NAS deployment service, or recover its original request without resubmitting. If the NAS still has no record of that original request (absent) 15 minutes after it was sent, calling this again with the same candidate resends it under the same request ID. A travel deployment that ended as failed has verified its return to the previous release: after clearing the cause, pass that request ID as retryOf to deploy the same candidate again without a new commit. recovery_required cannot be retried this way. After the same failure repeats it returns circuit_breaker_open: do not ask the owner. Have a PM fix the cause and reply with the candidate, the last failed request ID and the cause, then pass that assignment ID as fixAssignmentId for one more submission on this same Item (an owner approval naming both also works as approvalEventId).",
    {...object({itemNumber:integer,expectedVersion:integer,project:string,candidate:string}),
      properties:{itemNumber:integer,expectedVersion:integer,project:string,candidate:string,retryOf:string,fixAssignmentId:string,approvalEventId:string}}],
  nas_deploy_status:["producer","Read the original NAS request registered to this Item and candidate.",object({itemNumber:integer,project:string,requestId:string})],
  nas_script_run:["producer","Run one NAS admin script (such as an app server or gateway swap) through the registered runner. For work that can be undone, pass ownDecision true and do not ask the owner: the script must be in a collected PM reply's operationScripts with rollbackScript and checkScript (or writes false for a read-only script). Agent-One then runs the check after it, rolls back on failure and puts it in the daily summary. After rolled_back, read the refusal in the result: if a condition was not ready yet, fix that condition and call again with the same values (up to three runs in total); ask the PM for a new script only when the script itself is wrong. A read-only script may run again. A step that keeps running on the NAS must have its check end with a non-zero exit and a last output line of state running: the result is then still_running, nothing is rolled back, and calling again with the same values only checks. chat_not_registered means this chat belongs to another project. It returns owner_approval_required for data deletion, account permissions or sending outside; also ask the owner first for cost, or when the owner held this work back. Otherwise pass approvalEventId, the owner's approval on this Item. That approval is either the answer to your question card or the owner's plain Item comment starting with 승인 or 진행 after your latest request; that question or request must hold the script's full sha256, effect and rollback. A later owner comment that holds back or cancels withdraws it. The approval covers only the sha256 written in that question or request: when the script was changed, even only in comments, ask the owner again with the new sha256; the earlier approval returns approval_not_found. Agent-One checks the hash, runs a copy once per approval and script (when the last output line shows production was not changed, state refused with a non-zero exit or production_unchanged true such as a rehearsal on a copy, call again with the same approval after fixing the reason, up to three runs, without asking the owner again; an already_run result gives the effect that stopped it), and refuses while a web deployment on the same NAS is open; then it returns nas_busy, joins the NAS line and wakes this chat when the NAS is free, so call it again once with the same approval instead of scheduling checks. Use it instead of asking a PM chat to run production NAS writes.",
    (()=>{ const required={...item,project:string,scriptPath:string,scriptSha256:string,purpose:{type:"string",maxLength:300},timeout:{type:"integer",minimum:1,maximum:600}};
      return {...object(required),properties:{...required,approvalEventId:string,ownDecision:{type:"boolean"}}}; })()],
  register_nas_operation:["producer","Register a repeated NAS operation, such as an app server swap, as a fixed template once. The template must hold {{AGENT_ONE_CANDIDATE}} where the deployed commit goes. When a collected PM reply's operationTemplates holds this operation, sha256, effect and automatic restore, pass ownDecision true and do not ask. If it returns owner_approval_required, the owner approves it once: ask with advance_item's approvalQuestion (approvalKind operation) whose question or prerequisite holds the operation name and the template's full sha256, effect and automatic restore, then pass the owner's answer event. Agent-One stores the exact template bytes, so later edits to the file change nothing until it is registered again.",
    (()=>{ const required={itemNumber:integer,project:string,operation:{type:"string",pattern:"^[a-z0-9][a-z0-9-]{0,39}$"},templatePath:string,templateSha256:string,writes:{type:"boolean"}};
      return {...object(required),properties:{...required,approvalEventId:string,ownDecision:{type:"boolean"}}}; })()],
  nas_operation_run:["producer","Run a registered NAS operation for a commit whose web deployment on this project's NAS succeeded. Do not ask the owner: the registration was the approval, and a registered write restores itself on failure. Agent-One fills the commit into the stored template and runs it once per Item, operation, template and commit; a run whose last output line is state refused changed nothing and may run again, up to three times. If the NAS is busy it returns nas_busy, joins the NAS line and wakes this chat; call it again once then. Record the result on the Item. If it fails, have the PM fix the template and register the new version.",
    object({...item,project:string,operation:{type:"string",pattern:"^[a-z0-9][a-z0-9-]{0,39}$"},candidate:{type:"string",pattern:"^[a-f0-9]{40}$"},timeout:{type:"integer",minimum:1,maximum:600}})],
  nas_operation_list:["producer","List the NAS operations registered for a project with their template sha256 and whether they write.",object({project:string})],
  item_progress:["producer","Read the current Item version, verify active Orca work and registered replies, and schedule the next check when nothing is seen running. An Item is never shown as blocked by inference. time shows where this Item's time went so far (work, owner, item, slot, bundle, hold, assigned, planned, empty), in minutes.",object({itemNumber:integer})],
  resume_item_wait:["producer","In the original Item chat, resume a guarded wait only when Orca confirms its exact event and run. On item_changed, read the Item again.",object(item)],
  bind_formal_item:["producer","In the original Item chat at intake, record the full approved set of unused goal IDs, their project references and each responsible PM role before registering any goal. The binding is fixed inside this Agent-One installation.",object({...item,goals:{type:"array",minItems:1,items:object({goalId:string,projectRef:string,pmRole:{enum:formalPmRoles}})}})],
  complete_formal_item:["producer","In the original Item chat, mark the Item done only after every bound goal has current formal PM and independent OT proof, its NAS receipt and a verified official report in this chat. Use the current Item version.",object(item)],
  record_decision:["producer","Record a decision you made without asking the owner (screens and product choices, deployment, closing, waiting, how to do the work). It adds one line to the Item when the Item is in progress and goes into the owner's daily digest. Pass the current Item version.",
    {...object({...item,decision:{type:"string",maxLength:300},reason:{type:"string",maxLength:300}}),properties:{...item,decision:{type:"string",maxLength:300},reason:{type:"string",maxLength:300},
      whereToSee:{type:"string",maxLength:200,description:"For a screen or product choice you built without asking: where the owner can see it (a preview address, a screen name or the next deployment)."},
      undo:{type:"string",maxLength:300,description:"How to reverse the decision. Always give it while finish_track runs."}}}],
  finish_track:["producer","Carry an Item to its result without asking, only when the owner said at the start to finish without questions (for example 묻지 말고 끝까지, 모두 승인). start quotes that sentence in ownerWords, which Agent-One checks against the owner's own message in this chat, and lists the steps with minutes (use timeAllotted of similar work). While it runs, questions are refused: decide with the recommended option and record_decision with undo. Deleting data, sending outside, new cost, account or security changes and real trades not named in the owner's words are never executed: prepare them up to the last step and hold them. Each step ends with unit_done and checkedBy, a new audit_pm or ot assignment on this Item that compared the result with ownerWords and replied ready. Past twice the planned minutes, or after repeated wakes without progress, Agent-One pauses it: get the same check, then resume once, or report. report returns everything to tell the owner once at the end. stop when the owner says to stop.",
    {...object({action:{enum:["start","unit_done","hold","resume","report","stop","view"]},itemNumber:integer}),properties:{action:{enum:["start","unit_done","hold","resume","report","stop","view"]},itemNumber:integer,
      ownerWords:{type:"string",maxLength:500,description:"For start: the owner's sentence, word for word."},
      units:{type:"array",minItems:1,maxItems:12,description:"For start: the steps to the result.",items:object({name:{type:"string",maxLength:120},minutes:integer})},
      unit:{type:"string",maxLength:120,description:"For unit_done: the step name."},result:{type:"string",maxLength:500,description:"For unit_done: what came out and where it is."},
      checkedBy:{type:"string",maxLength:128,description:"For unit_done and resume: the assignment ID of the independent check. Each check counts once."},
      step:{type:"string",maxLength:300,description:"For hold: the step left for the owner."},prepared:{type:"string",maxLength:500,description:"For hold: what is ready and how to run it."},
      reason:{type:"string",maxLength:500,description:"For resume: what changes from here."}}}],
  issue_board:["producer","Objections and proposals that bots put in their replies, and complaints the owner made in passing. answer each open objection once in the same turn after checking its evidence: accept and correct the instruction, or reject with evidence. Both sides go to the owner's daily digest, and work never waits for it. When the owner says something is wrong with how the work goes (for example 왜 이렇게 오래 걸려), add those words exactly. ownerSaid records the owner's own decision on an issue and is final.",
    {...object({}),properties:{add:{type:"string",maxLength:500},answer:{...object({id:integer,verdict:{enum:["accept","reject"]},reason:{type:"string",maxLength:500}}),
      properties:{id:integer,verdict:{enum:["accept","reject"]},reason:{type:"string",maxLength:500},ownerSaid:{type:"string",maxLength:500}}}}}],
  owner_answers:["producer","Find how the owner answered similar questions on any Item. Use it before you decide something the owner may have a preference on and before you ask. An earlier answer guides a choice you may make yourself; it never approves a new deletion, cost, outside message, permission or production script.",
    object({query:{type:"string",minLength:2,maxLength:300}})],
  improvement_cycle:["producer","The weekly fix of one repeated cause in how the bots work. Without arguments it shows this week's symptom counts, open way-of-working proposals and earlier rounds. When the daily digest says a cause is due, choose one symptom with its cause, the change and the proposals it covers; the next field says how to hand it over. applied records the merged pull request or changed instruction, and four weeks later Agent-One counts the symptom again. conclude decides keep or revert when it did not drop, dismiss closes proposals not worth doing, and extend records the owner's words to go on after the four trial rounds.",
    {...object({}),properties:{choose:{...object({symptom:{enum:Object.keys(symptomNames)},cause:{type:"string",maxLength:500},change:{type:"string",maxLength:500}}),
        properties:{symptom:{enum:Object.keys(symptomNames)},cause:{type:"string",maxLength:500},change:{type:"string",maxLength:500},commonCause:{type:"string",maxLength:500},proposals:{type:"array",maxItems:100,items:integer}}},
      applied:object({reference:{type:"string",maxLength:200}}),conclude:object({round:integer,decision:{type:"string",maxLength:300}}),
      dismiss:object({proposals:{type:"array",minItems:1,maxItems:100,items:integer},reason:{type:"string",maxLength:300}}),extend:object({ownerWords:{type:"string",maxLength:500}})}}],
  owner_profile:["producer","How the owner wants work done. Confirmed rules go into every assignment, so the owner need not repeat them. When the owner says how they want work done from now on, add one short general rule with their exact words in ownerWords; project limits it to one project. A pattern you only noticed goes in without ownerWords and stays a candidate until the owner agrees (confirm). Not for one-off instructions, and a rule never approves a deletion, cost, outside message, permission or production change. withdraw a rule the owner changed and withdrawLesson a wrong lesson. Call it without arguments to list.",
    {...object({}),properties:{add:{...object({rule:{type:"string",maxLength:200}}),properties:{rule:{type:"string",maxLength:200},ownerWords:{type:"string",maxLength:500},project:{type:"string",maxLength:80}}},
      confirm:object({id:integer,ownerWords:{type:"string",maxLength:500}}),withdraw:object({id:integer,reason:{type:"string",maxLength:300}}),withdrawLesson:object({id:integer,reason:{type:"string",maxLength:300}})}}],
  work_notes:["producer","Per-project switch for shared work notes and short progress, and its feature cards. project turns it on or off (enabled), lists other names people use for the same project (aliases, the whole list each time) and what always needs a full test and an independent review there (alwaysReview, in the owner's words). Turning it off affects only new assignments and keeps the cards. card shows one card, or archives it with a reason when it is wrong or its feature is gone. PMs write the cards in their replies; never write one yourself. Call it without arguments to list.",
    {...object({}),properties:{project:{...object({name:{type:"string",minLength:1,maxLength:80}}),properties:{name:{type:"string",minLength:1,maxLength:80},enabled:{type:"boolean"},
        aliases:{type:"array",maxItems:10,items:{type:"string",minLength:1,maxLength:80}},alwaysReview:{type:"string",maxLength:300}}},
      card:{...object({project:{type:"string",maxLength:80},name:{type:"string",maxLength:60}}),properties:{project:{type:"string",maxLength:80},name:{type:"string",maxLength:60},archive:{type:"string",maxLength:300}}}}}],
  owner_checks:["producer","List checks only the owner can do that must not hold up the work, such as trying a screen on a real phone. add records one for an Item, and it is shown in the owner's daily digest for seven days while the Item continues or closes. When the owner reports a result in any chat, pass settle with the check id and result; if it failed, create one Item to fix it. Use approvalKind owner_action instead only when the next step cannot start without the owner, such as a login or materials.",
    {...object({}),properties:{itemNumber:integer,add:{type:"string",maxLength:300},settle:object({id:integer,result:{type:"string",maxLength:300}})}}],
  owner_requests:["producer","Requests people made, kept apart from Items until they work in production. As soon as the owner or a colleague asks for something, add their own words, the day they asked and the Item that does it. Closing or releasing that Item does not close the request: settle it with works only after seeing it work in the app or production, or not_working to reopen it and link the Item that continues. Requests that can start now go before work bots found. postpone only with the person's words that put it off. Call it without input to list open requests. The item dashboard shows them to the owner. stage: new (no Item), open, next (loaded in the next release), shipping, out (left out or rolled back), check (finished, not confirmed), later.",
    {...object({}),properties:{add:{...object({words:{type:"string",maxLength:500},askedAt:{type:"string",pattern:"^\\d{4}-\\d{2}-\\d{2}$"},project:{type:"string",maxLength:80}}),
      properties:{words:{type:"string",maxLength:500,description:"The person's own words, without credentials."},askedAt:{type:"string",pattern:"^\\d{4}-\\d{2}-\\d{2}$",description:"The day they first asked."},project:{type:"string",maxLength:80},
        askedBy:{type:"string",maxLength:40,description:"Only when someone other than the owner asked."},itemNumber:{type:"integer",minimum:1}}},
      link:object({id:integer,itemNumber:integer}),settle:object({id:integer,outcome:{enum:["works","not_working","withdrawn"]},checked:{type:"string",maxLength:300}}),
      postpone:object({id:integer,ownerSaid:{type:"string",maxLength:300}})}}],
  complete_existing_item:["producer","Close an unbound existing Item from its original chat once its completion criteria are checked. Do not ask the owner first: pass basis with the evidence you checked, and the close is recorded on the Item, which the owner can reopen. When the Item has finished work or NAS deployments, evidence must cite at least one of their IDs, and every cited ID must be finished on this Item (a completed dispatch, an assignment ID that replied, or a succeeded deployment); a refusal lists the IDs it found. Without basis it closes only when the owner's latest action on the Item is a close answer such as 닫기, or the operator recorded approval for that exact Item version. Refused while the owner's question is open, after the owner answered to keep it open, while an assignee is seen working now (active_worker), or while a reply is unread (reply_uncollected: collect it first). Assignment records left without a reply do not stop the close and are listed on the Item. Bound formal Items use complete_formal_item, unless release loads the verified fix into the open release Item; its independent review and production checks then belong to that release Item.",
    {...object(item),properties:{...item,basis:{type:"string",maxLength:500,description:"The completion criteria you checked and where the evidence is, in plain Korean. Recorded on the Item."},
      evidence:{type:"array",maxItems:10,items:{type:"string",maxLength:128},description:"With basis: IDs of finished work (completed dispatches or assignment IDs that replied) or succeeded NAS deployment requests on this Item that prove completion."},
      release:{...object({releaseItem:integer,commit:{type:"string",pattern:"^[a-f0-9]{40}$"},change:{type:"string",maxLength:1000},postDeployCheck:{type:"string",maxLength:1000}}),
        properties:{releaseItem:{type:"integer",minimum:1,description:"Number of the project's open release Item."},commit:{type:"string",pattern:"^[a-f0-9]{40}$",description:"The commit on the bundle branch that a collected PM reply of this Item or of the release Item reports in requiredOutputs.release with testsPassed true. One reply can cover several fixes."},
          change:{type:"string",maxLength:1000,description:"What the user will see, in plain Korean."},postDeployCheck:{type:"string",maxLength:1000,description:"What to check in production after the release, including checks moved from this Item."},
          extraWork:{type:"string",maxLength:500,description:"Database, app server or new app version work this fix needs at release."},
          foundByBots:{type:"boolean",description:"true when no person asked for this fix: a bot found it during review, testing or a production check. It then ships with the next release instead of starting one. Leave it out for a fix the owner or a colleague asked for, and for finishing such a fix that did not work in production."}},
        description:"With basis: close a fix that is verified but not deployed yet, by handing it to the project's release bundle. Agent-One checks the commit and test result in the PM reply, records the fix in the bundle and writes on the Item that it goes out with the next release."}}}],
  release_bundle:["producer","Manage a project's release bundle: fixes close once verified and handed over with complete_existing_item's release, and one release Item ships them together. open registers this Item as the project's bundle (one open bundle per project). ready wakes the release Item now, when no fix a person asked for is still in progress in the project (do not wait for fixes bots found), or when the owner asks to deploy (ownerAsked). It is refused while only foundByBots fixes are loaded; they ship with the next release. Otherwise Agent-One wakes it 24 hours after the first fix. lock fixes the commit to deploy. Until that release goes out, and before any redeploy, call it again with a new candidate and takeIn so fixes finished meanwhile ship together; retest only what was added. Leave out only a fix that would delay the release much. Also call it again after leaving a fix out. record writes each fix's result as soon as it is seen, which also wakes Items waiting for this release: applied after its production check, excluded when it was left out (followUpItem is the new Item that repairs it), rolled_back when production went back to the previous version, carried when it is live but a check such as a real phone is still open and a later release of the project is already live (followUpItem is that release Item, note is the open check). The release Item closes only when every fix is applied, excluded or carried. item_progress on the release Item lists the fixes. Call open, lock and record in the release Item's chat; ready works from any chat of the secretary.",
    {...object({action:{enum:["open","ready","lock","record"]},itemNumber:integer}),properties:{action:{enum:["open","ready","lock","record"]},itemNumber:{type:"integer",minimum:1,description:"The release Item."},
      ownerAsked:{type:"boolean",description:"For ready: true only when the owner said to deploy now."},
      project:{type:"string",maxLength:80,description:"For open: the project's usual name. Use the same name every time."},candidate:{type:"string",pattern:"^[a-f0-9]{40}$",description:"For lock: the bundle branch commit to deploy."},
      takeIn:{type:"array",maxItems:50,items:{type:"integer",minimum:1},description:"For lock: Items loaded in the project's next bundle to ship with this one; candidate must contain them. Required when that bundle holds finished fixes; an empty list leaves them all."},
      results:{type:"array",minItems:1,maxItems:50,description:"For record.",items:{...object({itemNumber:integer,outcome:{enum:["applied","excluded","rolled_back","carried"]},note:{type:"string",maxLength:300}}),
        properties:{itemNumber:integer,outcome:{enum:["applied","excluded","rolled_back","carried"]},note:{type:"string",maxLength:300,description:"What was checked in production, or why it was left out."},followUpItem:{type:"integer",minimum:1}}}}}}],
  list_stuck_item_chats:["producer","List this bot's Items whose original chat Agent-One recorded as stopped after repeated failed turns (chat_turn_failed) and that are candidates to move to this chat with transfer_item_chat (which still checks every condition). Scans the first 64 in-progress, planned or waiting Items and sets truncated when there are more. Read-only: it changes nothing.",object({})],
  transfer_item_chat:["producer","Move an unbound Item to this authenticated secretary chat when its original secretary chat can no longer run. Allowed only for the same bot, an idle or gone original chat, no active worker, no formal binding, and the owner's own close answer to this bot's question on the Item, basis with the completion evidence you checked (refused while the owner's question is open or after the owner answered to keep it open), or Agent-One's own record that the original chat stopped after repeated failed turns (chat_turn_failed). Records the move on the Item, keeps its history, then lets item_progress and complete_existing_item run here. Pass the current Item version.",
    {...object(item),properties:{...item,basis:{type:"string",maxLength:500,description:"The completion criteria you checked and where the evidence is. Pass the same basis to complete_existing_item afterwards."}}}],
  assign_role:["producer","Dispatch a registered assignment to its approved native role with the pinned primary skill. Assign a formal specialist PM for each goal and independent OT for the archived candidate. PMs may delegate optional workers within their own role.",assignmentRequest({...assignment,role:string,skill:string,instructions:string},{
    continueFrom:{type:"string",description:"Existing replied assignment ID for a new step in the same goal and role."},
    notRequested:{...object({kind:{enum:["damage","found","routine"]},why:{type:"string",maxLength:300}}),description:"For an Item's first assignment when no person asked for the work: damage (money or data is going wrong, or production is down), found (a small fix a bot found) or routine (scheduled checks and operations), and why. Leave it out for a person's request; record that with owner_requests instead. Refused while a request could start now (owner_request_waiting, except damage), and found is allowed for one Item per release that carried a person's request (one_round_per_release)."},
  })],
  reassign_role:["producer","After collecting a blocked/incomplete handoff, choose a repair or a different authorized PM. Supply the resolved input and a new stable assignment ID. If only the owner can resolve it, report the specific decision in the original chat. Never mark it complete.",assignmentRequest({...assignment,role:string,skill:string,instructions:string,supersedes:string})],
  assign_rework:["producer","Link a failed observation on the current candidate to a specialist repair assignment. Identical rework returns duplicate with the original assignment ID and recorded outcome. Reuse the original ID to collect new replies.",assignmentRequest({...assignment,role:string,skill:string,instructions:string,candidateSha256:string,evidenceId:string,supersedes:string})],
  link_followup:["producer","Record that a later finished assignment already covered an earlier specialist assignment that was blocked or never delivered, so the earlier one no longer holds the goal open. The goal and revision must match and the successor must serve the same criteria. An assignment for an earlier candidate is settled by the same role's finished assignment on the current candidate, OT included. Other independent OT results need a retest instead.",
    object({...assignment,successorId:string,reason:string})],
  wait_role:["producer","Wait briefly for the assigned bot in its original Orca chat. If it finished without a verified reply, act on blocked_no_wake. Use the original assignment ID if a verified reply later arrives.",object(assignment)],
  collect_role:["producer","On a native reply wake, collect by original assignment ID. Read the blocker and choose supported rework, redistribution or an owner decision. Review inline files; submit only verified originals, then dispatch independent OT on the archived edition. Ask wiki for past decisions, failures and project history, and when editions or sources must be compared.",object(assignment)],
  propose_experience:["producer","Propose a scoped lesson for the current candidate.",object({...candidate,role:string,id:string,statement:string})],
  verify_experience:["evaluator","Verify a scoped lesson against accepted evidence.",object({role:string,id:string,evidenceId:string})],
  withdraw_experience:["producer","Withdraw an obsolete scoped lesson. Also use it when the owner asks to stop using or to correct a lesson; propose the corrected lesson with a new ID.",object({role:string,id:string,reason:string})],
  list_experiences:["producer","List the lessons a role keeps for this project with their state (candidate, verified, withdrawn) so the owner can review, correct or stop them.",object({role:string})],
  register_chat_goal:["producer","Register and bind this goal to the current secretary chat so assignments and the official report return here. Use this tool for requests originating in a secretary chat. If caller verification fails, keep the goal unregistered in that chat. For a new revision, provide approvalEventId for the owner's latest exact revisionProposal.confirmation comment on the original Item. Pass itemNumber, the open Item of this chat the goal serves, unless bind_formal_item already bound it; without it the Item cannot see this goal's assignments and may wake you while a PM works. Pass projectRef, the project this goal belongs to, in the name used before (knownProjects lists them), so the PM gets that project's progress and earlier work. Calling again with the same revision only adds the Item link and the project.",{
    ...object({...baseline,chatId:string}),properties:{...baseline,chatId:string,approvalEventId:string,itemNumber:integer,projectRef:string}}],
  register_goal:["producer","Record a standalone goal without a secretary-chat origin. For a request in the original secretary chat, use register_chat_goal.",object(baseline)],
  read_project_progress:["both","Read the shared brief before starting or resuming work. For a formal Item goal, pass its goal ID to read the bound project's brief.",
    {type:"object",properties:{goalId:string},additionalProperties:false}],
  record_project_progress:["producer","Update the shared brief with the confirmed decisions, open questions, next action, and evidence for the latest revision of a registered goal.",object({goalId:string,revision:integer,summary:string,next:string,evidence:string})],
  goal_status:["producer","Read the current baseline, candidate and requiredTests with evidence IDs. usage gives token and working-minute totals per role and per team member type, measured per assignment from send to reply (subagent usage is included in the role); unmeasured assignments are not zero. Use collect_role to check outstanding replies, reassign_role for blocked assignments or assign_rework for recorded failures. Use finish for the acceptance decision. For a scope change, pass proposedRevision, present the prior and proposed criteria to the owner, and obtain the returned confirmation as an owner comment on this Item.",{
    ...object({goalId:string}),properties:{goalId:string,proposedRevision:object({revision:integer,objective:string,requiredTestIds:strings})}}],
  replace_candidate:["producer","Submit a corrected build against the same baseline. Specify the superseded candidate hash.",object({...baseline,previousCandidateSha256:string,files})],
  submit:["producer","Archive original bytes for a goal revision. Retry with identical inputs. A receipt alone does not accept the goal.",
    object({...baseline,files})],
  replay_archive:["producer","Resume a previously authorized archive event without supplying the source again.",
    object({goalId:string,revision:integer})],
  search:["producer","Find authorized archived text and filenames in this project's library. If present, report the archiveVerificationFailures codes with incomplete results.",
    object({libraryId:string,text:string})],
  read_original:["librarian","Read a verified pinned small text original for comparison. Other formats return a private link.",
    object({libraryId:string,sourceId:string,revision:integer,manifestSha256:string,file:string})],
  wiki_list:["librarian","List this project's wiki collection under the library's wiki folder. Creates the collection skeleton on first use.",
    object({libraryId:string})],
  wiki_read:["librarian","Read a wiki file in this project's collection, or SCHEMA.md, index.md and projects/index.md. Returns its sha256 for a later write.",
    object({libraryId:string,path:string})],
  wiki_write:["librarian","PROMOTE: create or update one note in this project's wiki collection after the Save Filter in SCHEMA.md passes. Decision, error and source notes cite at least one current archived edition. Pass the file's current sha256, or an empty string for a new note; a conflict means read it again. Every write is logged.",
    object({libraryId:string,type:{enum:["index","project","decision","error","concept","source","design","dev-task","handoff"]},
      name:{type:"string",description:"kebab-case file name without .md; decisions and handoffs start with YYYY-MM-DD-. Ignored for index and project."},
      title:string,status:{enum:["draft","active","superseded","contested"]},tags:strings,
      sources:{type:"array",items:{type:"object",properties:{sourceId:string,revision:integer,manifestSha256:string,file:string,locator:string},
        required:["sourceId","revision","manifestSha256","file"],additionalProperties:false}},
      supersedes:strings,body:{type:"string",description:"Markdown body after the title, ending with a ## Links section of full-path [[links]]."},
      summary:{type:"string",description:"One-line log entry."},expectedSha256:string,
      operation:{enum:["promote","lint"],description:"Logged command; use lint when the write records a LINT pass."}})],
  checkpoint:["producer","Preserve approved milestone files before final submission. Keep the same checkpoint ID on retries.",
    object({...checkpoint,files:{type:"array",items:object({path:string,base64:string})}})],
  replay_checkpoint:["producer","Resume an approved checkpoint after the NAS becomes available.",object(checkpoint)],
  inspect:["evaluator","Read one exact archived original for independent testing.",
    object({goalId:string,revision:integer,file:string})],
  evidence:["both","Record observed evidence. In the current candidate's assigned OT chat, every testId must start with ot:; record a goal criterion such as V3-169-01 as ot:V3-169-01.",
    object({...candidate,id:string,testId:string,expected:string,observed:string,sourceRef:string,verdict})],
  ot:["evaluator","Register a verdict in the assigned OT chat citing its own evidence IDs. Reply to the original handoff with the same candidate, verdict and evidence IDs.",
    object({...candidate,verdict,evidenceIds:strings})],
  finish:["producer","Check the formal PM reply, current independent OT reply and evidence, and NAS receipt. For one goal report reply with report.chatReply once. For several goals in one Orca chat, paste each report.chatReplyBlock once in the same assistant response, including its two marker lines, and recheck receipts before closing the Item. If the result has libraryPromotion, dispatch it once with assign_role using its fields after the report.",
    object({...candidate,unresolved:integer})],
};

const hex64=/^[a-f0-9]{64}$/u;
// 설치 폴더 releases/<해시> 안에서 실행 중일 때, 새 판본이 설치되면 같은 명령으로 새 판본 MCP 프로세스를 띄운다.
// 개발 checkout이나 시험에서는 undefined다. 대화는 그대로 두고 도구만 새 판본으로 넘기기 위해 쓴다.
export function releaseSwitch({packageRoot=resolve(import.meta.dirname,"../.."),argv=process.argv,execArgv=process.execArgv,
  platform=process.platform,start=spawn,env=process.env}={}) {
  // 넘겨받아 뜬 프로세스는 스스로 다시 넘기지 않는다. 처음 뜬 프로세스가 바꿔 주므로 옛 판본이 사이에 쌓이지 않는다.
  // 표시는 읽고 지워서, 이 프로세스가 띄우는 다른 프로그램에 물려주지 않는다.
  const handed=env.AGENT_ONE_RELEASE_CHILD;
  delete env.AGENT_ONE_RELEASE_CHILD;
  if (handed) return;
  const own=basename(packageRoot), releases=dirname(packageRoot), root=dirname(releases);
  if (!hex64.test(own) || basename(releases)!=="releases" || !argv[1]) return;
  return (current=own) => {
    let next;
    try { next=JSON.parse(readFileSync(join(root,"installation.json"),"utf8").replace(/^\uFEFF/u,"")).active; } catch { return; }
    if (!hex64.test(next ?? "") || next===current) return;
    const target=join(releases,next);
    // 설치 관리자가 받아 둔 판본만 쓴다(판본 폴더 이름이 그 판본 설명 파일의 해시와 같아야 함).
    if (installedViewerRelease(target,platform)!==next) return;
    // Windows는 판본 안의 operate.mjs를 직접 실행하고, Mac은 설치 폴더의 manage.mjs가 새 판본을 고른다.
    // Node는 packageRoot의 링크를 풀지만 argv[1]은 실행한 경로 그대로라, 둘 다 실제 경로로 비교한다.
    const script=realpathSync(argv[1]), running=realpathSync(packageRoot);
    const entry=script.startsWith(running+sep) ? join(target,relative(running,script)) : argv[1];
    if (!existsSync(entry)) return;
    return Object.assign(start(argv[0],[...execArgv,entry,...argv.slice(2)],{stdio:["pipe","pipe","inherit"],windowsHide:true,
      env:{...env,AGENT_ONE_RELEASE_CHILD:"1"}}),{release:next});
  };
}

export async function serveTools(runtime,role,{nextRelease=releaseSwitch(),input=process.stdin,output=process.stdout,checkEvery=5000,
  childExited=code=>process.exit(code ?? 0)}={}) {
  if (role === "librarian" && !runtime.hasLibrarian) throw new Error("No read-only librarian binding");
  const available=Object.entries(tools).filter(([name,t])=>{
    if (role === "librarian") return t[0] === "librarian" || name === "search";
    if (name === "checkpoint" || name === "replay_checkpoint") return role === "producer" && runtime.checkpointCapture;
    return t[0]===role || t[0]==="both";
  });
  // 새 판본으로 넘긴 뒤에는 모든 요청을 새 프로세스에 그대로 전달하고, 도구 목록이 바뀌었다고 대화에 알린다.
  let child, initialize, checkedAt=0, closed=false;
  // 새 프로세스가 아직 답하지 않은 요청이다. 비어 있을 때만 다음 판본으로 바꾼다.
  const unanswered=new Set();
  const handOver=async()=>{
    if (!nextRelease || !initialize || Date.now()-checkedAt<checkEvery) return;
    checkedAt=Date.now();
    let started;
    try { started=nextRelease(child?.release); } catch { return; }
    if (!started) return;
    const handshake="agent-one-release-switch";
    const ready=new Promise((resolve,reject)=>{
      started.once("error",reject);
      started.once("exit",()=>reject(Error("exited")));
      createInterface({input:started.stdout,crlfDelay:Infinity}).on("line",line=>{
        let id;
        try { id=JSON.parse(line).id; } catch { /* 그대로 전달한다. */ }
        if (id===handshake) return resolve();
        unanswered.delete(id);
        output.write(line+"\n");
      });
    });
    started.stdin.write(JSON.stringify({jsonrpc:"2.0",id:handshake,method:"initialize",params:initialize})+"\n");
    started.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
    try { await ready; } catch { started.kill(); return; }
    // 새 판본 프로세스가 끝나면 이 프로세스도 끝내서 대화가 연결이 끊긴 것을 알게 한다.
    started.on("exit",code=>{ if (!closed && child===started) childExited(code); });
    // 앞서 넘겨받은 판본은 답할 것이 없으므로 입력을 닫아 스스로 끝나게 한다.
    const previous=child;
    child=started;
    previous?.stdin.end();
    output.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"})+"\n");
  };
  const forward=line=>{
    try { const {id,method}=JSON.parse(line); if (method && id!==undefined) unanswered.add(id); } catch { /* 그대로 전달한다. */ }
    child.stdin.write(line+"\n");
  };
  for await (const line of createInterface({input,crlfDelay:Infinity})) {
    let msg;
    const send=(value)=>output.write(JSON.stringify({jsonrpc:"2.0",id:msg?.id??null,...value})+"\n");
    if (child) {
      if (!unanswered.size) await handOver();
      forward(line);
      continue;
    }
    try {
      msg=JSON.parse(line);
      if (!Object.hasOwn(msg,"id")) continue;
      if (msg.method==="tools/list" || msg.method==="tools/call") {
        await handOver();
        if (child) { forward(line); continue; }
      }
      if (msg.method==="initialize") {
        initialize=msg.params ?? {};
        const offered=msg.params?.protocolVersion;
        send({result:{protocolVersion:["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(offered)?offered:"2025-06-18",
          capabilities:{tools:{listChanged:true}},serverInfo:{name:"agent-one",version:"1.0.0"}}});
      } else if(msg.method==="ping") send({result:{}});
      else if(msg.method==="tools/list") send({result:{tools:available.map(([name,[,description,inputSchema]])=>({name,description,inputSchema}))}});
      else if(msg.method==="tools/call" && available.some(([name])=>name===msg.params?.name)) {
        try {
          const value=await runtime.execute(role,msg.params.name,msg.params.arguments);
          send({result:{content:[{type:"text",text:JSON.stringify(value)}]}});
        } catch(error) { send({result:{isError:true,content:[{type:"text",text:error.message}]}}); }
      } else send({error:{code:-32601,message:"Unknown method or tool"}});
    } catch {send({error:{code:-32600,message:"Invalid request"}});}
  }
  closed=true;
  child?.stdin.end();
}

// Reuse the existing host lifetime. No LLM calls or consuming mailbox checks.
export function startWakeReconciliation(runtime) {
  let stopped=false, timer, active;
  function tick() {
    active=runtime.reconcileWakes().catch(()=>{}).finally(()=>{
      if (!stopped) { timer=setTimeout(tick,5000); timer.unref(); }
    });
  }
  tick();
  // PC가 바쁘면 위 확인 한 번이 몇 분씩 걸리므로, CPU 기록은 따로 남긴다.
  const load=setInterval(()=>{ try { runtime.recordLoad?.(); } catch { /* 다음 기록에서 다시 남긴다. */ } },15_000);
  load.unref();
  return async ()=>{ stopped=true; clearTimeout(timer); clearInterval(load); await active; };
}
