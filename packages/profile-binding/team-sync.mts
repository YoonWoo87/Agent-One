// 설치판이 바뀔 때 역할 봇의 팀원 파일과 SOUL의 팀 운영 구간을 새 판본 기준으로 맞춘다.
import {createHash,randomUUID} from "node:crypto";
import {copyFileSync,existsSync,lstatSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import {installTeam,readTiers} from "./team-agents.mts";
import {syncRoleSkills} from "./skill-sync.mts";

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

export function syncRoleTeam({home,role,release,baseline,backups,tiers}:{home:string;role:string;release:string;baseline?:string;backups?:string;tiers?:string}) {
  if (!isAbsolute(home) || !isAbsolute(release)) throw Error("Use absolute bot and release paths");
  const team=installTeam(home,role,readTiers(tiers));
  const template=join(release,"profiles","roles",role,"SOUL.template.md");
  if (!existsSync(template)) return {role,team,soul:"no_template"};
  if (backups) mkdirSync(backups,{recursive:true,mode:0o700});
  const name=home.split(/[\\/]/u).filter(Boolean).at(-1);
  const backup=backups ? join(backups,`${name}-SOUL-before-${release.split(/[\\/]/u).filter(Boolean).at(-1)!.slice(0,8)}.md`) : undefined;
  const base=baseline ? join(baseline,"profiles","roles",role,"SOUL.template.md") : undefined;
  return {role,team,soul:syncSoul(join(home,"SOUL.md"),role,template,base,backup).state};
}

if (import.meta.main) {
  const args=process.argv.slice(2), option=(name:string)=>{
    const index=args.findIndex(arg=>arg.startsWith(`--${name}=`));
    return index<0 ? undefined : args.splice(index,1)[0].slice(name.length+3);
  };
  const tiers=option("tiers"), baseline=option("baseline"), backups=option("backups"), config=option("config");
  const [release,...pairs]=args;
  if (!release || !pairs.length || pairs.some(pair=>!/^.+=[a-z_]+$/u.test(pair)))
    throw Error("Usage: team-sync [--tiers=<file>] [--baseline=<release>] [--backups=<dir>] [--config=<private config>] <release> <bot home>=<role>...");
  const bots=[];
  for (const pair of pairs) {
    const at=pair.lastIndexOf("="), home=pair.slice(0,at), role=pair.slice(at+1);
    const result:Record<string,unknown>={home,...syncRoleTeam({home,role,release,baseline,backups,tiers})};
    // 새 판본이 역할에 더한 스킬도 넣는다. 실패해도 팀 동기화 결과는 그대로 알린다.
    try { result.skills=await syncRoleSkills({home,role,release,baseline,config}); }
    catch (error) { result.skills={role,state:"unconfirmed",reason:(error as Error).message}; }
    bots.push(result);
  }
  console.log(JSON.stringify({bots}));
}
