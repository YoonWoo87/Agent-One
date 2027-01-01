const el=id=>document.getElementById(id);
function node(tag,text,cls) {
  const n=document.createElement(tag);
  if(text!==undefined)n.textContent=text;
  if(cls)n.className=cls;
  return n;
}
const options={
  layout:["레이아웃",{existing:"기존 화면 · DeX",phone:"휴대폰",auto:"자동 전환"}],
  theme:["테마",{system:"시스템 설정",light:"밝게",dark:"어둡게"}],
  accent:["강조색",{blue:"블루",teal:"청록",plum:"보라"}],
  density:["메시지 간격",{normal:"기본",compact:"좁게"}],
  width:["목록 너비",{normal:"기본",narrow:"좁게",wide:"넓게"}],
  panel:["업무 패널",{auto:"화면 크기에 맞춤",open:"열림",closed:"닫힘"}],
};
const mobile=matchMedia("(max-width:740px)"), drawer=matchMedia("(max-width:1050px)");
const prefsKey="a1.workspace.prefs";
function readPrefs(){
  let saved;
  try {saved=JSON.parse(localStorage.getItem(prefsKey));} catch {}
  if(!saved || typeof saved!=="object" || Array.isArray(saved))saved={};
  const {layout,profiles,...legacy}=saved;
  const profile=value=>value && typeof value==="object" && !Array.isArray(value)?value:{};
  return {
    layout,
    profiles:{
      existing:profiles===undefined?{...legacy}:profile(profiles?.existing),
      phone:profiles===undefined?{...legacy}:profile(profiles?.phone),
    },
  };
}
const prefs=readPrefs();
function savePrefs(){try{localStorage.setItem(prefsKey,JSON.stringify(prefs));}catch{}}
function activeProfile(){return usesPhoneLayout()?"phone":"existing";}
function displayPrefs(){return prefs.profiles[activeProfile()];}
function profileLabel(){return usesPhoneLayout()?"휴대폰":"기존 화면 · DeX";}
function panel(show){el("context").hidden=el("rightGrip").hidden=!show;el("panelToggle").setAttribute("aria-expanded",String(show));}
function nav(show){el("nav").hidden=el("leftGrip").hidden=!show;el("navToggle").setAttribute("aria-expanded",String(show));}
const phoneTabs=[...el("phoneTabs").querySelectorAll("button")];
function usesPhoneLayout(){
  return prefs.layout==="phone" || (prefs.layout==="auto" && mobile.matches);
}
function phonePane(state=history.state){
  return ["bots","work"].includes(state?.phonePane)?state.phonePane:"chat";
}
function displayPhonePane(pane){
  nav(pane==="bots");
  panel(pane==="work");
  el("chatPanel").hidden=pane!=="chat";
  for(const button of phoneTabs){
    if(button.dataset.pane===pane)button.setAttribute("aria-current","page");
    else button.removeAttribute("aria-current");
  }
}
function syncPhoneViewport(){
  const viewport=window.visualViewport;
  const root=document.documentElement;
  if(usesPhoneLayout() && viewport?.scale===1)root.style.setProperty("--phone-height",viewport.height+"px");
  else root.style.removeProperty("--phone-height");
}
window.visualViewport?.addEventListener("resize",syncPhoneViewport);
function applyLayout(){
  const root=document.documentElement;
  const wasPhone=root.dataset.activeLayout==="phone";
  const phone=usesPhoneLayout();
  root.dataset.activeLayout=phone?"phone":"existing";
  syncPhoneViewport();
  if(phone){
    displayPhonePane(phonePane());
    return;
  }
  el("chatPanel").hidden=false;
  if(wasPhone || !mobile.matches)nav(!mobile.matches);
  const panelPreference=displayPrefs().panel;
  panel(panelPreference==="open" || (panelPreference!=="closed" && !drawer.matches));
}
for(const tab of phoneTabs){
  tab.onclick=()=>{
    const next=tab.dataset.pane;
    const current=phonePane();
    if(next===current)return;
    if(next==="chat"){
      history.back();
      return;
    }
    history[current==="chat"?"pushState":"replaceState"]({phonePane:next},"");
    displayPhonePane(next);
  };
}
function updateSendKey(){
  const ctrl=displayPrefs().sendKey==="ctrl";
  el("sendKey").setAttribute("aria-checked",String(ctrl));
  el("sendKeyLabel").textContent=ctrl?"Ctrl + Enter 전송":"Enter 전송";
  el("keyHint").textContent=ctrl?"Ctrl + Enter 전송":"Shift + Enter 줄바꿈";
  el("send").setAttribute("aria-keyshortcuts",ctrl?"Control+Enter":"Enter");
}
el("sendKey").onclick=()=>{
  const profile=displayPrefs();
  profile.sendKey=profile.sendKey==="ctrl"?"enter":"ctrl";
  savePrefs();
  updateSendKey();
};
const fontScales=[87.5,100,125,156.25,200];
function fontSize(){
  const profile=displayPrefs();
  const olderSteps=[1,2,2,3,4];
  const preferred=profile.uiFontStep ?? olderSteps[profile.fontStep] ?? (profile.font==="large"?2:profile.font==="small"?0:1);
  const index=Number.isInteger(preferred)&&fontScales[preferred]?preferred:1;
  const scale=fontScales[index];
  const label=index===1?"기본 · 100%":Math.round(scale)+"%";
  el("fontSlider").value=index;
  el("fontSlider").setAttribute("aria-valuetext",label);
  el("fontSize").textContent=label;
  document.documentElement.style.setProperty("--ui-scale",String(scale/100));
  document.documentElement.toggleAttribute("data-large-text",scale>=156);
}
el("fontSlider").oninput=()=>{displayPrefs().uiFontStep=Number(el("fontSlider").value);savePrefs();fontSize();};
const sides=[["left","nav","leftGrip",1],["right","context","rightGrip",-1]];
function resizePanels(){
  const profile=displayPrefs();
  for(const [side,,grip] of sides){
    const available=Math.floor(innerWidth*.36);
    const value=Math.min(available,Math.max(180,profile[side+"Width"] ?? (side==="left"?248:300)));
    const style=document.documentElement.style;
    if(Number.isFinite(profile[side+"Width"]))style.setProperty("--"+side+"-width",value+"px");
    else style.removeProperty("--"+side+"-width");
    el(grip).setAttribute("aria-valuemin","180");
    el(grip).setAttribute("aria-valuemax",String(Math.max(180,available)));
    el(grip).setAttribute("aria-valuenow",String(value));
  }
}
for(const [side,region,grip,direction] of sides){
  const handle=el(grip);
  let drag;
  function change(value){
    displayPrefs()[side+"Width"]=Math.round(Math.min(innerWidth*.36,Math.max(180,value)));
    resizePanels();
  }
  handle.onpointerdown=event=>{
    if(event.button!==0)return;
    drag={id:event.pointerId,x:event.clientX,width:el(region).getBoundingClientRect().width};
    handle.setPointerCapture(event.pointerId);event.preventDefault();
  };
  handle.onpointermove=event=>{
    if(drag?.id===event.pointerId)change(drag.width+direction*(event.clientX-drag.x));
  };
  function stop(){if(drag){drag=null;savePrefs();}}
  handle.onpointerup=handle.onpointercancel=handle.onlostpointercapture=stop;
  handle.onkeydown=event=>{
    const step={ArrowLeft:-16,ArrowRight:16}[event.key];
    if(!step)return;
    event.preventDefault();change(el(region).getBoundingClientRect().width+step*direction);savePrefs();
  };
}
addEventListener("resize",resizePanels);
function applyPrefs(){
  const profile=displayPrefs();
  fontSize();
  resizePanels();
  updateSendKey();
  for(const [key,[,values]] of Object.entries(options)){
    const value=key==="layout"?prefs.layout:profile[key];
    const chosen=Object.hasOwn(values,value)?value:Object.keys(values)[0];
    document.documentElement.dataset[key]=chosen;
    el("opt-"+key).value=chosen;
  }
  el("activeProfile").textContent=profileLabel();
  el("fontProfile").textContent=profileLabel();
  el("opt-width").parentElement.hidden=usesPhoneLayout();
  el("opt-panel").parentElement.hidden=usesPhoneLayout();
  applyLayout();
}
for(const [key,[label,values]] of Object.entries(options)){
  const field=node("label",label), select=node("select");select.id="opt-"+key;
  for(const [value,name] of Object.entries(values))select.add(new Option(name,value));
  select.onchange=()=>{
    if(key==="layout")prefs.layout=select.value;
    else displayPrefs()[key]=select.value;
    savePrefs();
    applyPrefs();
  };
  field.append(select);el("options").append(field);
}
nav(!mobile.matches);applyPrefs();
mobile.addEventListener("change",()=>{
  if(!usesPhoneLayout())nav(!mobile.matches);
  applyPrefs();
});
drawer.addEventListener("change",applyLayout);
el("settings").onclick=()=>el("prefs").showModal();
el("reset").onclick=()=>{
  prefs.profiles[activeProfile()]={};
  savePrefs();
  applyPrefs();
};
el("panelToggle").onclick=()=>{if(mobile.matches)nav(false);panel(el("context").hidden);};
el("navToggle").onclick=()=>{if(mobile.matches)panel(false);nav(el("nav").hidden);};
document.addEventListener("keydown",event=>{
  if(event.defaultPrevented || event.key!=="Escape" || el("prefs").open || el("fontPopover").matches(":popover-open"))return;
  if(usesPhoneLayout()){
    if(phonePane()!=="chat")history.back();
    return;
  }
  if(mobile.matches)nav(false);
  if(drawer.matches)panel(false);
});
let model={bots:[],jobs:[],recent:[]},bot,chat,chats=[],generation=0,busy=false,ready=false,linked=[],lastMessages="",reading=0;
let activeRouteSearch,visit;
const drafts=new Map();
const maxAttachmentBytes=8*1024*1024;
let draftFiles=[];
function renderFiles(){
  const area=el("files");area.replaceChildren();
  for(const [index,file] of draftFiles.entries()){
    const chip=node("span",file.name,"file-chip"), remove=node("button","×");
    remove.type="button";remove.disabled=busy;remove.setAttribute("aria-label",file.name+" 빼기");
    remove.onclick=()=>{draftFiles.splice(index,1);changedDraft();};
    chip.append(remove);area.append(chip);
  }
  el("attach").disabled=!ready||busy;
}
function changedDraft(){
  const draft=drafts.get(route());
  if(draft)delete draft.request;
  persistDraft();enable();
}
el("attach").onclick=()=>el("filePicker").click();
el("filePicker").onchange=()=>{
  const selected=[...el("filePicker").files];el("filePicker").value="";
  const combined=draftFiles.concat(selected);
  if(combined.length>4 || combined.some(file=>file.size===0) ||
    combined.reduce((sum,file)=>sum+file.size,0)>maxAttachmentBytes){
    feedback("파일은 최대 4개, 합계 8MB까지 첨부할 수 있습니다.");return;
  }
  draftFiles=combined;feedback("");changedDraft();
};
async function encodeFile(file){
  const data=await new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(",")[1]);
    reader.onerror=()=>reject(new Error("파일을 읽지 못했습니다."));
    reader.readAsDataURL(file);
  });
  return {name:file.name,data};
}
const route=()=>JSON.stringify([bot,chat]);
const feedback=text=>{el("feedback").textContent=text;};
async function api(path,params,body){
  const url=new URL("/space/"+path,location.origin);
  for(const [k,v] of Object.entries(params ?? {}))url.searchParams.set(k,v);
  const response=await fetch(url,{cache:"no-store",...(body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{})});
  const data=await response.json();if(!response.ok){const error=Error(data.error || "다시 시도하세요.");error.status=response.status;throw error;}return data;
}
function persistDraft(){
  if(!chat)return;
  const d=drafts.get(route()) ?? {};drafts.set(route(),{...d,projectRef:el("draftProject").value,title:el("title").value,message:el("message").value,files:[...draftFiles]});
}
function enable(){
  el("draftProject").disabled=busy || !!pendingRequest();
  el("send").disabled=busy || !ready || (!el("message").value.trim()&&!draftFiles.length) || (chat==="new"&&!el("title").value.trim());
  renderFiles();
}
function restoreDraft(){
  const d=drafts.get(route());el("draftProject").value=d?.projectRef ?? "";el("title").value=d?.title ?? "";el("message").value=d?.message ?? "";draftFiles=[...(d?.files ?? [])];enable();
}
el("draftProject").onchange=changedDraft;
for(const id of ["title","message"])el(id).oninput=changedDraft;
el("message").addEventListener("keydown",event=>{
  if(event.key!=="Enter" || event.isComposing || event.keyCode===229 || event.shiftKey || event.altKey || event.metaKey)return;
  const matches=displayPrefs().sendKey==="ctrl"?event.ctrlKey:!event.ctrlKey;
  if(!matches)return;
  event.preventDefault();
  if(!event.repeat && !el("send").disabled)el("composer").requestSubmit();
});

let inspectedJob=null;
function rows(){
  const q=el("filter").value.trim().toLocaleLowerCase();
  const heading=model.bots.find(item=>item.id===bot)?.name ?? "봇";
  const matches=name=>name.toLocaleLowerCase().includes(q);
  const bots=el("bots");bots.replaceChildren();
  for(const item of model.bots.filter(item=>matches(item.name))){
    const b=node("button",undefined,"row");
    b.setAttribute("aria-current",String(bot===item.id));
    const avatar=node("span",undefined,"avatar avatar-"+item.avatar);
    avatar.setAttribute("aria-hidden","true");
    b.append(avatar,node("span",item.name));b.onclick=()=>open(item.id,null,true);bots.append(b);
  }
  el("botCount").textContent=String(bots.children.length);
  if(!bots.children.length)bots.append(node("p",q?"검색 결과가 없습니다.":"표시할 봇이 없습니다.","empty"));
  const parent=el("chats");
  const collapsed=new Set([...parent.querySelectorAll("details:not([open])")].map(g=>g.dataset.key));
  parent.replaceChildren();
  const groups=new Map();
  let count=0;
  for(const item of chats){
    const name=item.displayTitle ?? item.title;
    if(!matches(name))continue;
    const key=JSON.stringify([bot,item.projectId ?? null]);
    let group=groups.get(key);
    if(!group){
      group=node("details",undefined,"chat-group");group.dataset.key=key;
      group.open=Boolean(q) || !collapsed.has(key);
      group.append(node("summary",item.projectId ?? "프로젝트 미분류"));
      groups.set(key,group);
      if(item.projectId===model.projectId)parent.prepend(group);else parent.append(group);
    }
    const button=node("button",name,"row chat");
    button.setAttribute("aria-current",String(chat===item.id));
    button.onclick=()=>open(bot,item.id,true);group.append(button);count++;
  }
  el("chatListTitle").textContent=heading+"의 대화 ("+count+")";
  if(!count)parent.append(node("p",q?"검색 결과가 없습니다.":"대화가 없습니다.","empty"));
}
el("filter").oninput=rows;
function receipts(){
  const host=el("receipts");host.replaceChildren();
  for(const r of model.recent){const item=node("div",r.title,"receipt");item.append(node("small",({sent:"보냄",pending:"전송 중",unknown:"전달 여부 미확인"})[r.state] ?? "전달 여부 미확인"));host.append(item);}
  if(!model.recent.length)host.append(node("p","아직 보낸 요청이 없습니다.","empty"));
}
function jobDetail(){
  const job=model.jobs.find(j=>j.id===el("job").value), box=el("detail");box.replaceChildren();
  if(!job){box.append(node("p","표시할 업무가 없습니다.","empty"));return;}
  const related=linked.some(l=>l.goal===job.id&&l.revision===job.revision);
  box.append(node("p",related?"이 대화에 연결된 업무":"프로젝트 업무","job-scope"),node("h3",job.title,"job-title"),node("p",job.status+" · 판본 "+job.revision,"job-status"),
    node("h3","공식 보고 상태"),node("p",job.report || "공식 보고를 기다리고 있습니다.","note"),node("h3","원본·첨부"));
  for(const file of job.originals){const a=node("a",file.name);a.href=file.href;box.append(a);}
  if(!job.originals.length)box.append(node("p","보관된 원본이 없습니다.","note"));
}
function jobs(){
  const choice=inspectedJob;
  const previous=el("job").value;
  el("job").replaceChildren(...model.jobs.map(j=>new Option(j.title,j.id)));
  const related=model.jobs.find(j=>linked.some(l=>l.goal===j.id && l.revision===j.revision));
  el("job").disabled=!model.jobs.length;
  if(model.jobs.some(j=>j.id===choice))el("job").value=choice;
  else if(related)el("job").value=related.id;
  else if(model.jobs.some(j=>j.id===previous))el("job").value=previous;
  jobDetail();
}
el("job").onchange=()=>{inspectedJob=el("job").value;jobDetail();};
const clockFormat=new Intl.DateTimeFormat("ko-KR",{hour:"2-digit",minute:"2-digit",hour12:false});
const dateFormat=new Intl.DateTimeFormat("ko-KR",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
function updateClock(){
  const now=new Date();el("clock").dateTime=now.toISOString();el("clock").textContent=clockFormat.format(now);
}
updateClock();
setInterval(updateClock,1000);
function duration(ms) {
  if(ms<1000)return "1초 미만";
  const seconds=Math.floor(ms/1000);
  const parts=[];
  if(seconds>=3600)parts.push(Math.floor(seconds/3600)+"시간");
  if(seconds>=60)parts.push(Math.floor(seconds/60)%60+"분");
  parts.push(seconds%60+"초");
  return parts.join(" ");
}
function timeLabel(at,format=dateFormat){
  const time=node("time",format.format(at));time.dateTime=new Date(at).toISOString();return time;
}
function sessionDetails(data={}){
  el("modelLabel").textContent=data.model ?? "모델 미확인";
  el("effortLabel").textContent="Effort "+(data.effort ?? "미확인");
  const box=el("usage");box.replaceChildren();
  const active=(data.usage?.windows ?? []).filter(window=>window.reset>Date.now());
  if(data.usage?.limited)box.append(node("span","기본 사용 제한"));
  if(!active.length){if(!data.usage?.limited)box.textContent="잔여량 확인 불가";return;}
  for(const item of active){
    const period=item.minutes%1440===0?item.minutes/1440+"일":item.minutes%60===0?item.minutes/60+"시간":item.minutes+"분";
    const percent=Number(item.remaining.toFixed(1));
    const row=node("span",undefined,"quota");
    row.title="최근 측정 "+dateFormat.format(data.usage.observed)+" · 초기화 "+dateFormat.format(item.reset);
    const meter=node("progress");meter.max=100;meter.value=item.remaining;meter.setAttribute("aria-label",period+" 한도 잔여량");
    row.append(node("span",period+" 잔여 "+percent+"%"),meter);
    box.append(row);
  }
}
function copyButton(text) {
  const button=node("button",undefined,"copy-message");button.type="button";
  const icon=node("span",undefined,"copy-icon");icon.setAttribute("aria-hidden","true");button.append(icon);
  const setLabel=label=>{button.title=label;button.setAttribute("aria-label",label);};
  setLabel("메시지 복사");
  let reset;
  button.onclick=async()=>{
    clearTimeout(reset);
    try {await navigator.clipboard.writeText(text);button.dataset.state="copied";setLabel("복사됨");}
    catch {button.dataset.state="error";setLabel("복사 실패");}
    reset=setTimeout(()=>{delete button.dataset.state;setLabel("메시지 복사");},1800);
  };
  return button;
}
function renderMessages(data){
  const key=JSON.stringify(data.entries);
  if(key===lastMessages)return;
  const scroll=el("transcript"), atEnd=!lastMessages || scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<64;
  const host=el("messages");host.replaceChildren();lastMessages=key;
  if(data.limited)host.append(node("p","최근 기록 최대 100개를 표시합니다.","note"));
  for(const entry of data.entries){
    const row=node("article",undefined,"message "+entry.role);
    const bar=node("div",undefined,"message-meta");
    bar.append(node("strong",entry.role==="user"?"나":entry.role==="notice"?"알림":el("botName").textContent));
    if(Number.isFinite(entry.at))bar.append(timeLabel(entry.at));
    if(Number.isFinite(entry.durationMs))bar.append(node("span","응답 "+duration(entry.durationMs)));
    bar.append(copyButton(entry.text));
    row.append(bar,node("p",entry.text));host.append(row);
  }
  if(!data.entries.length)host.append(node("p","아직 메시지가 없습니다.","empty"));
  if(atEnd)scroll.scrollTop=scroll.scrollHeight;
}
let awaitingReplyUntil=0, pendingStarted=0;
function updateRunningTime(){
  el("runningTime").textContent=pendingStarted>0?duration(Math.max(0,Date.now()-pendingStarted)):"";
}
setInterval(updateRunningTime,1000);
function showActivity(active,label="답변 준비 중"){
  const indicator=el("typing");
  const scroll=el("transcript");
  const atEnd=scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<64;
  el("typingLabel").textContent=label;
  indicator.hidden=!active;
  if(!active)pendingStarted=0;
  updateRunningTime();
  if(active&&atEnd)scroll.scrollTop=scroll.scrollHeight;
}
async function thread(epoch){
  const ticket=++reading, data=await api("thread",{bot,chat});
  if(epoch!==generation||ticket!==reading)return;
  sessionDetails(data);
  const changed=lastMessages!==JSON.stringify(data.entries);
  if(changed && data.entries.at(-1)?.role==="assistant")awaitingReplyUntil=0;
  renderMessages(data);
  pendingStarted=data.state==="working" && Number.isFinite(data.startedAt)?data.startedAt:0;
  showActivity(data.state==="working" || Date.now()<awaitingReplyUntil,
    data.state==="working"?"작업 중":"답변 준비 중");
  if(JSON.stringify(linked)!==JSON.stringify(data.linked)){linked=data.linked;jobs();}
}
const lastChatKey=()=>JSON.stringify(["a1.lastProjectChat",model.projectId,bot]);
function preferredChat(list){
  let last;
  try{last=localStorage.getItem(lastChatKey());}catch{}
  const project=list.filter(item=>item.projectId);
  return project.find(item=>item.id===last)?.id ?? project[0]?.id ?? list[0]?.id ?? "new";
}
const pendingKey=()=>JSON.stringify(["a1.newChat",model.projectId,bot]);
const pendingByBot=new Map();
function pendingRequest(){
  try{return sessionStorage.getItem(pendingKey()) ?? pendingByBot.get(pendingKey());}
  catch{return pendingByBot.get(pendingKey());}
}
function rememberPending(id){
  const key=pendingKey();
  if(id)pendingByBot.set(key,id);else pendingByBot.delete(key);
  try{if(id)sessionStorage.setItem(key,id);else sessionStorage.removeItem(key);}catch{}
}
function renameQueue(){
  try{return JSON.parse(sessionStorage.getItem("a1.renames") || "[]");}catch{return [];}
}
function trackRename(id,needed){
  const queue=renameQueue().filter(entry=>entry.id!==id);
  if(needed)queue.push({project:model.projectId,bot,id});
  try{sessionStorage.setItem("a1.renames",JSON.stringify(queue));}catch{}
}
async function retryNaming(){
  const entry=renameQueue().find(item=>item.project===model.projectId && item.bot===bot);
  if(!entry)return;
  const epoch=generation;
  const result=await api("send-status",{bot,id:entry.id},{});
  if(epoch!==generation || result.renamePending)return;
  trackRename(entry.id,false);
  const list=await api("chats",{bot});
  if(epoch===generation){chats=list;rows();const selected=list.find(c=>c.id===chat);
    if(selected)el("threadTitle").textContent=selected.displayTitle ?? selected.title;}
}
async function resolvePending(epoch){
  const id=pendingRequest();
  if(!id || busy || chat!=="new")return;
  let result;
  try{result=await api("send-status",{bot,id},{});}catch(error){if(error.status===404)return;throw error;}
  if(epoch!==generation || busy || pendingRequest()!==id)return;
  if(result.chatId && ["sent","duplicate"].includes(result.state)){
    const target=bot;
    const list=await api("chats",{bot:target});
    if(epoch!==generation || busy || !list.some(c=>c.id===result.chatId))return;
    trackRename(id,result.renamePending);rememberPending(null);
    await open(target,result.chatId,false);
  }else feedback("첫 메시지의 전달 기록을 확인하고 있습니다.");
}
async function open(nextBot,nextChat,push){
  if(busy)return;
  if(push && usesPhoneLayout() && nextBot===bot && nextChat===chat && ready){
    if(phonePane()!=="chat")history.back();
    return;
  }
  if(nextBot!==bot || nextChat!==chat)inspectedJob=null;
  persistDraft();visit=crypto.randomUUID();const epoch=++generation;bot=nextBot;chat=null;ready=false;draftFiles=[];enable();
  chats=[];linked=[];lastMessages="";el("messages").replaceChildren();el("message").value="";el("title").value="";jobs();
  const name=model.bots.find(b=>b.id===bot)?.name ?? "Orca";el("botName").textContent=name;el("threadTitle").textContent="대화 불러오는 중";
  awaitingReplyUntil=0;showActivity(false);rows();feedback("");
  try {
    const list=await api("chats",{bot});if(epoch!==generation)return;
    chats=list;chat=nextChat ?? (pendingRequest() ? "new" : preferredChat(list));
    const selected=list.find(c=>c.id===chat);
    if(chat!=="new"&&!selected)throw Error("이 대화를 열 수 없습니다. 목록에서 다시 선택하세요.");
    if(selected?.projectId){
      try{localStorage.setItem(lastChatKey(),chat);}catch{}
    }
    const url=new URL(location.href);url.search=new URLSearchParams({bot,chat});url.hash="";
    const phone=usesPhoneLayout();
    const fromPhonePane=phone && phonePane()!=="chat";
    history[push && !fromPhonePane?"pushState":"replaceState"](push?null:history.state,"",url);
    activeRouteSearch=url.search;
    el("threadTitle").textContent=selected?.displayTitle ?? selected?.title ?? "새 대화";el("titleLabel").hidden=chat!=="new";
    const refs=model.projectRefs ?? [];
    el("projectLabel").hidden=chat!=="new" || !refs.length;
    el("draftProject").replaceChildren(new Option(model.projectId,""),...refs.map(ref=>new Option(ref,ref)));
    sessionDetails();
    rows();
    if(phone){
      displayPhonePane(phonePane());
      if(push && fromPhonePane)el("threadTitle").focus({preventScroll:true});
    }else if(mobile.matches)nav(false);
    if(chat==="new")el("messages").append(node("p","제목과 첫 메시지를 입력하세요.","empty"));
    else await thread(epoch);
    if(epoch===generation){
      ready=true;restoreDraft();
      if(chat==="new" && pendingRequest())await resolvePending(epoch);
    }
  }catch(e){if(epoch===generation){el("threadTitle").textContent="대화 확인 필요";feedback(e.message);rows();}}
}
el("newChat").onclick=()=>open(bot,"new",true);
function renderVersions(versions){
  const label=version=>version?.split("+")[0] ?? "미확인";
  const coreLabel=identity=>identity?.build && !identity.version ? "버전 미확인 (판본 확인)" : label(identity?.version);
  el("orcaVersion").textContent=label(versions?.orca);
  const core=versions?.core;
  el("coreVersion").textContent=[
    "실행 "+coreLabel(core?.running),"설치판 "+coreLabel(core?.installed),core?.buildsDiffer && "실행판과 설치판이 다름",
  ].filter(Boolean).join(" · ");
  const dashboard=versions?.dashboard;
  el("dashboardVersion").textContent=dashboard?.buildsDiffer
    ? [label(dashboard?.version),"선택 기록 "+label(dashboard.installed?.version),"실행판과 선택 기록이 다름"].join(" · ") : label(dashboard?.version);
}
let versionCheck=0;
async function refreshVersions(){
  const button=el("refreshVersions");
  if(button.getAttribute("aria-disabled")==="true")return;
  ++versionCheck;
  button.setAttribute("aria-disabled","true");
  el("versionCheck").textContent="버전 확인 중";
  try{
    renderVersions(await api("versions"));
    el("versionCheck").textContent="버전 확인 완료 · 최신 여부 미확인";
  }catch{
    el("versionCheck").textContent="버전 확인 실패 · 이전 표시 · 최신 여부 미확인";
  }finally{button.removeAttribute("aria-disabled");}
}
el("refreshVersions").onclick=refreshVersions;
async function start(){
  const versionAtStart=versionCheck;
  try{
    try {model=await api("index");}
    catch(error) {
      if(versionAtStart===versionCheck)await refreshVersions();
      throw error;
    }
    if(versionAtStart===versionCheck)renderVersions(model.versions);
    receipts();jobs();
    const params=new URLSearchParams(location.search);
    const target=params.get("bot") ?? model.secretary;
    if(!model.bots.some(b=>b.id===target))throw Error("봇을 목록에서 선택하세요.");
    await open(target,params.get("chat"),false);
  }catch(e){rows();feedback(e.message);}
}
addEventListener("popstate",()=>{
  if(usesPhoneLayout()){
    const pane=phonePane();
    const panelHadFocus=document.activeElement.closest("#nav,#context");
    displayPhonePane(pane);
    if(pane==="chat" && panelHadFocus)el("threadTitle").focus({preventScroll:true});
  }
  if(!busy && location.search!==activeRouteSearch)start();
});
el("composer").onsubmit=async e=>{
  e.preventDefault();if(el("send").disabled)return;
  const key=route(),draft=drafts.get(key) ?? {},id=(chat==="new" && pendingRequest()) || draft.request || crypto.randomUUID();
  drafts.set(key,{...draft,request:id});busy=true;enable();el("title").readOnly=el("message").readOnly=true;feedback("");showActivity(true,"보내는 중");
  try{
    const title=chat==="new"?el("title").value.trim():"대화 이어쓰기";
    const attachments=await Promise.all(draftFiles.map(encodeFile));
    if(chat==="new")rememberPending(id);
    const result=await api("send",{bot,chat},{id,title,message:el("message").value,attachments,visit,...(chat==="new" && el("draftProject").value ? {projectRef:el("draftProject").value} : {})});
    if(!["sent","duplicate"].includes(result.state)){showActivity(false);feedback("전달 여부를 확인할 수 없습니다. 초안을 보관했어요.");return;}
    drafts.delete(key);draftFiles=[];el("message").value="";el("title").value="";awaitingReplyUntil=Date.now()+15000;feedback("");
    model=await api("index");receipts();jobs();
    if(chat==="new"){
      const refreshed=await api("chats",{bot});
      const match=refreshed.find(c=>c.id===result.chatId);
      chats=refreshed;rows();
      if(match){trackRename(id,result.renamePending);rememberPending(null);busy=false;await open(bot,match.id,true);}else{showActivity(false);feedback("보냈습니다. 새 대화가 목록에 나타날 때까지 잠시 기다려 주세요.");}
    }else await thread(generation);
  }catch(e){if(chat==="new" && [400,403,404,413,415].includes(e.status))rememberPending(null);showActivity(false);feedback(e.message);}
  finally{busy=false;el("title").readOnly=el("message").readOnly=false;enable();}
};
let polling=false;
setInterval(async()=>{
  if(document.hidden || polling || busy || !ready || (chat==="new" && !pendingRequest()))return;
  polling=true;const epoch=generation;
  try{if(chat==="new")await resolvePending(epoch);else{await retryNaming();await thread(epoch);}}catch{if(epoch===generation)feedback("대화 상태를 확인할 수 없습니다.");}
  finally{polling=false;}
},7000);
// 아이템 대시보드가 같은 주소에서 열리는 PC에서만 가는 단추를 보인다.
fetch("/agent-one-i02/items",{method:"HEAD"}).then(reply=>{el("itemsLink").hidden=!reply.ok;}).catch(()=>{});
start();
