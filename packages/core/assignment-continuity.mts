// 끊긴 배정을 다른 대화나 공급자가 이어받고, 뒤 배정이 끝낸 앞 배정을 정리한다.
import type {DatabaseSync} from "node:sqlite";

type Row={goal:string;revision:number;assignment:string;role:string;sending:number;message:string|null;chat:string|null;
  reply:string|null;body:string;rowid?:number};

export const handoffRule="Keep handoffFile in your bot home current after each finished step, and put the same text in the reply as handoff. "+
  "Use at most 60 lines: goal and criteria, worktree and branch, finished work with evidence paths, team members used and what they returned, decisions and why, remaining work, the next step and open questions. "+
  "Another provider or chat continues from it alone. Never write credentials in it.";
export const workspaceRule="Make git worktrees inside the project's checkout on this computer at .worktrees/<name>, and keep designs, evidence, deploy preparation and scratch files at .agent-one/<assignment>/ in the same checkout. "+
  "List both folders in that repository's .git/info/exclude. Never create work folders at a drive root or a shared short path such as C:\\wt, and give team members and workers the same locations. "+
  "When the assignment ends and its branch is merged or its candidate recorded, remove the worktree with git worktree remove.";
// 시험이 시스템 임시 폴더에 남긴 폴더 2만여 개가 C 드라이브 12.7GB를 차지했다(2026-12-28). PM과 독립 OT 모두 시험을 돌리므로 모든 배정에 넣는다.
export const tempRule="Make temporary folders for tests in .agent-one/<assignment>/tmp/ inside the project's checkout (point TEMP, TMP and --basetemp there, and keep .agent-one/ in .git/info/exclude), and before you reply delete only the ones you made; if a test cannot run there, for example because the path is too long, use the system temporary folder and delete yours the same way.";
// PM 대화(Claude 자동 모드)는 운영 쓰기를 안전장치가 막는다(2026-12-19 Item 153). 운영 쓰기는 비서가 소유자 승인으로 Agent-One 실행기(nas_script_run)에서만 실행한다.
export const operationRule="Never run writes to the NAS or a production database from this chat, even if the instructions ask for it: app server or gateway swaps, schema or table changes, data fixes, service restarts. "+
  "Read-only checks are fine. Instead, write each operation as a script under .agent-one/<assignment>/, run its read-only checks, and return requiredOutputs.operationScripts as an array of "+
  "{path, sha256 (all 64 hex characters of the exact bytes), writes, effect, rollback, rollbackScript:{path,sha256}, checkScript:{path,sha256}, checkBefore, checkAfter} in the order to run. "+
  "For a script that writes and can be undone, give both scripts: checkScript only reads and exits 0 when the change works, and rollbackScript restores the previous state, exits 0 on success and is safe to run when the change was applied fully, partly or not at all. With them the secretary runs it without asking the owner, and Agent-One checks it and rolls back on failure. Leave them out when it cannot be undone. "+
  "Do not change a script after you report its sha256; if it must change, report the new hash. "+
  "For an operation repeated on every deployment, such as an app server swap, return requiredOutputs.operationTemplates instead: {operation, path, sha256, writes, effect, rollback} for one fixed template in the project repository "+
  "that holds {{AGENT_ONE_CANDIDATE}} where the deployed 40-character commit goes and restores the previous version itself on failure. A template is registered once; later deployments reuse it. The secretary runs them with the Agent-One runner and asks the owner only for data deletion, sending outside, cost, account permissions or work that cannot be undone. "+
  "Web deployments submitted through the registered NAS deployment service are not affected by this rule.";
// 수정 Item은 검증이 끝나면 배포 묶음에 넘기고 닫는다(2026-12-22 소유자 결정). 비서는 이 회신의 커밋과 시험 결과로 넘긴다.
export const releaseRule="When the instructions name a bundle branch, finish the fix in this one assignment: find the cause, change it, test it, merge it into that branch, and run the tests for what you changed and the type check on the merged branch. "+
  "Do not run the full test suite unless these instructions tell this assignment to run it now. "+
  "Before you reply, check your change yourself against every criterion of the goal, including what happens on failure, without permission and after undo, and not only with tests of the parts: do it once from the first thing a person does to the last result and write any stretch you could not do in release.tests; the independent review checks the same things, and a defect found there costs another round. "+
  "When the instructions list several small fixes, do all of them in this one assignment, one commit per fix, and run those tests once at the end. If one of them turns out to be large or fails twice, leave it out of the bundle branch, finish the rest, and name it with the reason in release.leftOut. "+
  "Merging into and pushing that bundle branch is part of the assignment; never merge into the main branch or deploy it yourself. "+
  "Return requiredOutputs.release as {branch, commit (the full 40-character commit on the bundle branch after your merge), testsPassed (true only when the tests you ran on that commit show no failure caused by these changes), tests (what ran, the result, and any failure that already existed before these changes or came from the test folder or a timeout, with how you confirmed it), change (what the user will see), postDeployCheck (one check that runs from what a person first presses or sends to the last result), extraWork (database, app server or app version work, if any)}. "+
  "Do not wait for review or deployment: one independent review covers the whole bundle. "+
  "When the change shows on a screen and the project has a command that serves a preview with test data on this computer, run it from the bundle branch after your merge, confirm the changed screen opens, leave it running, and return release.preview as {address, screen, stop (the command that ends it)}. "+
  "Keep one preview per project: end the earlier one first. Never point it at production data or open it beyond this computer. If there is no such command or it does not start, leave preview out and return release.previewSkipped with the reason in one Korean sentence and the screen where the owner will see the change after deployment; it does not hold up the reply. When no screen changed, return release.previewSkipped as \"no screen change\".";
// 배포 하나가 배정 8~9개로 쪼개져 대화를 여는 값과 비서의 대조가 배포 비용의 대부분이었고, 배포 뒤 화면 전체를 훑어 찾은 흠이 다음 배포를 만들었다(2027-01-01 소유자 결정).
export const releaseRunRule="This assignment belongs to the release Item. Do everything that comes before submission in this one assignment and reply once: make the fixes the instructions list, one commit per fix, leaving one that gets stuck out (release.leftOut) so the rest ships, then bring the bundle branch to the commit to ship, run the tests the changes call for, build the web output, app file and images they need, write the release notes, and return every candidate file with its path and SHA-256 and the final 40-character commit. "+
  "Run the full test suite only in three cases, and then once: this release upgrades the language, framework or another base program or changes the shared test or build setup, changes the sign-in check every screen passes through, or changes code that places real orders. Otherwise, and when in doubt, run only the tests of what changed and of the code that uses it; apply a database structure change to a test database. Repair what fails here and rerun only that. Do not stop between these steps to report or to ask for the next one; reply blocked only for something neither you nor your team can do. "+
  "When the instructions ask for the check after deployment, check only each fix's postDeployCheck and that the app opens, signs in and shows its main screen. Do not go through other screens looking for faults. "+
  "Put any small fault you happen to see in proposals with kind task; it is not part of this release. Name it as a blocker only when money, data or sign-in is wrong or a feature cannot be used at all.";
// 앞 단계 결과가 모자라 막힌 회신이 14일에 16건쯤이었고, 앞 담당에게 바로 물은 경우는 몇 분 안에 풀렸다(2026-12-26 측정).
export const askRule="When an earlier result you depend on is missing, unclear or contradicts what you see, ask whoever did it instead of guessing or replying blocked. earlierWork lists recent work of this project; to is the chat that did it. "+
  "First look in the files and records you were given. Then send one question: orca orchestration send --to <to> --type question --subject <short title> --body-file <file>. Name the assignmentId, what you need and why. If that chat cannot be reached, send it to bot:<bot> with --chat new and tell it to read handoffFile in its bot home. "+
  "Go on with work that does not need the answer. If none is left, set a one-time wake for this chat 10 minutes ahead with orca automations create and end the turn; the answer wakes you earlier. If no answer came by then, choose the safest reading and say so in the reply, or reply blocked when a wrong guess could not be undone. "+
  "Ask only for facts and at most twice per assignment. Do not hand over work, change the scope or ask for a review verdict this way; those go to the secretary in the reply. Write what you asked and the answer in the handoff. "+
  "When another bot asks you, answer that message with orca orchestration reply from what you know, name the evidence, start no new work, and then continue your own.";
export const itemRule="The secretary tracks this assignment on its own Orca Item. Do not open a new Item for it. "+
  "If you already opened an Item in this chat for this assignment, mark it done with a one-line evidence comment right after you send the reply. "+
  "Do not leave it waiting for the secretary's review, merge or deployment: rework after a failure or something a person newly asks for comes as a new assignment. "+
  "Put follow-up ideas and later review lists in the reply as proposals for the secretary, not in a parked Item.";
export const premiseRule="Treat a fact, expected behaviour, file path or done condition in instructions as confirmed only when it says where it was checked (a file and line at a commit, or a record); otherwise it is a 미확인 전제. Before the work that depends on it, check it in the current files or records. When there are two or more done conditions, check first that they can hold together. If one is wrong or two conflict, say so in objection as voiceRule describes and go on as it says. In the reply, name any premise that stayed unconfirmed.";
export const handoffFile=(assignment:string)=>"handoff/"+assignment.replace(/[^\p{L}\p{N}._-]/gu,"_")+".md";

const clip=(value:string,max:number)=>value.length>max ? value.slice(0,max).toWellFormed()+" …(truncated)" : value;

// What a new chat needs to continue the earlier assignment without its conversation.
export function previousWork(row:Row) {
  const {instructions}=JSON.parse(row.body) as {instructions?:string};
  let reply:unknown;
  try { reply=JSON.parse(row.reply ?? "null"); } catch { reply=row.reply; }
  const fields=reply && typeof reply==="object" && !Array.isArray(reply) ? reply as Record<string,unknown> : undefined;
  const {files,handoff,...rest}=fields ?? {};
  const card=typeof handoff==="string" && handoff.trim() ? handoff : fields ? JSON.stringify(rest) : reply;
  return {assignmentId:row.assignment,instructions:clip(instructions ?? "",1500),handoffFile:handoffFile(row.assignment),
    disposition:fields?.disposition ?? "no_reply",handoff:typeof card==="string" ? clip(card,6000) : null};
}

// 같은 프로젝트에서 최근에 회신한 배정과 그 대화. 같은 목표의 일을 먼저 싣고, 독립 검수 대화와, 이어받기로 이미 아는 같은 목표의 자기 일은 뺀다.
export function earlierWork(db:DatabaseSync,scope:string,goal:string,projects:string[],role:string) {
  const rows=db.prepare(`SELECT max(rowid),assignment,role,bot,chat,json_extract(body,'$.instructions') AS instructions FROM runtime_assignment
    WHERE scope=? AND (goal=? OR json_extract(body,'$.projectRef') IN (SELECT value FROM json_each(?))) AND role<>'ot' AND NOT (goal=? AND role=?) AND chat IS NOT NULL AND reply IS NOT NULL
    GROUP BY chat ORDER BY goal=? DESC,max(rowid) DESC LIMIT 5`).all(scope,goal,JSON.stringify(projects),goal,role,goal) as Record<string,string>[];
  return rows.map(({assignment,role,bot,chat,instructions})=>({assignmentId:assignment,role,about:clip((instructions ?? "").replace(/\s+/gu," ").trim(),120),
    to:"orca_session_id:"+chat,bot,handoffFile:handoffFile(assignment)}));
}

export const neverSent=(row:Row)=>!row.sending && row.message===null && row.chat===null && row.reply===null;

export function openAssignmentFollowups(db:DatabaseSync,scope:string) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_followup(
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,successor TEXT NOT NULL,reason TEXT NOT NULL,linked_at INTEGER NOT NULL,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);
  const linked=db.prepare("SELECT successor FROM runtime_assignment_followup WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const insert=db.prepare("INSERT INTO runtime_assignment_followup VALUES(?,?,?,?,?,?,?)");
  const order=db.prepare("SELECT rowid FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const successorOf=(row:Row)=>linked.get(scope,row.goal,row.revision,row.assignment)?.successor as string|undefined;

  // The later assignment must have finished work that covers the earlier criteria.
  // An assignment for an earlier candidate is settled by the same role's finished work on the current candidate.
  function link(prior:Row|undefined,next:Row|undefined,reason:unknown,finished:(row:Row)=>boolean,earlierCandidate=false) {
    if (!prior || !next || prior.assignment===next.assignment || ((prior.role==="ot" || next.role==="ot") && !earlierCandidate))
      throw Error("Specify two specialist assignments of this goal. An independent OT result needs its own retest.");
    if (prior.role!==next.role) throw Error("The successor must have the same role. Use reassign_role to move the work to another role.");
    if (typeof reason!=="string" || !reason.isWellFormed() || !reason.trim() || reason.length>500)
      throw Error("State in reason how the later result covers the earlier assignment");
    const existing=successorOf(prior);
    if (existing===next.assignment) return {state:"linked",assignmentId:prior.assignment,successorId:existing};
    if (existing) throw Error("Assignment already linked to "+existing);
    const position=(row:Row)=>Number(order.get(scope,row.goal,row.revision,row.assignment)?.rowid);
    if (position(next)<=position(prior)) throw Error("The successor must be a later assignment");
    if (!earlierCandidate && prior.sending && prior.reply===null) throw Error("Collect the earlier assignment first. Its specialist may still be working.");
    if (!earlierCandidate && prior.reply!==null && finished(prior)) throw Error("The earlier assignment already finished");
    if (next.reply===null || !finished(next)) throw Error("Collect a finished result from the successor first");
    const criteria=(row:Row)=>(JSON.parse(row.body) as {criteria?:string[]}).criteria;
    // Rows from releases before criteria name none, so the same role and the reason decide.
    // Library work never names criteria, so only an earlier candidate's library work can be settled this way.
    const before=criteria(prior);
    if (!Array.isArray(before) && prior.role==="wiki" && !earlierCandidate)
      throw Error("The earlier assignment names no criteria. Use reassign_role with supersedes.");
    const missing=(before ?? []).filter(id=>!criteria(next)?.includes(id));
    if (missing.length) throw Error("The successor does not serve these criteria: "+missing.join(", "));
    insert.run(scope,prior.goal,prior.revision,prior.assignment,next.assignment,reason.trim(),Date.now());
    return {state:"linked",assignmentId:prior.assignment,successorId:next.assignment};
  }
  return {successorOf,link};
}
