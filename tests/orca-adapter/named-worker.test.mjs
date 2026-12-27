// 실제 Orca 시작 영수증의 이름 지정과 모호한 대화의 보호를 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {mkdirSync,mkdtempSync,readdirSync,rmSync,symlinkSync,utimesSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {previewRepo,previewWorkspaces,startNamedWorker} from "../../packages/orca-adapter/named-worker.mjs";

const chat="f6db8fb3-33aa-4a62-8e89-338f54a58ea1";
const dispatch="ctx_fixture";
const task="task_fixture";
const initial={status:0,stdout:JSON.stringify({ok:true,result:{dispatchId:dispatch,taskId:task}})};
const response=result=>({status:0,stdout:JSON.stringify({ok:true,result})});
const input={project:"여행",work:"인터뷰 진행률",role:"독립 OT",args:["--task",task,"--run","run_known","--agent","codex"]};
const preamble="You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n"+
  "Your task ID is: "+task+"\nYour Orca session ID is: orca_session_id:"+chat+"\n--dispatch-id "+dispatch;
test("names exactly the accepted worker and keeps the original receipt",()=>{
  const calls=[];
  const result=startNamedWorker({...input,run:args=>{
    calls.push(args);
    if(args[1]==="worker-start")return initial;
    if(args[1]==="worker-read")return response({dispatchId:dispatch,source:"transcript",transcript:{messages:[
      {role:"user",blocks:[{text:preamble}]},
    ]}});
    return response({session:chat});
  }});
  assert.equal(result.launched,initial);
  assert.equal(result.naming,"renamed");
  assert.equal(result.session,chat);
  assert.equal(calls.filter(args=>args[1]==="worker-start").length,1);
  assert.deepEqual(calls.at(-1),["chat","rename","--session",chat,"--name","여행 · 인터뷰 진행률 · 독립 OT","--json"]);
});
test("uses the project-work-role task title on new tasks and does not rename unverifiable outputs",()=>{
  const calls=[];
  const result=startNamedWorker({...input,args:["--spec-file","-","--agent","codex"],run:args=>{
    calls.push(args);
    if(args[1]==="worker-start")return initial;
    return response({dispatchId:dispatch,source:"transcript",transcript:{messages:[
      {role:"assistant",blocks:[{text:preamble}]},
      {role:"user",blocks:[{text:preamble.replace(task,"task_other")}]},
    ]}});
  }});
  assert.equal(result.naming,"unproven");
  assert.equal(calls.filter(args=>args[1]==="worker-start").length,1);
  assert.equal(calls.some(args=>args[0]==="chat"),false);
  assert.equal(calls[0].at(-1),"여행 · 인터뷰 진행률 · 독립 OT");
});
test("an unknown start exit is preserved without replay or rename",()=>{
  const started={status:1,stdout:JSON.stringify({ok:false,error:{code:"outcome_unknown"}})};
  let calls=0;
  const result=startNamedWorker({...input,run:()=>{calls++;return started;}});
  assert.equal(result.launched,started);
  assert.equal(calls,1);
});

const title="여행 · 인터뷰 진행률 · 독립 OT";
const fresh=["--task",task,"--agent","codex","--worktree","new-child","--name","another-name","--repo","name:travel"];
const listed=(worktrees,extra={})=>response({worktrees,truncated:false,...extra});
const existing={isMainWorktree:false,displayName:title,path:"C:/ws/travel",branch:"refs/heads/travel"};
function launch(t,args,list){
  const lockDir=mkdtempSync(join(tmpdir(),"named-worker-test-"));
  t.after(()=>rmSync(lockDir,{recursive:true,force:true}));
  const calls=[];
  const run=argv=>{calls.push(argv);return argv[1]==="list"?list:{status:1,stdout:""};};
  const start=()=>startNamedWorker({...input,args,run,lockDir});
  return {calls,start,lockDir};
}
const starts=calls=>calls.filter(args=>args[1]==="worker-start");

test("an existing workspace of the same work refuses a second one even under another name",t=>{
  const {calls,start,lockDir}=launch(t,[...fresh,"--on","nas"],listed([{...existing,isMainWorktree:true,path:"C:/main"},existing]));
  const result=start();
  assert.equal(result.launched.status,1);
  assert.equal(result.naming,"not_started");
  const {error}=JSON.parse(result.launched.stdout);
  assert.equal(error.code,"existing_workspace");
  assert.deepEqual(error.data.workspaces,[{path:existing.path,branch:existing.branch}]);
  assert.deepEqual(calls,[["worktree","list","--repo","name:travel","--limit","500","--json","--environment","nas"]]);
  assert.deepEqual(readdirSync(lockDir),[]);
});
test("a new workspace gets the work title and --separate records why without reaching Orca",t=>{
  const plain=launch(t,[...fresh,"--display-name=mine"],listed([]));
  plain.start();
  const [sent]=starts(plain.calls);
  assert.equal(sent.includes("--display-name=mine"),false);
  assert.equal(sent[sent.indexOf("--display-name")+1],title);
  assert.equal(sent.includes("--comment"),false);
  assert.deepEqual(readdirSync(plain.lockDir),[]);
  for(const flag of [["--separate","독립 검수"],["--separate=독립 검수"]]){
    const separate=launch(t,[...fresh,...flag],listed([existing]));
    separate.start();
    const [argv]=starts(separate.calls);
    assert.equal(argv.some(value=>value.startsWith("--separate")||value==="독립 검수"),false);
    assert.equal(argv[argv.indexOf("--comment")+1],"Agent-One separate workspace: 독립 검수");
  }
  assert.throws(()=>launch(t,[...fresh,"--separate="],listed([])).start(),/--separate/u);
});
test("an unverifiable workspace list refuses the start",t=>{
  for(const list of [{status:1,stdout:""},listed([],{truncated:true}),listed([],{hostScope:{hostIds:["local"],omittedHostIds:["ssh:nas"]}})]){
    const {calls,start}=launch(t,["--task",task,"--worktree=new-top-level"],list);
    assert.equal(JSON.parse(start().launched.stdout).error.code,"workspace_unverified");
    assert.equal(starts(calls).length,0);
  }
});
test("an existing-workspace start is passed through without a lookup",t=>{
  const args=["--task",task,"--worktree","path:C:/ws/travel"];
  const {calls,start}=launch(t,[...args,"--separate","독립 검수"],listed([existing]));
  start();
  assert.deepEqual(calls,[["orchestration","worker-start",...args,"--json"]]);
});
test("a retry sends the same arguments as the first start and skips the lookup",t=>{
  for(const args of [fresh,[...fresh,"--separate","독립 검수","--comment","메모"],["--spec","x","--worktree","new-child"]]){
    const first=launch(t,args,listed([]));
    first.start();
    const again=launch(t,[...args,"--retry-request","req_1"],listed([existing]));
    again.start();
    assert.equal(again.calls.length,1);
    const sent=again.calls[0].filter((value,at,all)=>value!=="--retry-request"&&all[at-1]!=="--retry-request");
    assert.deepEqual(sent,starts(first.calls)[0]);
  }
  const kept=launch(t,[...fresh,"--comment","메모","--separate","독립 검수"],listed([]));
  kept.start();
  const [argv]=starts(kept.calls);
  assert.equal(argv[argv.indexOf("--comment")+1],"메모 · Agent-One separate workspace: 독립 검수");
});
test("a concurrent start of the same work is refused until its lock is stale",t=>{
  const {calls,start,lockDir}=launch(t,fresh,listed([]));
  let inner;
  startNamedWorker({...input,args:fresh,lockDir,run:argv=>{
    if(argv[1]==="list")return listed([]);
    inner=start();
    const [name]=readdirSync(lockDir);
    const old=new Date(Date.now()-16*60*1000);
    utimesSync(join(lockDir,name),old,old);
    return {status:1,stdout:""};
  }});
  assert.equal(JSON.parse(inner.launched.stdout).error.code,"workspace_start_in_progress");
  assert.equal(calls.length,0);
  start();
  assert.equal(starts(calls).length,1);
});
test("a stale lock is taken over",t=>{
  const {calls,start,lockDir}=launch(t,fresh,listed([]));
  startNamedWorker({...input,args:fresh,lockDir,run:argv=>{
    if(argv[1]==="list")return listed([]);
    const old=new Date(Date.now()-16*60*1000);
    utimesSync(join(lockDir,readdirSync(lockDir)[0]),old,old);
    start();
    return {status:1,stdout:""};
  }});
  assert.equal(starts(calls).length,1);
});
test("the workspace preview lists why each worktree is kept and changes nothing",t=>{
  const root=mkdtempSync(join(tmpdir(),"named-worker-preview-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const make=name=>{const path=join(root,name);mkdirSync(path);return path;};
  const row=(name,extra={})=>({workspaceKind:"git",worktreeId:"repo::"+name,repoId:"r1",repo:"travel",hostId:"local",
    displayName:name,branch:"refs/heads/"+name,isMainWorktree:false,liveTerminalCount:0,unverifiableTerminalCount:0,
    agents:[{state:"done"}],parentWorktreeId:null,path:make(name),...extra});
  const rows=[row("clean"),row("remote",{hostId:"ssh"}),row("busy",{agents:[{state:"working"}]}),row("open",{liveTerminalCount:1}),
    row("gone",{path:join(root,"missing")}),row("dirty"),row("handoff"),row("detached"),row("broken"),
    row("main",{isMainWorktree:true}),row("bot",{botHome:true}),row("folder",{workspaceKind:"folder-workspace"}),
    row("elsewhere",{repo:"other",repoId:"r2"}),row("parent",{childWorktreeIds:["repo::clean"]}),
    row("secrets"),row("installed"),row("linked")];
  mkdirSync(join(root,"handoff",".agent-one"));
  mkdirSync(join(root,"installed","node_modules"));
  mkdirSync(join(root,"linked","mobile"));
  symlinkSync(join(root,"installed","node_modules"),join(root,"linked","mobile","node_modules"),"junction");
  const ignored={secrets:"!! .env\n",installed:"!! node_modules/\n",linked:"!! mobile/node_modules/\n"};
  const calls=[],gitCalls=[];
  const run=argv=>{calls.push(argv);return listed(rows);};
  const git=argv=>{
    gitCalls.push(argv);
    const name=argv[1].slice(root.length+1),command=argv[3];
    if(name==="broken")return {status:128,stdout:""};
    if(command==="status")return {status:0,stdout:name==="dirty"?"?? note.txt\n":ignored[name]??""};
    if(command==="symbolic-ref")return {status:name==="detached"?1:0,stdout:""};
    if(command==="for-each-ref")return {status:0,stdout:""};
    return {status:0,stdout:name==="clean"?"  origin/clean\n":""};
  };
  const preview=previewWorkspaces({run,git,repo:"name:travel"});
  assert.deepEqual(Object.fromEntries(preview.workspaces.map(item=>[item.displayName,item.keep])),{
    clean:[],remote:["other_host"],busy:["agent_running"],open:["agent_running"],gone:["folder_missing"],
    dirty:["uncommitted_changes"],handoff:["handoff_files"],detached:["detached_commit"],broken:["unverified"],
    parent:["has_child_workspaces"],secrets:["ignored_files"],installed:[],linked:["ignored_files"]});
  assert.deepEqual(preview.workspaces.filter(item=>item.candidate).map(item=>item.displayName),["clean","installed"]);
  assert.ok(gitCalls.some(argv=>argv.includes("status")&&argv.includes("--ignored")));
  assert.throws(()=>previewWorkspaces({run,git,repo:"path:C:/travel"}),/--repo/u);
  assert.deepEqual(previewWorkspaces({run:()=>listed([],{hostScope:{omittedHostIds:["ssh:nas"]}}),git}).omittedHostIds,["ssh:nas"]);
  assert.equal(previewRepo(["--repo=name:travel","--json"]),"name:travel");
  assert.throws(()=>previewRepo(["--environment","nas"]),/Usage/u);
  calls.length=1;
  assert.equal(preview.workspaces[0].onRemote,true);
  assert.equal(preview.workspaces.find(item=>item.displayName==="broken").onRemote,null);
  assert.deepEqual(preview.notChecked,["open_assignments","follow_up_requests","reservations"]);
  assert.match(preview.note,/git worktree remove/u);
  assert.deepEqual(calls,[["worktree","ps","--limit","500","--json"]]);
  assert.deepEqual([...new Set(gitCalls.map(argv=>argv.slice(2,argv[3]==="branch"?5:4).join(" ")))],[
    "--no-optional-locks status","--no-optional-locks symbolic-ref","--no-optional-locks branch -r","--no-optional-locks for-each-ref"]);
  const partial=previewWorkspaces({run:()=>listed([rows[0]],{truncated:true}),git});
  assert.deepEqual(partial.workspaces[0].keep,["unverified"]);
  assert.throws(()=>previewWorkspaces({run:()=>({status:1,stdout:""}),git}),/worktree ps/u);
});
