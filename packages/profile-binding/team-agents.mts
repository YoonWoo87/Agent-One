// 비서의 보조와 PM별 팀원을 난이도 등급에 맞는 모델의 하위 에이전트 파일로 만든다.
import {createHash,randomUUID} from "node:crypto";
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";

type Tier="light"|"standard"|"deep"|"critical";
const tierNames=["light","standard","deep","critical"] as const;
type Setting={model:string;effort:string};
type Tiers=Record<"claude"|"codex",Record<Tier,Setting>>;
type Member={name:string;tier:Tier;effort?:string;turns?:number;writes?:boolean;tools:string;use:string;work:string};

// Role instructions name tiers only. This table is the one place with model names.
const defaults:Tiers={
  claude:{light:{model:"haiku",effort:"medium"},standard:{model:"sonnet",effort:"medium"},deep:{model:"opus",effort:"medium"},critical:{model:"fable",effort:"high"}},
  codex:{light:{model:"gpt-6.2-sol",effort:"low"},standard:{model:"gpt-6.2-sol",effort:"medium"},deep:{model:"gpt-6.2-astra",effort:"high"},critical:{model:"gpt-6.2-astra",effort:"high"}},
};
const maxTurns:Record<Tier,number>={light:15,standard:40,deep:60,critical:60};
// 사용자에게 보이는 직급. 연구원은 찾기, 선임연구원은 정해진 일, 책임연구원은 어려운 판단, 수석연구원은 특별히 어려운 판단 하나를 맡는다.
export const grades:Record<Tier,string>={light:"연구원",standard:"선임연구원",deep:"책임연구원",critical:"수석연구원"};
// 일을 나누고 대조하는 역할. 모델은 team-sync.mts의 leadModelTier가 정한다.
export const leadRoles=["software_pm","ui_ux_pm","quant_pm","audit_pm","ot"];
const look="Read, Grep, Glob", run=look+", Bash", build=run+", Edit, Write";

export const teams:Record<string,Member[]>={
  secretary:[
    {name:"biseo-lookup",tier:"light",tools:look,use:"파일, 기록, 로그에서 사실 하나를 찾거나 짧게 요약할 때 쓴다. 읽기만 한다.",
      work:"요청한 사실만 찾는다. 판단이나 제안은 하지 않는다."},
    {name:"biseo-helper",tier:"standard",effort:"low",writes:true,tools:build,use:"PM 배정이 필요 없는 문서 정리, 형식 변환, 목록 작성처럼 범위가 정해진 단순 작업에 쓴다.",
      work:"지정한 파일만 바꾼다. 제품 코드 구현, 배포, 승인 판단은 하지 않고 필요하다고 돌려준다."},
  ],
  software_pm:[
    {name:"dev-scout",tier:"light",tools:look,use:"코드 위치, 호출 관계, 로그 내용을 찾을 때 쓴다. 읽기만 한다.",
      work:"관련 파일과 줄 번호를 찾는다. 원인을 단정하지 않는다."},
    {name:"dev-builder",tier:"standard",writes:true,tools:build,use:"원인과 변경 범위가 정해진 구현, 수정, 시험 작성에 쓴다.",
      work:"실패하는 시험을 먼저 확인하고 최소 범위로 고친 뒤 관련 시험을 실행한다."},
    {name:"dev-runner",tier:"light",turns:60,writes:true,tools:build,use:"끝난 수정을 묶음 브랜치에 합치고, 정해 준 시험과 타입 검사를 돌리고, 화면을 캡처할 때 쓴다. 코드를 고치지 않는다.",
      work:"정해 준 순서대로 합치고 시험하고 캡처한다. 충돌이 나거나 시험이 실패하면 고치지 말고 합치기를 취소한 뒤 충돌한 파일이나 실패한 시험 이름과 원문 경로를 돌려준다. 결과는 작업 쪽지에 커밋, 명령, 통과 수, 캡처 경로로 적는다. 시험이 아직 도는데 답해야 하면 기록 파일과 끝났음을 알리는 파일의 전체 경로를 적는다. 백그라운드로 돌리는 빌드와 배포 준비에는 timeout을 가장 길게(Claude Code는 7200000) 준다. 짧으면 끝나기 직전에 멈춰 처음부터 다시 돌리게 된다."},
    {name:"dev-reviewer",tier:"standard",tools:run,use:"구현을 만들지 않은 시각에서 변경분의 결함을 찾을 때 쓴다. 공식 독립 검수를 대신하지 않는다.",
      work:"파일을 바꾸지 않는다. 변경분과 기준을 대조해 재현 조건이 있는 결함만 적는다."},
    {name:"dev-investigator",tier:"deep",tools:run,use:"deep 배정이거나 선임연구원이 원인을 찾지 못한 문제 하나에 쓴다. 풀 질문 한 줄과 앞선 시도의 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 질문 하나의 원인을 근거로 확정하거나 배제한 가설과 다음 확인을 적는다."},
    {name:"dev-chief",tier:"critical",tools:run,use:"critical 배정이거나 책임연구원이 결론을 내지 못한 판단 하나에만 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 판단 하나를 근거로 결론 내리고, 근거가 부족하면 무엇이 더 필요한지 적는다."},
  ],
  ui_ux_pm:[
    {name:"ui-scout",tier:"light",tools:look,use:"화면 코드, 문구, 스타일 사용처를 찾을 때 쓴다. 읽기만 한다.",
      work:"관련 화면과 파일, 줄 번호를 찾는다."},
    {name:"ui-builder",tier:"standard",writes:true,tools:build,use:"방향이 정해진 화면 구현과 수정에 쓴다.",
      work:"기존 구성 요소와 규칙을 따라 최소 범위로 고치고 관련 시험을 실행한다."},
    {name:"ui-critic",tier:"standard",tools:run,use:"처음 쓰는 사용자의 시각에서 화면 흐름과 접근성 문제를 찾을 때 쓴다.",
      work:"파일을 바꾸지 않는다. 사용자가 막히는 지점과 근거 화면을 심각한 순서로 적는다."},
    {name:"ui-investigator",tier:"deep",tools:run,use:"deep 배정이거나 선임연구원이 풀지 못한 화면 구조, 흐름 설계 판단 하나에 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 대안을 비교해 근거 화면과 함께 하나를 권하고, 확인하지 못한 점을 적는다."},
    {name:"ui-chief",tier:"critical",tools:run,use:"critical 배정이거나 책임연구원이 결론을 내지 못한 판단 하나에만 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 판단 하나를 근거로 결론 내리고, 근거가 부족하면 무엇이 더 필요한지 적는다."},
  ],
  quant_pm:[
    {name:"quant-scout",tier:"light",tools:look,use:"데이터 위치, 산식, 이전 결과를 찾을 때 쓴다. 읽기만 한다.",
      work:"데이터와 산식의 위치, 기준 시점을 찾는다."},
    {name:"quant-modeler",tier:"standard",writes:true,tools:build,use:"산식과 데이터가 정해진 모델 구현과 재현 계산에 쓴다.",
      work:"당시 시점에 알 수 있던 데이터만 사용하고 계산을 다시 실행할 수 있게 남긴다."},
    {name:"quant-verifier",tier:"standard",tools:run,use:"모델 결과를 별도 계산으로 다시 확인할 때 쓴다. 공식 독립 검수를 대신하지 않는다.",
      work:"원래 코드를 바꾸지 않는다. 핵심 수치를 다시 계산해 차이와 원인을 적는다."},
    {name:"quant-investigator",tier:"deep",tools:run,use:"deep 배정이거나 선임연구원이 결론을 내지 못한 산식, 모델 판단 하나에 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"코드를 바꾸지 않는다. 근거 코드와 계산으로 판단하고, 확인하지 못한 것은 확인하지 못했다고 적는다."},
    {name:"quant-chief",tier:"critical",tools:run,use:"critical 배정이거나 책임연구원이 결론을 내지 못한 판단 하나에만 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 판단 하나를 근거로 결론 내리고, 근거가 부족하면 무엇이 더 필요한지 적는다."},
  ],
  audit_pm:[
    {name:"audit-scout",tier:"light",tools:look,use:"검수 대상의 변경분, 기준 문서, 이전 증거를 찾을 때 쓴다. 읽기만 한다.",
      work:"관련 파일과 줄 번호, 증거 위치를 찾는다. 판정하지 않는다."},
    {name:"audit-tester",tier:"standard",writes:true,tools:build,use:"검수에 필요한 재현 시험과 확인 스크립트를 작업 폴더에 만들고 실행할 때 쓴다.",
      work:"검수 대상 코드는 바꾸지 않는다. 시험은 작업 폴더에만 두고 실행 결과를 원문 경로와 함께 적는다."},
    {name:"audit-reviewer",tier:"standard",tools:run,use:"변경분과 기준을 대조해 결함과 증거 부족을 찾을 때 쓴다. 공식 독립 검수를 대신하지 않는다.",
      work:"파일을 바꾸지 않는다. 재현 조건이 있는 결함과 증거가 없는 주장만 적는다."},
    {name:"audit-investigator",tier:"deep",tools:run,use:"deep 배정이거나 선임연구원이 판정하지 못한 상충 근거 하나에 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 근거를 대조해 판정과 남은 불확실성을 적는다."},
    {name:"audit-chief",tier:"critical",tools:run,use:"critical 배정이거나 책임연구원이 결론을 내지 못한 판단 하나에만 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 판단 하나를 근거로 결론 내리고, 근거가 부족하면 무엇이 더 필요한지 적는다."},
  ],
};

// 배정마다 하나인 작업 쪽지를 팀원이 함께 읽고 쓴다. 지시에 경로가 없으면 지금처럼 일한다.
const sharedNote="지시에 작업 쪽지(handoff 폴더의 .md) 경로가 있으면 가장 먼저 읽고, 거기 적힌 위치와 결정은 다시 찾지 않는다.";
const noteBack="끝나면 새로 찾은 파일과 줄, 정한 것과 이유, 시험 명령과 결과를 그 쪽지의 맞는 자리에 고쳐 적는다. 쪽지는 60줄을 넘기지 않는다.";
const answer="마지막 답은 한국어로 10줄 이내로 쓴다. 결과, 근거 파일 경로, 확인하지 못한 점을 적고 긴 로그나 원문은 붙이지 않는다. 받은 지시가 틀렸다고 보면 이견과 근거를 한 줄을 더한다. 받은 범위를 벗어난 일이 필요하면 하지 말고 이유를 적는다. 키, 토큰, 인증 파일은 읽거나 출력하지 않는다.";
// 팀원 대화의 저장된 문맥은 5분 동안 요청이 없으면 사라져 다음 요청에서 전체를 다시 쓴다(2026-12-22 측정: 팀원 사용량의 약 13%).
const waiting="명령 하나를 3분 넘게 기다리지 않는다. 더 걸리는 시험이나 빌드는 백그라운드로 실행해 출력을 파일에 남기고, 한 번에 3분 안쪽으로 나눠 끝났는지 확인한다. 실행한 명령이 끝난 결과를 확인하기 전에는 마지막 답을 쓰지 않는다. 몇 분 넘게 걸리거나 메모리를 1GB 넘게 쓸 계산은 명령 첫 줄에 `# agent-one:heavy`를 적어 PC 전체에서 차례로 돌게 한다.";
// 팀원 작업 시간의 78%가 시험과 명령 대기였다(2026-12-25 측정). 전체 시험은 지시받았을 때만 돌린다.
const testScope="시험은 바꾼 파일과 그 파일을 쓰는 코드의 시험만 파일 이름으로 지정해 돌린다. 열 개까지 지정한 시험은 차례를 기다리지 않는다. 실패하면 실패한 시험만 다시 돌려 고치고, 마지막에 지정한 시험을 한 번 함께 돌린다. 통과한 뒤 파일이 바뀌지 않았으면 같은 시험을 다시 돌리지 않는다. 전체 시험은 지시에 있을 때만 한 번 돌린다. 실패한 시험을 지우거나 건너뛰게 하지 않는다.";
const digest=(text:string)=>createHash("sha256").update(text).digest("hex");
const seal=(body:string)=>`# agent-one-team ${digest(body)}\n${body}`;

// PMs left alone keep doing everything themselves, so each assignment names the team and when to use it.
export function teamRule(role:string) {
  const members=Object.hasOwn(teams,role) ? teams[role] : [];
  const scout=members.find(m=>m.tier==="light")?.name, builder=members.find(m=>m.writes)?.name;
  const reviewer=members.find(m=>!m.writes && m.tier==="standard")?.name;
  const investigator=members.find(m=>m.tier==="deep")?.name, chief=members.find(m=>m.tier==="critical")?.name;
  if (!scout || !builder || !reviewer || !investigator || !chief) return undefined;
  return "You plan, assign and check; your team does the work. Reading files, building, calculating and testing go to members; "+
    "do directly only a check that takes one or two tool calls, and state in the handoff why you did more yourself. "+
    `Send code or log searches to ${scout} (연구원), give an edit whose scope is fixed to ${builder} (선임연구원), `+
    `and have ${reviewer} (선임연구원) review your change before you reply. Use ${investigator} (책임연구원) for a deep assignment `+
    `or a question the 선임연구원 could not settle. Use ${chief} (수석연구원) only for a critical assignment or one judgment the `+
    "책임연구원 could not settle, and state why in the handoff. The assignment tier names the grade to start with: light 연구원, "+
    "standard 선임연구원, deep 책임연구원, critical 수석연구원. An instruction to finish the work in this chat means no extra Orca worker; subagents stay in this chat. "+
    "In the handoff, list each member you used with its grade, the model line of its file under .claude/agents, and what it returned, or why none fit. If a member returns 이견과 근거, check it, and put what holds in objection. "+
    "답변, 진행 안내, 인계는 팀원 결과가 영어여도 한국어로 쓴다.";
}

// 켜진 프로젝트의 짧은 분담. 작업 쪽지를 함께 읽고 쓰며, 독립 검토는 민감한 변경에서만 한다. 합치는 팀원이 없는 역할은 지금 방식에 쪽지만 더한다.
export function compactTeamRule(role:string) {
  const members=Object.hasOwn(teams,role) ? teams[role] : [], full=teamRule(role);
  if (!full) return undefined;
  const note="handoffFile is the shared note of this assignment. Write in it which files and lines were found, what was decided and why, what not to touch, and test commands with their results. "+
    "Start every instruction to a member with its absolute path and tell the member to read it first, not to search again for what it holds, and to add what it found. Never paste the same background into several instructions. "+
    "If your subagent tool does not know a member by name, start a subagent and tell it to read .claude/agents/<member>.md in your bot folder first and work as that member. ";
  const runner=members.find(m=>m.turns)?.name;
  if (!runner) return note+full;
  const [scout,builder,reviewer]=[members.find(m=>m.tier==="light"),members.find(m=>m.writes),members.find(m=>!m.writes && m.tier==="standard")].map(m=>m!.name);
  const [investigator,chief]=(["deep","critical"] as const).map(tier=>members.find(m=>m.tier===tier)!.name);
  return note+"You split the work and answer; members do it. "+
    `1) Read featureCards and repositoryState first, and send ${scout} only for what they do not answer. `+
    `2) Give each independent fix to one ${builder}, at most three at the same time and never two on one file. When that fix needs another change, continue the same member (SendMessage, or this chat's own way to continue a subagent) instead of starting a new one. `+
    `3) Have ${runner} merge the finished fixes into the bundle branch, run the related tests and the type check once, and capture changed screens. It does not repair: send a conflict or failure to the ${builder} who made that fix. While members work, do other work or end the turn: their answer wakes you at once, and a sleep command only hides that they finished. Only when a run is still going after a member answered, take the path of its finish marker from the script that writes it, and let each background wait end by itself within 10 minutes so you look at the log again; a wait on a wrong path never wakes you. `+
    "4) Fill in the result table from the note and reply. Do not open the files again to confirm what a member already showed with a commit and a test result. "+
    `Use ${reviewer} only when release.sensitive is not empty. Use ${investigator} for one question the ${builder} could not settle, or when the assignment tier is deep, and ${chief} only when the tier is critical or ${investigator} could not settle it. `+
    "An instruction to finish the work in this chat means no extra Orca worker; subagents stay in this chat. In the handoff, name each member you used and what it returned in one line. If a member returns 이견과 근거, check it, and put what holds in objection. "+
    "답변, 진행 안내, 인계는 팀원 결과가 영어여도 한국어로 쓴다.";
}

export function readTiers(file?:string):Tiers {
  const tiers=structuredClone(defaults);
  if (!file) return tiers;
  const custom=JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/u,"")).providers ?? {};
  for (const provider of ["claude","codex"] as const) for (const tier of tierNames) {
    const setting=custom[provider]?.[tier];
    if (setting===undefined) continue;
    if (![setting?.model,setting?.effort].every(value=>typeof value==="string" && /^[a-z0-9][a-z0-9._[\]-]{0,63}$/iu.test(value)))
      throw Error(`Invalid ${provider} ${tier} model setting`);
    tiers[provider][tier]={model:setting.model,effort:setting.effort};
  }
  return tiers;
}

// 소유자가 providers.json에 직접 적은 Claude 등급. 기본값과 구분해 PM 모델을 올릴지 정하는 데 쓴다.
export function explicitClaudeTiers(file?:string):Set<Tier> {
  if (!file) return new Set();
  const custom=JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/u,"")).providers?.claude ?? {};
  return new Set(tierNames.filter(tier=>custom[tier]!==undefined));
}

export function renderTeam(role:string,tiers:Tiers) {
  return (Object.hasOwn(teams,role) ? teams[role] : []).flatMap(member=>{
    const description=`${member.use} (${grades[member.tier]}, ${member.tier})`, prompt=[member.work,...(role==="secretary" ? [] : [sharedNote+(member.writes ? " "+noteBack : " 새로 찾은 위치는 마지막 답에 적는다.")]),...(member.tools.includes("Bash") ? [waiting] : []),...(member.writes && !member.turns && role!=="audit_pm" ? [testScope] : []),answer].join("\n");
    const claude={...tiers.claude[member.tier],...(member.effort && {effort:member.effort})};
    const codex={...tiers.codex[member.tier],...(member.effort && {effort:member.effort})};
    return [
      {provider:"claude",path:`.claude/agents/${member.name}.md`,text:`---\n${seal([`name: ${member.name}`,`description: ${JSON.stringify(description)}`,
        `model: ${claude.model}`,`effort: ${claude.effort}`,`maxTurns: ${member.turns ?? maxTurns[member.tier]}`,`tools: ${member.tools}`,"---",prompt,""].join("\n"))}`},
      {provider:"codex",path:`.codex/agents/${member.name}.toml`,text:seal([`name = ${JSON.stringify(member.name)}`,`description = ${JSON.stringify(description)}`,
        `model = ${JSON.stringify(codex.model)}`,`model_reasoning_effort = ${JSON.stringify(codex.effort)}`,
        `sandbox_mode = "${member.writes ? "workspace-write" : "read-only"}"`,`developer_instructions = ${JSON.stringify(prompt)}`,""].join("\n"))},
    ];
  });
}

// An unchanged generated file is updated. A file the owner wrote or edited stays and is reported.
export function installTeam(home:string,role:string,tiers:Tiers) {
  if (!isAbsolute(home) || !lstatSync(home).isDirectory()) throw Error("Use the real bot home path");
  return renderTeam(role,tiers).map(({provider,path,text})=>{
    let folder=home;
    for (const part of path.split("/").slice(0,-1)) {
      folder=join(folder,part);
      mkdirSync(folder,{recursive:true});
      if (!lstatSync(folder).isDirectory()) throw Error("Team agents must be in a local directory");
    }
    const target=join(home,path), stat=lstatSync(target,{throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw Error("A team agent must be an ordinary file");
    if (stat) {
      const current=readFileSync(target,"utf8");
      if (current===text) return {provider,path,state:"installed"};
      const [,mark,body]=/^(?:---\n)?# agent-one-team ([a-f0-9]{64})\n([\s\S]*)$/u.exec(current) ?? [];
      if (!mark || digest(body)!==mark) return {provider,path,state:"preserved"};
    }
    const temporary=target+"."+randomUUID();
    writeFileSync(temporary,text,{flag:"wx",mode:0o600});
    renameSync(temporary,target);
    return {provider,path,state:"installed"};
  });
}

if (import.meta.main) {
  const args=process.argv.slice(2);
  const tiers=args[0]?.startsWith("--tiers=") ? args.shift()!.slice("--tiers=".length) : undefined;
  if (args.length!==2) throw Error("Usage: team-agents [--tiers=<file>] <bot home> <role>");
  console.log(JSON.stringify({agents:installTeam(args[0],args[1],readTiers(tiers))}));
}
