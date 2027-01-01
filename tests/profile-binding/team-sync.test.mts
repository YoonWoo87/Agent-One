// 판본이 바뀔 때 팀원 파일과 SOUL의 팀 운영 구간이 사용자 본문을 지키며 맞춰지는지 확인한다.
import assert from "node:assert/strict";
import {existsSync,mkdirSync,mkdtempDisposableSync,readFileSync,readdirSync,realpathSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {leadPluginsOff,syncLeadModel,syncReplyLanguage,syncRoleTeam,syncSoul,syncToolScope,userTools} from "../../packages/profile-binding/team-sync.mts";

// 개발 PC의 실제 ~/.claude를 읽지 않도록 사용자 스킬·플러그인을 비워 넘긴다.
const none={skills:[] as string[],plugins:[] as string[]};
const scratch=()=>mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"team-sync-"));
const template=(rule:string)=>`# 개발 PM\n\n## 핵심 규칙\n\n${rule}\n\n## 팀원 활용\n\n팀원에게 맡긴다.\n\n## 인계 카드\n\n카드를 쓴다.\n\n## 반환 계약\n\n짧게 답한다.\n`;
function release(root:string,name:string,rule:string) {
  const directory=join(root,name,"profiles","roles","software_pm");
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,"SOUL.template.md"),template(rule));
  return join(root,name);
}

test("a SOUL the owner wrote keeps its text and gains the team sections once",()=>{
  using dir=scratch();
  const home=join(dir.path,"bot"), backups=join(dir.path,"backups");
  mkdirSync(home);
  const soul=join(home,"SOUL.md"), own="﻿# 내 개발 봇\r\n\r\n내가 쓴 지침이다.\r\n";
  writeFileSync(soul,own);
  const old=release(dir.path,"a".repeat(64),"오래된 규칙이다."), next=release(dir.path,"b".repeat(64),"바뀐 규칙이다.");
  const first=syncRoleTeam({user:none,home,role:"software_pm",release:next,baseline:old,backups});
  assert.equal(first.soul,"added");
  assert.ok(first.team.some(({path})=>path===".claude/agents/dev-builder.md"));
  const text=readFileSync(soul,"utf8");
  assert.ok(text.startsWith(own));
  assert.match(text,/위의 지침과 다르면 이 구간을 따른다\.\r\n\r\n## 바뀐 운영 기준\r\n\r\n바뀐 규칙이다\.\r\n\r\n## 팀원 활용\r\n\r\n팀원에게 맡긴다\.\r\n\r\n## 인계 카드/u);
  assert.doesNotMatch(text,/반환 계약|오래된 규칙/u);
  assert.equal(readFileSync(join(backups,"bot-SOUL-before-bbbbbbbb.md"),"utf8"),own);
  assert.equal(syncRoleTeam({user:none,home,role:"software_pm",release:next,baseline:old,backups}).soul,"verified");
  // The next update compares with the release just replaced. The rule carried in the block stays.
  const later=release(dir.path,"c".repeat(64),"바뀐 규칙이다.");
  assert.equal(syncRoleTeam({user:none,home,role:"software_pm",release:later,baseline:next}).soul,"verified");
  assert.equal(readFileSync(soul,"utf8"),text);
});

test("a SOUL that already has the sections is left alone, and an edited block is kept",()=>{
  using dir=scratch();
  const next=release(dir.path,"b".repeat(64),"바뀐 규칙이다."), path=join(dir.path,"SOUL.md");
  const full=template("바뀐 규칙이다.");
  writeFileSync(path,full);
  const templateFile=join(next,"profiles","roles","software_pm","SOUL.template.md");
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"no_section");
  assert.equal(readFileSync(path,"utf8"),full);

  writeFileSync(path,"# 내 봇\n");
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"added");
  const edited=readFileSync(path,"utf8").replace("팀원에게 맡긴다.","팀원에게 내가 정한 방식으로 맡긴다.");
  writeFileSync(path,edited);
  assert.equal(syncSoul(path,"software_pm",templateFile).state,"preserved_custom");
  assert.equal(readFileSync(path,"utf8"),edited);
  assert.equal(existsSync(path+".agent-one-tmp"),false);
});

test("the owner's encoding, trailing spaces and own sections are respected",()=>{
  using dir=scratch();
  const next=release(dir.path,"b".repeat(64),"바뀐 규칙이다."), old=release(dir.path,"a".repeat(64),"오래된 규칙이다.");
  const file=(name:string)=>join(name,"profiles","roles","software_pm","SOUL.template.md");
  const path=join(dir.path,"SOUL.md");
  // Korean text saved as CP949 is not valid UTF-8.
  const legacy=Buffer.from([0xc7,0xd1,0xb1,0xdb,0x0a]);
  writeFileSync(path,legacy);
  assert.equal(syncSoul(path,"software_pm",file(next)).state,"preserved_custom");
  assert.deepEqual(readFileSync(path),legacy);

  writeFileSync(path,"# 내 봇\n\n## 인계 카드");
  assert.equal(syncSoul(path,"software_pm",file(next)).state,"added");
  assert.equal(readFileSync(path,"utf8").match(/## 인계 카드/gu)!.length,1);

  writeFileSync(path,"# 내 봇\n끝   ");
  syncSoul(path,"software_pm",file(next),file(old));
  assert.ok(readFileSync(path,"utf8").startsWith("# 내 봇\n끝   \n\n<!-- Agent-One team role"));
  // The owner later writes these sections. The old block text must not override them.
  writeFileSync(path,"## 팀원 활용\n\n내 방식이다.\n\n## 인계 카드\n\n내 카드다.\n\n"+readFileSync(path,"utf8"));
  assert.equal(syncSoul(path,"software_pm",file(next),file(old)).state,"updated");
  const text=readFileSync(path,"utf8");
  assert.doesNotMatch(text,/팀원에게 맡긴다|카드를 쓴다/u);
  assert.match(text,/바뀐 규칙이다/u);
});

test("an untouched paragraph from the earlier template is replaced, and an edited one stays",()=>{
  using dir=scratch();
  const make=(name:string,rule:string,section:string)=>{
    const path=join(dir.path,name+".md");
    writeFileSync(path,`# PM\n\n${rule}\n\n그대로인 규칙이다.\n\n## 인계 카드\n\n${section}\n`);
    return path;
  };
  const old=make("old","1. 옛 규칙이다.\n2. 둘째 줄이다.","옛 카드다."), next=make("next","1. 새 규칙이다.\n2. 둘째 줄이다.","새 카드다.");
  const path=join(dir.path,"SOUL.md"), backup=path+".backup";
  const rule="1. 옛 규칙이다.\r\n2. 둘째 줄이다.", mine="1. 옛 규칙이다.\r\n2. 둘째 줄이다. 내가 덧붙였다.";
  const original=`# 내 봇\r\n\r\n${rule}\r\n\r\n그대로인 규칙이다.\r\n\r\n${mine}\r\n\r\n## 인계 카드\r\n\r\n옛 카드다.\r\n`;
  writeFileSync(path,original);
  assert.equal(syncSoul(path,"software_pm",next,old,backup).state,"added");
  const text=readFileSync(path,"utf8");
  assert.ok(text.startsWith(`# 내 봇\r\n\r\n그대로인 규칙이다.\r\n\r\n${mine}\r\n\r\n## 인계 카드\r\n\r\n옛 카드다.\r\n`));
  assert.equal(text.match(/새 규칙이다/gu)!.length,1);
  assert.equal(readFileSync(backup,"utf8"),original);
  assert.equal(syncSoul(path,"software_pm",next,old).state,"verified");
  assert.equal(syncSoul(path,"software_pm",next,next).state,"verified");
  assert.equal(readFileSync(path,"utf8"),text);
});

// PM과 독립 검수는 책임연구원과 같은 모델로 일을 나누고 대조한다. 비서와 다른 봇의 모델은 건드리지 않는다.
test("a changed shared session policy reaches a SOUL that already has its heading",()=>{
  using dir=scratch();
  const policy=(name:string,rule:string,text:string)=>{
    const root=release(dir.path,name.repeat(64),rule);
    writeFileSync(join(root,"profiles","orca-session-policy.md"),`## 대화 재사용\n\n같은 대화를 잇는다.\n\n${text}\n`);
    return join(root,"profiles","roles","software_pm","SOUL.template.md");
  };
  const old=policy("a","규칙이다.","옛 공통 지침이다."), next=policy("b","규칙이다.","새 공통 지침이다."), path=join(dir.path,"SOUL.md");
  const own="# 내 봇\n\n## 대화 재사용\n\n같은 대화를 내 방식으로 잇는다.\n\n";
  writeFileSync(path,own+"옛 공통 지침이다.\n");
  assert.equal(syncSoul(path,"software_pm",next,old).state,"added");
  const text=readFileSync(path,"utf8");
  assert.ok(text.startsWith(own));
  assert.match(text,/## 바뀐 운영 기준\n\n새 공통 지침이다\./u);
  assert.doesNotMatch(text,/옛 공통 지침|같은 대화를 잇는다/u);
  // 다음 판본에서도 구간에 남는다.
  assert.equal(syncSoul(path,"software_pm",next,next).state,"verified");
  // Mac 설정이 표시 구간으로 관리하는 지침은 그대로 둔다.
  const managed="# 내 봇\n\n<!-- agent-one:orca-session-policy sha256=0 -->\n옛 공통 지침이다.\n<!-- /agent-one:orca-session-policy -->\n";
  writeFileSync(path,managed);
  syncSoul(path,"software_pm",next,old);
  assert.ok(readFileSync(path,"utf8").startsWith(managed));
  assert.doesNotMatch(readFileSync(path,"utf8"),/새 공통 지침/u);
});

test("PMs run on the standard model, review on the deep model, and the secretary keeps its model",()=>{
  using dir=scratch();
  const next=release(dir.path,"next","규칙"), pm=join(dir.path,"pm"), secretary=join(dir.path,"secretary"), table=join(dir.path,"providers.json");
  for (const home of [pm,secretary]) {
    mkdirSync(join(home,".claude"),{recursive:true});
    // The PM has no model yet, so the default is written. The secretary's model is never touched.
    writeFileSync(join(home,".claude","settings.json"),JSON.stringify(home===pm ? {effortLevel:"medium"} : {model:"sonnet",effortLevel:"medium"}));
  }
  assert.equal(syncRoleTeam({user:none,home:pm,role:"software_pm",release:next}).model,"updated");
  assert.deepEqual(JSON.parse(readFileSync(join(pm,".claude","settings.json"),"utf8")),{model:"sonnet",effortLevel:"medium",autoCompactWindow:250_000,disableClaudeAiConnectors:true,bashOutputMaxChars:10_000,enabledPlugins:Object.fromEntries(leadPluginsOff.software_pm.map(id=>[id,false])),language:"korean"});
  assert.equal(syncRoleTeam({user:none,home:pm,role:"software_pm",release:next}).model,"verified");
  assert.equal(syncRoleTeam({user:none,home:secretary,role:"secretary",release:next}).model,"updated");
  assert.deepEqual(JSON.parse(readFileSync(join(secretary,".claude","settings.json"),"utf8")),{model:"sonnet",effortLevel:"medium",autoCompactWindow:400_000,disableClaudeAiConnectors:true,language:"korean"});
  assert.equal(syncRoleTeam({user:none,home:secretary,role:"secretary",release:next}).model,"verified");
  assert.equal(syncRoleTeam({user:none,home:secretary,role:"wiki",release:next}).model,"not_lead");
  writeFileSync(table,JSON.stringify({providers:{claude:{standard:{model:"fixture-standard",effort:"medium"},deep:{model:"fixture-deep",effort:"high"}}}}));
  assert.equal(syncRoleTeam({user:none,home:pm,role:"software_pm",release:next,tiers:table}).model,"updated");
  assert.equal(JSON.parse(readFileSync(join(pm,".claude","settings.json"),"utf8")).model,"fixture-standard");
  assert.equal(syncRoleTeam({user:none,home:pm,role:"ot",release:next,tiers:table}).model,"updated");
  assert.equal(JSON.parse(readFileSync(join(pm,".claude","settings.json"),"utf8")).model,"fixture-deep");
  const owned=join(pm,".claude","settings.json");
  // 소유자가 정한 요약 시점, 연결 도구, 플러그인 값은 그대로 둔다.
  writeFileSync(owned,JSON.stringify({model:"fixture-deep",autoCompactWindow:"auto",disableClaudeAiConnectors:false,bashOutputMaxChars:50_000,enabledPlugins:{"lseg@synced":true}}));
  assert.equal(syncLeadModel(pm,"software_pm","fixture-deep").state,"updated");
  const kept=JSON.parse(readFileSync(owned,"utf8"));
  assert.equal(kept.autoCompactWindow,"auto");
  assert.equal(kept.disableClaudeAiConnectors,false);
  assert.equal(kept.bashOutputMaxChars,50_000);
  assert.equal(kept.enabledPlugins["lseg@synced"],true);
  assert.equal(kept.enabledPlugins["finance@synced"],false);
  assert.equal(syncLeadModel(pm,"software_pm","fixture-deep").state,"verified");
  // 퀀트 PM은 금융 데이터 플러그인을 쓰고, 개발 PM만 코드 분석 플러그인을 쓴다.
  assert.ok(!leadPluginsOff.quant_pm.includes("lseg@synced"));
  assert.ok(leadPluginsOff.quant_pm.includes("cloudflare@claude-plugins-official"));
  assert.ok(!leadPluginsOff.software_pm.includes("understand-anything@understand-anything"));
  assert.ok(leadPluginsOff.ui_ux_pm.includes("understand-anything@understand-anything"));
  // Agent-One이 예전에 쓴 150K와 비서의 250K는 새 값으로 바꾸고, 소유자가 고른 다른 숫자는 둔다.
  for (const earlier of [150_000,250_000]) {
    writeFileSync(join(secretary,".claude","settings.json"),JSON.stringify({model:"opus",autoCompactWindow:earlier}));
    assert.equal(syncLeadModel(secretary,"secretary","sonnet").state,"updated");
    assert.equal(JSON.parse(readFileSync(join(secretary,".claude","settings.json"),"utf8")).autoCompactWindow,400_000);
  }
  assert.equal(syncLeadModel(secretary,"secretary","sonnet").state,"verified");
  writeFileSync(join(secretary,".claude","settings.json"),JSON.stringify({model:"opus",autoCompactWindow:180_000}));
  assert.equal(syncLeadModel(secretary,"secretary","sonnet").state,"verified");
  writeFileSync(owned,JSON.stringify({model:"fixture-deep",autoCompactWindow:150_000,disableClaudeAiConnectors:false,bashOutputMaxChars:50_000,enabledPlugins:{"lseg@synced":true}}));
  assert.equal(syncLeadModel(pm,"software_pm","fixture-deep").state,"updated");
  assert.equal(JSON.parse(readFileSync(owned,"utf8")).autoCompactWindow,250_000);
  writeFileSync(join(pm,".claude","settings.json"),"{not json");
  assert.equal(syncLeadModel(pm,"ot","opus").state,"preserved_custom");
});

test("every role bot gets a Claude reply language that survives summaries, and the owner's choice stays",()=>{
  using dir=scratch();
  const home=join(dir.path,"bot"), settings=join(home,".claude","settings.json");
  mkdirSync(home);
  const next=release(dir.path,"b".repeat(64),"바뀐 규칙이다.");
  assert.equal(syncRoleTeam({user:none,home,role:"software_pm",release:next}).language,"added");
  assert.deepEqual(JSON.parse(readFileSync(settings,"utf8")),{language:"korean",model:"sonnet",autoCompactWindow:250_000,disableClaudeAiConnectors:true,bashOutputMaxChars:10_000,enabledPlugins:Object.fromEntries(leadPluginsOff.software_pm.map(id=>[id,false]))});
  assert.equal(syncReplyLanguage(home).state,"verified");

  // Existing model, effort and hooks stay, and a BOM is kept.
  const existing={model:"sonnet",effortLevel:"medium",hooks:{PreToolUse:[]}};
  writeFileSync(settings,"\uFEFF"+JSON.stringify(existing));
  assert.equal(syncReplyLanguage(home).state,"updated");
  const raw=readFileSync(settings,"utf8");
  assert.ok(raw.startsWith("\uFEFF"));
  assert.deepEqual(JSON.parse(raw.slice(1)),{...existing,language:"korean"});
  assert.deepEqual(readdirSync(join(home,".claude")).filter(name=>name.endsWith(".tmp")),[]);

  // A language the owner chose and a file that is not JSON are left alone.
  writeFileSync(settings,JSON.stringify({language:"english"}));
  assert.equal(syncReplyLanguage(home).state,"preserved_custom");
  assert.deepEqual(JSON.parse(readFileSync(settings,"utf8")),{language:"english"});
  writeFileSync(settings,"{ not json");
  assert.equal(syncReplyLanguage(home).state,"preserved_custom");
  assert.equal(readFileSync(settings,"utf8"),"{ not json");
});

test("every role template keeps the reply language rule, so updates carry it into installed SOULs",()=>{
  const roles=join(import.meta.dirname,"..","..","profiles","roles");
  for (const role of readdirSync(roles)) {
    const text=readFileSync(join(roles,role,"SOUL.template.md"),"utf8");
    assert.match(text,/## 응답 언어\n\n소유자가 보는 글은 소유자가 지정한 언어로 쓴다\. 지정이 없으면 한국어다\./u,role);
    assert.match(text,/대화 요약을 이어 받은 직후/u,role);
  }
  // A SOUL written from an older template gains the rule in the managed block.
  using dir=scratch();
  const home=join(dir.path,"bot"); mkdirSync(home);
  writeFileSync(join(home,"SOUL.md"),"# 개발 PM\n\n## 팀원 활용\n\n내 방식이다.\n\n## 인계 카드\n\n내 카드다.\n");
  const old=join(dir.path,"old"), oldDir=join(old,"profiles","roles","software_pm");
  mkdirSync(oldDir,{recursive:true});
  const current=readFileSync(join(roles,"software_pm","SOUL.template.md"),"utf8").replace(/\r\n/gu,"\n");
  writeFileSync(join(oldDir,"SOUL.template.md"),current.replace(/## 응답 언어\n\n[^\n]+\n\n/u,""));
  const result=syncRoleTeam({user:none,home,role:"software_pm",release:join(roles,"..",".."),baseline:old});
  assert.equal(result.soul,"added");
  assert.match(readFileSync(join(home,"SOUL.md"),"utf8"),/## 바뀐 운영 기준\n\n소유자가 보는 글은 소유자가 지정한 언어로 쓴다/u);
});

test("a model the owner set is kept, only Agent-One's own value is replaced, and the independent reviewer is raised only by providers.json",()=>{
  using dir=scratch();
  const file=(home:string)=>join(home,".claude","settings.json");
  const read=(home:string)=>JSON.parse(readFileSync(file(home),"utf8"));
  const pm=join(dir.path,"pm"); mkdirSync(pm);
  assert.equal(syncLeadModel(pm,"software_pm","sonnet").state,"added");
  assert.equal(read(pm).model,"sonnet");
  // The value Agent-One wrote last follows a new default.
  assert.equal(syncLeadModel(pm,"software_pm","haiku").state,"updated");
  assert.equal(read(pm).model,"haiku");
  assert.equal(syncLeadModel(pm,"software_pm","haiku").state,"verified");
  // A value the owner typed over it stays, with or without providers.json, and the other defaults are still filled in.
  writeFileSync(file(pm),JSON.stringify({...read(pm),model:"opus"}));
  assert.deepEqual(syncLeadModel(pm,"software_pm","sonnet"),{state:"verified",model:"opus"});
  assert.deepEqual(syncLeadModel(pm,"software_pm","sonnet",true),{state:"verified",model:"opus"});
  assert.equal(read(pm).model,"opus");
  writeFileSync(file(pm),JSON.stringify({model:"opus"}));
  assert.deepEqual(syncLeadModel(pm,"software_pm","sonnet"),{state:"updated",model:"opus"});
  assert.equal(read(pm).model,"opus");
  assert.equal(read(pm).autoCompactWindow,250_000);

  // An independent reviewer keeps what it has and gets no model of its own unless providers.json names one.
  const ot=join(dir.path,"ot"); mkdirSync(ot);
  assert.equal(syncLeadModel(ot,"ot","opus").state,"added");
  assert.equal("model" in read(ot),false);
  assert.equal(syncLeadModel(ot,"ot","opus").state,"verified");
  assert.deepEqual(syncLeadModel(ot,"ot","opus",true),{state:"updated",model:"opus"});
  assert.equal(read(ot).model,"opus");
  const own=join(dir.path,"own"); mkdirSync(join(own,".claude"),{recursive:true});
  writeFileSync(file(own),JSON.stringify({model:"sonnet"}));
  assert.equal(syncLeadModel(own,"ot","opus",true).model,"sonnet");
  assert.equal(read(own).model,"sonnet");

  // Through the installer, only a deep entry the owner wrote in providers.json reaches the reviewer.
  const next=release(dir.path,"c".repeat(64),"규칙이다."), table=join(dir.path,"providers.json"), reviewer=join(dir.path,"reviewer");
  mkdirSync(reviewer);
  writeFileSync(table,JSON.stringify({providers:{claude:{standard:{model:"fixture-standard",effort:"medium"}}}}));
  assert.equal(syncRoleTeam({user:none,home:reviewer,role:"ot",release:next,tiers:table}).model,"updated");
  assert.equal("model" in read(reviewer),false);
  writeFileSync(table,JSON.stringify({providers:{claude:{deep:{model:"fixture-deep",effort:"high"}}}}));
  assert.equal(syncRoleTeam({user:none,home:reviewer,role:"ot",release:next,tiers:table}).model,"updated");
  assert.equal(read(reviewer).model,"fixture-deep");
});

test("each bot keeps only its role's personal skills and plugins, and the owner's choices stay",()=>{
  using dir=scratch();
  const user={skills:["obsidian-save","ui-ux-pro-max","orca-cli","grill-me","own-skill"],plugins:["github@claude-plugins-official","frontend-design@claude-plugins-official","understand-anything@understand-anything"]};
  const wiki=join(dir.path,"wiki"), ui=join(dir.path,"ui"), quant=join(dir.path,"quant");
  for (const home of [wiki,ui,quant]) mkdirSync(join(home,".claude"),{recursive:true});
  mkdirSync(join(wiki,".claude","skills","own-skill"),{recursive:true});
  assert.equal(syncToolScope(wiki,"wiki",user).state,"updated");
  const settings=JSON.parse(readFileSync(join(wiki,".claude","settings.json"),"utf8"));
  assert.deepEqual(settings.skillOverrides,{"ui-ux-pro-max":"off","grill-me":"off"});
  assert.deepEqual(settings.enabledPlugins,{"github@claude-plugins-official":false,"frontend-design@claude-plugins-official":false,"understand-anything@understand-anything":false});
  assert.equal(settings.disableClaudeAiConnectors,true);
  assert.deepEqual(JSON.parse(readFileSync(join(wiki,".claude","settings.local.json"),"utf8")),{syncClaudeAiSkills:false,syncClaudeAiPlugins:false});
  assert.equal(syncToolScope(wiki,"wiki",user).state,"verified");
  syncToolScope(ui,"ui_ux_pm",user);
  const uiSettings=JSON.parse(readFileSync(join(ui,".claude","settings.json"),"utf8"));
  assert.equal(uiSettings.skillOverrides["ui-ux-pro-max"],undefined);
  assert.equal(uiSettings.enabledPlugins["frontend-design@claude-plugins-official"],undefined);
  // 퀀트 PM은 claude.ai 금융 플러그인을 계속 받는다.
  syncToolScope(quant,"quant_pm",user);
  assert.deepEqual(JSON.parse(readFileSync(join(quant,".claude","settings.local.json"),"utf8")),{syncClaudeAiSkills:false});
  // 소유자가 켠 스킬·플러그인·연결 도구는 그대로 둔다.
  writeFileSync(join(wiki,".claude","settings.json"),JSON.stringify({disableClaudeAiConnectors:false,skillOverrides:{"grill-me":"on"},enabledPlugins:{"github@claude-plugins-official":true}}));
  syncToolScope(wiki,"wiki",user);
  const kept=JSON.parse(readFileSync(join(wiki,".claude","settings.json"),"utf8"));
  assert.equal(kept.disableClaudeAiConnectors,false);
  assert.equal(kept.skillOverrides["grill-me"],"on");
  assert.equal(kept.skillOverrides["ui-ux-pro-max"],"off");
  assert.equal(kept.enabledPlugins["github@claude-plugins-official"],true);
  writeFileSync(join(wiki,".claude","settings.json"),"{broken");
  assert.equal(syncToolScope(wiki,"wiki",user).state,"preserved_custom");
});

test("personal skills and enabled plugins are read from the user's Claude folder",()=>{
  using dir=scratch();
  mkdirSync(join(dir.path,".claude","skills","a"),{recursive:true});
  writeFileSync(join(dir.path,".claude","skills","a","SKILL.md"),"---\nname: a\n---\n");
  mkdirSync(join(dir.path,".claude","skills","no-skill-file"),{recursive:true});
  mkdirSync(join(dir.path,".claude","skills",".trash"),{recursive:true});
  writeFileSync(join(dir.path,".claude","settings.json"),JSON.stringify({enabledPlugins:{"p@m":true,"q@m":false}}));
  assert.deepEqual(userTools(dir.path),{skills:["a"],plugins:["p@m"]});
  assert.deepEqual(userTools(join(dir.path,"missing")),{skills:[],plugins:[]});
});

test("role skills listed in roles.json stay on even before they are copied into the bot",()=>{
  using dir=scratch();
  const home=join(dir.path,"bot"), rel=join(dir.path,"release");
  mkdirSync(join(rel,"profiles"),{recursive:true}); mkdirSync(home);
  writeFileSync(join(rel,"profiles","roles.json"),JSON.stringify({audit_pm:{skills:[{source:"verification-before-completion",when:"x"}]}}));
  syncRoleTeam({home,role:"audit_pm",release:rel,user:{skills:["verification-before-completion","other-skill"],plugins:[]}});
  const settings=JSON.parse(readFileSync(join(home,".claude","settings.json"),"utf8"));
  assert.equal(settings.skillOverrides["verification-before-completion"],undefined);
  assert.equal(settings.skillOverrides["other-skill"],"off");
});
