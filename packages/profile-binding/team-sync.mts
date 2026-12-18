// 설치판이 바뀔 때 역할 봇의 팀원 파일, SOUL의 팀 운영 구간, Claude 응답 언어 설정을 새 판본 기준으로 맞춘다.
import {createHash,randomUUID} from "node:crypto";
import {copyFileSync,existsSync,lstatSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import {explicitClaudeTiers,installTeam,leadRoles,readTiers} from "./team-agents.mts";

const sections=["총괄과 배정","팀원 활용","인계 카드"];
const hash=(text:string)=>createHash("sha256").update(text.replace(/\r\n/gu,"\n")).digest("hex");
const paras=(text:string)=>text.replace(/\r\n/gu,"\n").split(/\n\s*\n/u).map(p=>p.trim()).filter(Boolean);
const escape=(text:string)=>text.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&");

// SOUL written before these sections existed keeps its own text. The sections, and paragraphs the
// template changed since the baseline, go in one marked block at the end. An edited block is kept.
export function syncSoul(soulPath:string,role:string,template:string,baseline?:string,backup?:string) {
  if (!existsSync(soulPath) || !lstatSync(soulPath).isFile()) return {state:"no_soul"};
  const raw=readFileSync(soulPath);
  const bom=raw[0]===0xef && raw[1]===0xbb && raw[2]===0xbf;
  let text:string;
  // A SOUL saved in another encoding is the owner's file. Leave it alone.
  try { text=new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(bom ? 3 : 0)); }
  catch { return {state:"preserved_custom"}; }
  const nl=text.includes("\r\n") ? "\r\n" : "\n";
  const prefix=`<!-- Agent-One team role ${role} `, suffix=`<!-- end Agent-One team role ${role} -->`;
  const found=[...text.matchAll(new RegExp(escape(prefix)+"([a-f0-9]{64}) -->\\r?\\n([\\s\\S]*?)\\r?\\n"+escape(suffix),"gu"))];
  if (found.length>1 || (!found.length && text.includes(prefix))) return {state:"preserved_custom"};
  const [current]=found;
  if (current && hash(current[2])!==current[1]) return {state:"preserved_custom"};
  const outside=(current ? text.slice(0,current.index)+text.slice(current.index!+current[0].length) : text).replace(/\r\n/gu,"\n");
  const source=readFileSync(template,"utf8").replace(/\r\n/gu,"\n");
  // A section already in the SOUL, as a fresh setup writes it, is not repeated.
  const owned=new Set(outside.split("\n").map(line=>line.trim()));
  const sectionParts=source.split(/\n(?=## )/u).filter(part=>sections.includes(part.split("\n",1)[0].slice(3).trim())).map(part=>part.trim());
  const chosen=sectionParts.filter(part=>!owned.has(part.split("\n",1)[0].trim()));
  // Paragraphs carried in the block stay while the template keeps them, so a moving baseline loses nothing.
  const base=new Set(baseline && existsSync(baseline) ? paras(readFileSync(baseline,"utf8")) : paras(source));
  const kept=new Set(current ? paras(current[2]) : []);
  // Section text goes only in its section, so a section the owner wrote is never overridden.
  const changed=paras(source).filter(p=>!p.startsWith("#") && (!base.has(p) || kept.has(p))
    && !sectionParts.some(part=>part.includes(p)) && !outside.includes(p));
  const parts=chosen.length || changed.length ? ["이 구간은 Agent-One 설치판의 최신 운영 기준이다. 위의 지침과 다르면 이 구간을 따른다."] : [];
  if (changed.length) parts.push("## 바뀐 운영 기준",...changed);
  parts.push(...chosen);
  let updated:string;
  const end=(value:string)=>value.replace(/(?:\r?\n)+$/u,"");
  if (!parts.length) updated=current ? end(text.slice(0,current.index))+nl+text.slice(current.index!+current[0].length).replace(/^\r?\n/u,"") : text;
  else {
    const body=parts.join("\n\n").replace(/\n/gu,nl);
    const block=prefix+hash(body)+" -->"+nl+body+nl+suffix;
    updated=current ? text.slice(0,current.index)+block+text.slice(current.index!+current[0].length) : end(text)+nl+nl+block+nl;
  }
  if (updated===text) return {state:parts.length ? "verified" : "no_section"};
  if (backup && !existsSync(backup)) copyFileSync(soulPath,backup);
  const temporary=soulPath+"."+randomUUID()+".tmp";
  try {
    writeFileSync(temporary,Buffer.concat([bom ? Buffer.from([0xef,0xbb,0xbf]) : Buffer.alloc(0),Buffer.from(updated,"utf8")]),{flag:"wx"});
    renameSync(temporary,soulPath);
  } finally { rmSync(temporary,{force:true}); }
  return {state:current ? "updated" : "added",changed:changed.length};
}

// Claude Code puts this setting into every turn's system prompt, so the reply language survives a
// conversation summary and English tool output. A language the owner already chose is kept.
export function syncReplyLanguage(home:string,language="korean") {
  const dir=join(home,".claude"), path=join(dir,"settings.json");
  const dirStat=lstatSync(dir,{throwIfNoEntry:false});
  if (dirStat && !dirStat.isDirectory()) return {state:"preserved_custom"};
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (stat && !stat.isFile()) return {state:"preserved_custom"};
  let settings:Record<string,unknown>={}, bom=false;
  if (stat) {
    const raw=readFileSync(path);
    bom=raw[0]===0xef && raw[1]===0xbb && raw[2]===0xbf;
    try { settings=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(bom ? 3 : 0))); }
    catch { return {state:"preserved_custom"}; }
    if (!settings || typeof settings!=="object" || Array.isArray(settings)) return {state:"preserved_custom"};
    if (typeof settings.language==="string" && settings.language.trim())
      return {state:settings.language===language ? "verified" : "preserved_custom",language:settings.language};
  }
  mkdirSync(dir,{recursive:true});
  const temporary=path+"."+randomUUID()+".tmp";
  try {
    writeFileSync(temporary,Buffer.concat([bom ? Buffer.from([0xef,0xbb,0xbf]) : Buffer.alloc(0),
      Buffer.from(JSON.stringify({...settings,language},null,2)+"\n","utf8")]),{flag:"wx"});
    renameSync(temporary,path);
  } finally { rmSync(temporary,{force:true}); }
  return {state:stat ? "updated" : "added",language};
}

// PM 본 대화는 하루 종일 이어져 사용량이 가장 크므로 선임연구원(standard) 모델로 나누고 맡기고 대조한다. 어려운 판단은
// 책임연구원 팀원이 맡는다. 독립 검수는 책임연구원(deep) 모델을 쓴다. 다른 모델이 필요하면 비서 홈의
// guides/providers.json에서 해당 등급을 바꾼다. 이 설정 파일을 읽을 수 없으면 손대지 않는다.
// 하루 종일 이어지는 PM과 비서 대화는 매 호출마다 쌓인 문맥 전체를 다시 읽으므로 250K에서 요약한다. 소유자가 정한 값은 둔다.
// 지침·도구·스킬·메모가 매 호출 약 70K, 요약 대기 공간이 33K라, 150K에서는 요약본(약 21K)을 빼면 알림 하나만 처리해도
// 다시 요약했다(2026-12-19 GitHub 자동 처리 대화에서 15번 연속). Agent-One이 예전에 쓴 150K는 소유자 값으로 보지 않고 바꾼다.
export const leadModelTier=(role:string)=>role==="ot" ? "deep" as const : "standard" as const;
export const leadCompactWindow=250_000;
const earlierCompactWindows=[150_000];
const compactWindow=(value:unknown)=>value===undefined || earlierCompactWindows.includes(value as number) ? leadCompactWindow : value;
// 큰 명령 출력은 파일로 남기고 앞부분만 대화에 싣는다. 한 번 실린 출력은 요약 전까지 매 호출마다 다시 읽힌다.
export const leadOutputChars=10_000;
// 새 대화마다 실리는 도구와 스킬 목록을 줄인다. claude.ai 연결 도구(Gmail, Drive, Notion 등)는 끄고, 역할과 무관한 플러그인은
// 그 역할에서만 끈다. 설치되지 않은 이름은 영향이 없다. 소유자가 같은 플러그인을 이미 켜거나 끈 값은 둔다.
const financePlugins=["carta-investors@synced","bigdata-com@synced","daloopa@synced","lseg@synced","sp-global@synced","finance@synced"];
const buildPlugins=["cloudflare@claude-plugins-official","landing-page-guide-v2@suji-father-marketplace","frontend-design@suji-father-marketplace"];
const analysisPlugins=["understand-anything@understand-anything"];
export const leadPluginsOff:Record<string,string[]>={
  software_pm:[...financePlugins],
  ui_ux_pm:[...financePlugins,...analysisPlugins],
  quant_pm:[...buildPlugins,...analysisPlugins],
  audit_pm:[...financePlugins,...buildPlugins,...analysisPlugins],
  ot:[...financePlugins,...buildPlugins,...analysisPlugins],
};
// Agent-One이 마지막에 쓴 모델을 기억해, 소유자가 손으로 바꾼 값과 구분한다. 설정 파일에는 낯선 키를 넣지 않는다.
const modelMarker=(dir:string)=>join(dir,"agent-one-model.json");
function writtenModel(dir:string) {
  try { const value=JSON.parse(readFileSync(modelMarker(dir),"utf8")).model; return typeof value==="string" ? value : undefined; }
  catch { return undefined; }
}
// 소유자가 정한 모델은 그대로 둔다. 값이 없거나 Agent-One이 마지막에 쓴 값 그대로일 때만 기본값을 쓴다.
// 독립 검수 봇(ot)은 소유자가 providers.json에 그 등급을 직접 적었을 때만 모델을 받아, 기본값으로 비용이 오르지 않는다.
export function syncLeadModel(home:string,role:string,model:string,explicit=false) {
  const lead=leadRoles.includes(role);
  if (!lead && role!=="secretary") return {state:"not_lead"};
  const dir=join(home,".claude"), path=join(dir,"settings.json");
  const dirStat=lstatSync(dir,{throwIfNoEntry:false});
  if (dirStat && !dirStat.isDirectory()) return {state:"preserved_custom"};
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (stat && !stat.isFile()) return {state:"preserved_custom"};
  let settings:Record<string,unknown>={}, bom=false;
  if (stat) {
    const raw=readFileSync(path);
    bom=raw[0]===0xef && raw[1]===0xbb && raw[2]===0xbf;
    try { settings=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(bom ? 3 : 0))); }
    catch { return {state:"preserved_custom"}; }
    if (!settings || typeof settings!=="object" || Array.isArray(settings)) return {state:"preserved_custom"};
  }
  // 비서는 모델, 연결 도구, 플러그인을 그대로 두고 요약 시점만 맞춘다.
  if (!lead && compactWindow(settings.autoCompactWindow)===settings.autoCompactWindow) return {state:"verified"};
  const current=typeof settings.model==="string" && settings.model.trim() ? settings.model : undefined;
  const mayWrite=role!=="ot" || explicit;
  const setModel=lead && mayWrite && (current===undefined || current!==model && current===writtenModel(dir));
  const chosen=setModel ? model : current;
  const owned=settings.enabledPlugins && typeof settings.enabledPlugins==="object" && !Array.isArray(settings.enabledPlugins) ? settings.enabledPlugins as Record<string,unknown> : {};
  const enabledPlugins={...Object.fromEntries((leadPluginsOff[role] ?? []).map(id=>[id,false])),...owned};
  const next=!lead ? {...settings,autoCompactWindow:leadCompactWindow} : {...settings,...(chosen!==undefined && {model:chosen}),autoCompactWindow:compactWindow(settings.autoCompactWindow),
    disableClaudeAiConnectors:settings.disableClaudeAiConnectors ?? true,bashOutputMaxChars:settings.bashOutputMaxChars ?? leadOutputChars,enabledPlugins};
  if (stat && !setModel && compactWindow(settings.autoCompactWindow)===settings.autoCompactWindow && settings.disableClaudeAiConnectors!==undefined && settings.bashOutputMaxChars!==undefined &&
    leadPluginsOff[role].every(id=>id in owned)) return {state:"verified",...(chosen!==undefined && {model:chosen})};
  mkdirSync(dir,{recursive:true});
  const temporary=path+"."+randomUUID()+".tmp";
  try {
    writeFileSync(temporary,Buffer.concat([bom ? Buffer.from([0xef,0xbb,0xbf]) : Buffer.alloc(0),
      Buffer.from(JSON.stringify(next,null,2)+"\n","utf8")]),{flag:"wx"});
    renameSync(temporary,path);
  } finally { rmSync(temporary,{force:true}); }
  if (setModel) {
    const markerTemporary=modelMarker(dir)+"."+randomUUID()+".tmp";
    try { writeFileSync(markerTemporary,JSON.stringify({model})+"\n","utf8",{flag:"wx"}); renameSync(markerTemporary,modelMarker(dir)); }
    finally { rmSync(markerTemporary,{force:true}); }
  }
  return {state:stat ? "updated" : "added",...(lead && chosen!==undefined && {model:chosen})};
}

export function syncRoleTeam({home,role,release,baseline,backups,tiers}:{home:string;role:string;release:string;baseline?:string;backups?:string;tiers?:string}) {
  if (!isAbsolute(home) || !isAbsolute(release)) throw Error("Use absolute bot and release paths");
  const table=readTiers(tiers);
  const team=installTeam(home,role,table);
  const language=syncReplyLanguage(home).state;
  const model=syncLeadModel(home,role,table.claude[leadModelTier(role)].model,explicitClaudeTiers(tiers).has(leadModelTier(role))).state;
  const template=join(release,"profiles","roles",role,"SOUL.template.md");
  if (!existsSync(template)) return {role,team,language,model,soul:"no_template"};
  if (backups) mkdirSync(backups,{recursive:true,mode:0o700});
  const name=home.split(/[\\/]/u).filter(Boolean).at(-1);
  const backup=backups ? join(backups,`${name}-SOUL-before-${release.split(/[\\/]/u).filter(Boolean).at(-1)!.slice(0,8)}.md`) : undefined;
  const base=baseline ? join(baseline,"profiles","roles",role,"SOUL.template.md") : undefined;
  return {role,team,language,model,soul:syncSoul(join(home,"SOUL.md"),role,template,base,backup).state};
}

if (import.meta.main) {
  const args=process.argv.slice(2), option=(name:string)=>{
    const index=args.findIndex(arg=>arg.startsWith(`--${name}=`));
    return index<0 ? undefined : args.splice(index,1)[0].slice(name.length+3);
  };
  const tiers=option("tiers"), baseline=option("baseline"), backups=option("backups");
  const [release,...pairs]=args;
  if (!release || !pairs.length || pairs.some(pair=>!/^.+=[a-z_]+$/u.test(pair)))
    throw Error("Usage: team-sync [--tiers=<file>] [--baseline=<release>] [--backups=<dir>] <release> <bot home>=<role>...");
  console.log(JSON.stringify({bots:pairs.map(pair=>{
    const at=pair.lastIndexOf("=");
    return {home:pair.slice(0,at),...syncRoleTeam({home:pair.slice(0,at),role:pair.slice(at+1),release,baseline,backups,tiers})};
  })}));
}
