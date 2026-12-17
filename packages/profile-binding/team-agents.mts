// 비서의 보조와 PM별 팀원을 난이도 등급에 맞는 모델의 하위 에이전트 파일로 만든다.
import {createHash,randomUUID} from "node:crypto";
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";

type Tier="light"|"standard"|"deep";
type Setting={model:string;effort:string};
type Tiers=Record<"claude"|"codex",Record<Tier,Setting>>;
type Member={name:string;tier:Tier;effort?:string;writes?:boolean;tools:string;use:string;work:string};

// Role instructions name tiers only. This table is the one place with model names.
const defaults:Tiers={
  claude:{light:{model:"haiku",effort:"medium"},standard:{model:"sonnet",effort:"medium"},deep:{model:"opus",effort:"medium"}},
  codex:{light:{model:"gpt-6.2-sol",effort:"low"},standard:{model:"gpt-6.2-sol",effort:"medium"},deep:{model:"gpt-6.2-astra",effort:"high"}},
};
const maxTurns:Record<Tier,number>={light:15,standard:40,deep:60};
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
    {name:"dev-reviewer",tier:"standard",tools:run,use:"구현을 만들지 않은 시각에서 변경분의 결함을 찾을 때 쓴다. 공식 독립 검수를 대신하지 않는다.",
      work:"파일을 바꾸지 않는다. 변경분과 기준을 대조해 재현 조건이 있는 결함만 적는다."},
    {name:"dev-investigator",tier:"deep",tools:run,use:"standard 시도로 원인을 찾지 못한 문제 하나에만 쓴다. 풀 질문 한 줄과 앞선 시도의 결과를 함께 준다.",
      work:"파일을 바꾸지 않는다. 받은 질문 하나의 원인을 근거로 확정하거나 배제한 가설과 다음 확인을 적는다."},
  ],
  ui_ux_pm:[
    {name:"ui-scout",tier:"light",tools:look,use:"화면 코드, 문구, 스타일 사용처를 찾을 때 쓴다. 읽기만 한다.",
      work:"관련 화면과 파일, 줄 번호를 찾는다."},
    {name:"ui-builder",tier:"standard",writes:true,tools:build,use:"방향이 정해진 화면 구현과 수정에 쓴다.",
      work:"기존 구성 요소와 규칙을 따라 최소 범위로 고치고 관련 시험을 실행한다."},
    {name:"ui-critic",tier:"standard",tools:run,use:"처음 쓰는 사용자의 시각에서 화면 흐름과 접근성 문제를 찾을 때 쓴다.",
      work:"파일을 바꾸지 않는다. 사용자가 막히는 지점과 근거 화면을 심각한 순서로 적는다."},
  ],
  quant_pm:[
    {name:"quant-scout",tier:"light",tools:look,use:"데이터 위치, 산식, 이전 결과를 찾을 때 쓴다. 읽기만 한다.",
      work:"데이터와 산식의 위치, 기준 시점을 찾는다."},
    {name:"quant-modeler",tier:"standard",writes:true,tools:build,use:"산식과 데이터가 정해진 모델 구현과 재현 계산에 쓴다.",
      work:"당시 시점에 알 수 있던 데이터만 사용하고 계산을 다시 실행할 수 있게 남긴다."},
    {name:"quant-verifier",tier:"standard",tools:run,use:"모델 결과를 별도 계산으로 다시 확인할 때 쓴다. 공식 독립 검수를 대신하지 않는다.",
      work:"원래 코드를 바꾸지 않는다. 핵심 수치를 다시 계산해 차이와 원인을 적는다."},
    {name:"quant-investigator",tier:"deep",tools:run,use:"deep 배정이거나 standard 시도로 결론을 내지 못한 산식·모델 판단 하나에 쓴다. 풀 질문 한 줄과 앞선 결과를 함께 준다.",
      work:"코드를 바꾸지 않는다. 근거 코드와 계산으로 판단하고, 확인하지 못한 것은 확인하지 못했다고 적는다."},
  ],
};

const answer="마지막 답은 한국어로 10줄 이내로 쓴다. 결과, 근거 파일 경로, 확인하지 못한 점을 적고 긴 로그나 원문은 붙이지 않는다. 받은 범위를 벗어난 일이 필요하면 하지 말고 이유를 적는다. 키, 토큰, 인증 파일은 읽거나 출력하지 않는다.";
const digest=(text:string)=>createHash("sha256").update(text).digest("hex");
const seal=(body:string)=>`# agent-one-team ${digest(body)}\n${body}`;

// PMs left alone keep doing everything themselves, so each assignment names the team and when to use it.
export function teamRule(role:string) {
  const members=Object.hasOwn(teams,role) ? teams[role] : [];
  const scout=members.find(m=>m.tier==="light")?.name, builder=members.find(m=>m.writes)?.name;
  const reviewer=members.find(m=>!m.writes && m.tier==="standard")?.name;
  if (!scout || !builder || !reviewer) return undefined;
  return `Work with your team subagents in this chat. Send code or log searches to ${scout} before you read many files yourself, `+
    `give an edit whose scope is fixed to ${builder}, and have ${reviewer} review your change before you reply. `+
    "Doing a multi-step task alone is the exception. An instruction to finish the work in this chat means no extra Orca worker; subagents stay in this chat. "+
    "In the handoff, name the members you used and what each returned, or why none fit. "+
    "답변, 진행 안내, 인계는 팀원 결과가 영어여도 한국어로 쓴다.";
}

export function readTiers(file?:string):Tiers {
  const tiers=structuredClone(defaults);
  if (!file) return tiers;
  const custom=JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/u,"")).providers ?? {};
  for (const provider of ["claude","codex"] as const) for (const tier of ["light","standard","deep"] as const) {
    const setting=custom[provider]?.[tier];
    if (setting===undefined) continue;
    if (![setting?.model,setting?.effort].every(value=>typeof value==="string" && /^[a-z0-9][a-z0-9._[\]-]{0,63}$/iu.test(value)))
      throw Error(`Invalid ${provider} ${tier} model setting`);
    tiers[provider][tier]={model:setting.model,effort:setting.effort};
  }
  return tiers;
}

export function renderTeam(role:string,tiers:Tiers) {
  return (Object.hasOwn(teams,role) ? teams[role] : []).flatMap(member=>{
    const description=`${member.use} (${member.tier})`, prompt=member.work+"\n"+answer;
    const claude={...tiers.claude[member.tier],...(member.effort && {effort:member.effort})};
    const codex={...tiers.codex[member.tier],...(member.effort && {effort:member.effort})};
    return [
      {provider:"claude",path:`.claude/agents/${member.name}.md`,text:`---\n${seal([`name: ${member.name}`,`description: ${JSON.stringify(description)}`,
        `model: ${claude.model}`,`effort: ${claude.effort}`,`maxTurns: ${maxTurns[member.tier]}`,`tools: ${member.tools}`,"---",prompt,""].join("\n"))}`},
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
