// 무거운 명령 판별, PC 전체 차례, 훅 설치와 우선순위 낮추기를 검증한다.
import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempDisposableSync, readFileSync} from "node:fs";
import os, {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {commandOf, heavyProcesses, isDeployCommand, isHeavyCommand, listProcesses, parseUnixProcesses, waitForTurn} from "../../packages/runtime/heavy-command-gate.mjs";

const source=fileURLToPath(new URL("../../packages/runtime/heavy-command-gate.mjs",import.meta.url));
const GB=1024**3;

test("full suites, builds and marked commands wait, while targeted tests and lookups do not",()=>{
  for(const command of ["npx vitest run --maxWorkers=2","cd app && npm test > out.log 2>&1 &","timeout 600 npx vitest run","npm run build","npm run test:unit",
    "./gradlew --offline --no-daemon testDebugUnitTest","Q:\\mobile\\android\\gradlew.bat assembleRelease","& \"C:\\x y\\gradlew.bat\" build".replace("x y","xy"),
    "npx vite build --outDir ../dist","node --test \"tests/**/*.test.mjs\"","bash -c 'npm test'","CI=1 pnpm run build","python -m pytest -q","npx playwright test",
    "# agent-one:heavy\npython scripts/recompute.py","cd x; timeout 1500 \"/c/a b/.venv/Scripts/python.exe\" -u scripts/verify.py > a.log","timeout -k 5 20m python a.py",
    "cd app && npx tsc --noEmit","timeout 100 npx tsc --noEmit > a.log 2>&1","npm run typecheck"])assert.equal(isHeavyCommand(command),true,command);
  for(const command of ["npx vitest run src/a.test.ts","npm test -- src/a.spec.tsx","node --test tests/a.test.mjs","pytest tests/test_a.py","grep -rn vitest package.json",
    "git commit -m 'run npm test in CI'","./gradlew --stop","npx vitest --version","npx tsc --version","cat node_modules/typescript/bin/tsc","python scripts/recompute.py","timeout 225 python scripts/check.py","ls build","cat node_modules/vite/build.js","f=\"$R/mobile/android/gradlew.bat\"; wc -l < \"$f\"","$p='C:\\a\\gradlew.bat'",undefined])
    assert.equal(isHeavyCommand(command),false,String(command));
  const started=performance.now();
  isHeavyCommand("echo "+"a/b ".repeat(20_000)+"x".repeat(100_000));
  assert.ok(performance.now()-started<2_000);
});

test("running work is counted from processes without idle daemons or helper children",()=>{
  const item=(pid,parent,name,command,memory=0)=>({pid,parent,name,command,memory});
  const found=heavyProcesses([
    item(1,0,"node.exe","node C:\\app\\node_modules\\.bin\\..\\vitest\\vitest.mjs run --maxWorkers=2"),
    item(2,1,"node.exe","node C:\\app\\node_modules\\vitest\\dist\\workers\\forks.js",2*GB),
    item(3,0,"java.exe","java org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14.3",2*GB),
    item(4,0,"java.exe","java org.jetbrains.kotlin.daemon.KotlinCompileDaemon",2*GB),
    item(5,0,"java.exe","java -jar Q:/gradle/wrapper/gradle-wrapper.jar testDebugUnitTest"),
    item(6,0,"python.exe","python recompute.py",1.6*GB),
    item(7,0,"python.exe","python download.py",0.3*GB),
    item(8,0,"claude.exe","claude",2*GB),
    item(9,0,"node.exe","node vitest/vitest.mjs run src/a.test.ts"),
    item(10,0,"node.exe","\"node\" \"C:\\app\\node_modules\\.bin\\\\..\\typescript\\bin\\tsc\" --noEmit"),
  ]);
  assert.deepEqual(found.map(({pid})=>pid),[1,5,6,10]);
  assert.deepEqual(parseUnixProcesses("  12   3 2048 /usr/bin/node a.js --test\n\n"),
    [{pid:12,parent:3,memory:2048*1024,command:"/usr/bin/node a.js --test",name:"node"}]);
});

test("a test run that names many files waits like a full run",()=>{
  const files=n=>Array.from({length:n},(_,i)=>`src/f${i}.test.ts`).join(" ");
  assert.equal(isHeavyCommand("npx vitest run "+files(3)),false);
  assert.equal(isHeavyCommand("npx vitest run "+files(4)),true);
  assert.equal(heavyProcesses([{pid:1,parent:0,name:"node.exe",command:"node vitest/vitest.mjs run "+files(4),memory:0}]).length,1);
});

function fixture(t) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const state={clock:1_000_000,running:0,used:0.9,memory:8*GB,idle:0,total:0};
  const vitest=pid=>({pid,parent:0,name:"node",command:"node a/vitest.mjs run",memory:0});
  const ask=(key,owner=key,deploy=false)=>waitForTurn({db,key,owner,deploy,now:()=>state.clock,list:()=>Array.from({length:state.running},(_,i)=>vitest(i+1)),
    memory:()=>state.memory,cpu:()=>({idle:state.idle,total:state.total}),
    sleep:async ms=>{state.clock+=ms;state.total+=ms;state.idle+=ms*(1-state.used);await state.during?.();}});
  return {state,ask};
}

test("one heavy command runs at a time, a second only with room, and waiting keeps its order",async t=>{
  const {state,ask}=fixture(t);
  assert.equal(await ask("a"),undefined);
  state.running=1;
  state.clock+=60_000;
  const start=state.clock;
  assert.deepEqual(await ask("b"),{running:1,ahead:0});
  assert.ok(state.clock-start<=230_000);
  // 먼저 기다린 b가 다시 실행하기 전에는 c가 앞지르지 못한다.
  state.running=0;
  state.clock+=20_000;
  let order=[];
  state.during=async()=>{ if(order.length===0){order.push("b-started");state.during=undefined;assert.equal(await ask("b"),undefined);} };
  assert.deepEqual(await ask("c").then(result=>result ?? "started"),"started");
  // CPU와 메모리에 여유가 있으면 두 번째도 시작하지만 세 번째는 기다린다.
  state.clock+=60_000;
  state.running=1; state.used=0.3;
  assert.equal(await ask("d"),undefined);
  state.memory=2*GB; state.clock+=60_000;
  assert.equal((await ask("e")).running,1);
  state.memory=8*GB; state.running=2; state.clock+=200_000;
  assert.equal((await ask("f")).running,2);
});

test("a command that keeps being retried starts after an hour even on a busy PC",async t=>{
  const {state,ask}=fixture(t);
  state.running=1;
  const start=state.clock;
  let tries=0;
  while(await ask("a")){tries+=1;state.clock+=20_000;assert.ok(tries<40);}
  assert.ok(state.clock-start>=60*60_000 && state.clock-start<65*60_000);
});

test("a deployment build goes before earlier waiters but still waits for the running command",async t=>{
  assert.equal(isHeavyCommand("node build-release.mjs # agent-one:deploy"),true);
  assert.equal(isDeployCommand("node build-release.mjs # agent-one:deploy"),true);
  assert.equal(isDeployCommand("npx vitest run # agent-one:heavy"),false);
  const {state,ask}=fixture(t);
  state.running=1;
  assert.deepEqual(await ask("suite"),{running:1,ahead:0});
  // 앞선 시각으로 줄을 서도 오래 기다린 것으로 치지 않는다.
  assert.deepEqual(await ask("deploy","deploy",true),{running:1,ahead:0});
  state.clock-=150_000;
  assert.equal((await ask("suite")).ahead,1);
  state.running=0;
  assert.equal(await ask("deploy","deploy",true),undefined);
});

test("commands sent together take turns, but a chat's next command does not wait for its finished one",async t=>{
  const {state,ask}=fixture(t);
  assert.equal(await ask("build","chat"),undefined);
  const before=state.clock;
  assert.equal(await ask("lint","chat"),undefined);
  assert.ok(state.clock-before>=40_000);
  state.clock+=10_000;
  const next=state.clock;
  assert.equal(await ask("test","chat"),undefined);
  assert.ok(state.clock-next<10_000);
});

test("the gate installs beside the item policy for every provider and lowers the chat's priority",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"agent-one-gate-"));
  const policy=fileURLToPath(new URL("../../packages/runtime/orca-wait-command-hook.mjs",import.meta.url));
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,args,{encoding:"utf8"}));
  run(policy,"--install","--provider=all",dir.path);
  assert.equal(run(source,"--install",dir.path).state,"installed");
  const settings=join(dir.path,".claude","settings.json"), first=readFileSync(settings,"utf8");
  assert.equal(run(source,"--install",dir.path).state,"installed");
  assert.equal(run(policy,"--install","--provider=all",dir.path).state,"installed");
  assert.equal(readFileSync(settings,"utf8"),first);
  const entries=JSON.parse(first).hooks.PreToolUse;
  assert.equal(entries.length,2);
  assert.deepEqual([entries[1].matcher,entries[1].hooks[0].timeout],["Bash|PowerShell",300]);
  assert.ok(JSON.parse(readFileSync(join(dir.path,".agents","hooks.json"),"utf8"))["agent-one-heavy-gate"].PreToolUse);
  assert.equal(JSON.parse(readFileSync(join(dir.path,".codex","hooks.json"),"utf8")).hooks.PreToolUse.length,2);
  // 봇 대화 자리에 선 프로세스가 훅을 부른 뒤 자식에게 물려주는 우선순위를 읽는다.
  const [node,copied]=[entries[1].hooks[0].command,entries[1].hooks[0].args[0]];
  const chat=`import {spawnSync} from "node:child_process";
    const hook=spawnSync(${JSON.stringify(node)},[${JSON.stringify(copied)}],{input:JSON.stringify({tool_name:"Bash",tool_input:{command:process.argv[1]}}),encoding:"utf8"});
    const child=spawnSync(process.execPath,["-p","os.getPriority()"],{encoding:"utf8"});
    console.log(JSON.stringify({status:hook.status,out:hook.stdout,err:hook.stderr,priority:Number(child.stdout)}));`;
  const env={...process.env,TMPDIR:dir.path,TEMP:dir.path,TMP:dir.path};
  const call=command=>JSON.parse(spawnSync(process.execPath,["--input-type=module","-e",chat,command],{encoding:"utf8",env}).stdout);
  assert.deepEqual(call("ls"),{status:0,out:"",err:"",priority:os.constants.priority.PRIORITY_BELOW_NORMAL});
});

test("the real process list of this OS is readable and includes this test",()=>{
  const own=listProcesses().find(({pid})=>pid===process.pid);
  assert.equal(own.parent,process.ppid);
  assert.match(own.name,/^node/u);
  assert.match(own.command,/heavy-command-gate\.test\.mjs/u);
  assert.ok(own.memory>10*1024**2);
});

test("after a long wait, idle processes counted only by size stop blocking a roomy PC",async()=>{
  const idle=pid=>({pid,parent:0,name:"node.exe",command:"node server.mjs",memory:2*GB});
  const suite=pid=>({pid,parent:0,name:"node.exe",command:"node --test",memory:GB});
  const limits={roomyCpu:0.6,roomyMemory:4*GB,waitMs:500,pollMs:10,holdMs:0,togetherMs:0,seenMs:90_000,patienceMs:100};
  const run=async(processes,{memory=8*GB,waitMs=500}={})=>{
    using db=new DatabaseSync(":memory:");
    let clock=1000, total=0;
    return await waitForTurn({db,key:"a",limits:{...limits,waitMs},now:()=>clock,sleep:async ms=>{clock+=ms;},list:()=>processes,
      cpu:()=>({idle:total+=100,total}),memory:()=>memory});
  };
  assert.equal(await run([idle(1),idle(2)]),undefined);
  assert.ok(await run([idle(1),idle(2)],{waitMs:50}),"only after the patience time");
  assert.ok(await run([idle(1),idle(2)],{memory:GB}),"not on a busy PC");
  assert.ok(await run([suite(1),suite(2)]),"running suites still block");
});

test("a Codex patch is not judged as a shell command",()=>{
  const patch="*** Begin Patch\n*** Update File: README.md\n@@\n npm run build\n*** End Patch";
  for(const tool_name of ["apply_patch","functions.apply_patch"]) assert.equal(commandOf({tool_name,tool_input:{command:patch}}),undefined);
  for(const tool_name of ["Bash","shell","exec_command",undefined])
    assert.equal(commandOf({tool_name,tool_input:{command:"npm run build"}}),"npm run build");
  assert.equal(commandOf({tool_name:"exec_command",tool_input:{cmd:"npm test"}}),"npm test");
  assert.equal(commandOf({toolCall:{name:"run_command",args:{CommandLine:"npm test"}}}),"npm test");
});
