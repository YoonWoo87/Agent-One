// All chat IDs are resolved against the bot's current Orca directory before use.
import { chatIdentifier, matchesWebSubject, readAttachments, requestIdentifier, visibleWebQuestion, webIntroduction } from "./work-intake.mjs";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
const assets = new Map([
  ["/", ["index.html", "text/html"]], ["/space.css", ["space.css","text/css"]], ["/space.js", ["space.js","text/javascript"]],
  ["/bot-avatars.png", ["bot-avatars.png","image/png"]],
  ["/app.webmanifest", ["app.webmanifest","application/manifest+json"]],
  ["/app-icon-192.png", ["app-icon-192.png","image/png"]],
  ["/app-icon-512.png", ["app-icon-512.png","image/png"]],
].map(([path,[name,type]])=>[path,{body:readFileSync(new URL("../../packages/viewer/workspace/"+name,import.meta.url)),type}]));
const headers = {"cache-control":"private, no-store","referrer-policy":"no-referrer","x-content-type-options":"nosniff",
  "content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"};
function json(value,status=200) { return Response.json(value,{status,headers}); }
const problem=(message,status)=>json({error:message},status);

export function loadWorkspaceRoles(runtimeConfigPath,config) {
  const allowed = new Set([config.secretaryBot,...config.workspaceBots ?? []]);
  let profiles = config.roleProfiles;
  if (!Array.isArray(profiles) || !profiles.length) {
    // Windows supplies roles from its ACL-protected core configuration.
    if (process.platform==="win32") return [];
    try {
      if (realpathSync(runtimeConfigPath) !== runtimeConfigPath) return [];
      const fd = openSync(runtimeConfigPath,constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 1024 * 1024) return [];
        const runtime = JSON.parse(readFileSync(fd,"utf8"));
        if (runtime.ownerId !== config.ownerId || runtime.projectId !== config.projectId || runtime.libraryId !== config.libraryId) return [];
        profiles = runtime.roleProfiles;
      } finally { closeSync(fd); }
    } catch { return []; }
  }
  if (!Array.isArray(profiles)) return [];
  return profiles.filter(binding=>binding?.ownerId===config.ownerId && allowed.has(binding.botId)
    && typeof binding.roleId==="string" && /^[a-z_]{2,40}$/u.test(binding.roleId))
    .map(({botId,roleId})=>({botId,roleId}));
}

function visibleMessages(entries, marks=[]) {
  const counts=new Map();
  const keys=entries.map(e=>JSON.stringify([e.role,e.text?.trim?.()]));
  for(const key of keys)counts.set(key,(counts.get(key) ?? 0)+1);
  function timing(role,text) {
    if(counts.get(JSON.stringify([role,text.trim()]))!==1)return {};
    const matches=marks.filter(mark=>mark.role===role && mark.text?.trim()===text.trim());
    if(matches.length!==1)return {};
    const {at,durationMs}=matches[0];
    return {
      ...(Number.isFinite(at)&&at>0?{at}:{}),
      ...(role==="assistant"&&Number.isFinite(durationMs)&&durationMs>=0?{durationMs}:{}),
    };
  }
  const messages = [];
  let internalTurn = false;
  for (const {kind,role,text} of entries) {
    if (kind !== "message" || typeof text !== "string") continue;
    if (role === "user") {
      const envelope = text.match(/^─+ From: ([^\n]*) ─+\r?\nSubject: ([^\n]*)\r?\n([\s\S]*)/u);
      internalTurn = Boolean(envelope);
      if (!envelope) {
        messages.push({role,text:visibleWebQuestion(text),...timing(role,text)});
      } else if (envelope[2].startsWith("[Agent-One 웹] ") || envelope[3].trimStart().startsWith(webIntroduction)) {
        const body = envelope[3].replace(/\r?\n─{60}\s*$/u,"")
          .replace(/\r?\n\[Reply: [^\n]* orchestration reply --id msg_[a-z0-9]+[^\n]*\]\s*$/iu,"")
          .replace(/\r?\n\[Payload: [^\n]*\]\s*$/u,"").trim();
        messages.push({role,...timing(role,text),text:visibleWebQuestion(body)});
      } else if (envelope[1].startsWith("ORCA:ITEMS (orca:items)")) {
        const answers = [...envelope[3].matchAll(/(?:^|\n)<<<\r?\n([\s\S]*?)\r?\n>>>/gu)];
        for (const [,answer] of answers) messages.push({role:"notice",text:answer,...timing(role,text)});
      }
    } else if (role === "assistant") {
      if (text.trim() !== "NO_REPLY") messages.push({role,text,...timing(role,text)});
      else if (!internalTurn) messages.push({role:"notice",text:"봇이 답변을 남기지 않았습니다."});
    }
  }
  return messages;
}

export function createWorkspace({authenticate,intake,origin,config,call,jobs,linked,metadata,versions,projectRefs=()=>[],runtimeProject=()=>undefined,ownsRuntimeChat=()=>false}) {
  const directory=new Set([config.secretaryBot,...config.workspaceBots ?? []]);
  const roles=new Map((config.workspaceRoles ?? loadWorkspaceRoles(undefined,config))
    .map(binding=>[binding.botId,binding.roleId]));
  roles.set(config.secretaryBot,"secretary");
  const avatars=new Map([...directory].map((id,index)=>[id,index%8]));
  async function read(args) {
    const response=await call([...args,"--environment","local","--json"]);
    if (!response?.ok || !response.result) throw Error("Orca unavailable");
    return response.result;
  }
  async function chats(bot) {
    const data=await read(["bot","chats","--bot",bot]);
    return data.chats.filter(c=>chatIdentifier.test(c.id) && !c.closed).map(c=>{
      const tracked=intake.projectChat(bot,c.id);
      const displayTitle=tracked?.renamed===0 && matchesWebSubject(c.title,tracked.subject) ? tracked.desired :
        c.title?.replace(/^\[Agent-One 웹\] (.*) · [a-f0-9]{8}$/u,"$1") || "홈";
      const projectRef=runtimeProject(bot,c.id) ?? tracked?.projectRef;
      return {id:c.id,title:c.title || "홈",displayTitle,home:!!c.home,
        ...(projectRef ? {projectId:projectRef,projectRef} : (tracked || ownsRuntimeChat(bot,c.id)) ? {projectId:config.projectId} : {})};
    });
  }
  return async function handle(request,readBody) {
    const url=new URL(request.url), path=url.pathname;
    if (!assets.has(path) && !path.startsWith("/space/")) return;
    const actor=await authenticate(request);
    if (url.origin!==origin || !actor) return problem("접속 권한을 확인하세요.",403);
    const asset=assets.get(path);
    if (asset && ["GET","HEAD"].includes(request.method))
      return new Response(request.method==="HEAD"?null:asset.body,{headers:{...headers,"content-type":asset.type.startsWith("text/")?asset.type+"; charset=utf-8":asset.type}});
    const post=path==="/space/send" || path==="/space/send-status";
    if (request.method!==(post?"POST":"GET")) return problem("지원하지 않는 요청입니다.",405);
    if (post && (request.headers.get("origin")!==origin || request.headers.get("sec-fetch-site")==="cross-site"))
      return problem("대시보드를 다시 열어 주세요.",403);
    try {
      if (path==="/space/versions") return json(await versions?.() ?? {});
      if (path==="/space/index") {
        const [{bots},observedVersions]=await Promise.all([read(["bot","list"]),versions?.()]);
        return json({versions:observedVersions,projectRefs:projectRefs(),projectId:config.projectId,secretary:config.secretaryBot,
          bots:bots.filter(b=>directory.has(b.id)).map(b=>({id:b.id,name:b.name,avatar:avatars.get(b.id),paused:!!b.paused,roleId:roles.get(b.id) ?? null})),
          jobs:jobs(actor),recent:intake.recent().map(({id,title,state})=>({id,title,state}))});
      }
      if (!["/space/chats","/space/thread","/space/send","/space/send-status"].includes(path)) return problem("페이지를 찾을 수 없습니다.",404);
      const bot=url.searchParams.get("bot"), chat=url.searchParams.get("chat");
      if (!directory.has(bot)) return problem("등록된 봇을 선택하세요.",404);
      if (path==="/space/send-status") {
        const id=url.searchParams.get("id");
        if (!requestIdentifier.test(id)) return problem("요청 번호를 확인하세요.",400);
        const status=await intake.status(id,bot);
        return status?json(status):problem("요청을 찾을 수 없습니다.",404);
      }
      const list=post && chat==="new" ? [] : await chats(bot);
      if (path==="/space/chats") return json(list);
      const selected=list.find(item=>item.id===chat);
      if (!(post && chat==="new") && !selected) return problem("대화를 다시 선택하세요.",404);
      if (!post) {
        const history=await read(["agent","read","--id","orca_session_id:"+chat,"--limit","100"]);
        if (history.orcaSessionId!==chat || !Array.isArray(history.entries)) throw Error("Unverified transcript");
        let info;
        try { info=await metadata?.read(chat); } catch { /* Chat history can still be read if metadata is unavailable. */ }
        return json({entries:visibleMessages(history.entries,info?.marks),limited:!!history.limited,state:history.state,
          linked:linked(bot,chat),model:info?.model,effort:info?.effort,usage:info?.usage,startedAt:info?.startedAt});
      }
      if(request.headers.get("content-type")?.split(";")[0]!=="application/json") return problem("입력 형식을 확인하세요.",415);
      const body=await readBody();
      if (body===undefined) return problem("입력이 너무 깁니다.",413);
      let form;
      try { form=JSON.parse(body); } catch { return problem("입력을 확인하세요.",400); }
      const {id,title,message,visit}=form ?? {};
      const files=readAttachments(form?.attachments);
      if (Object.hasOwn(form ?? {}, "model")) return problem("이 대화의 모델은 봇 설정을 따릅니다.",400);
      if (typeof id!=="string" || !requestIdentifier.test(id) ||
        typeof title!=="string" || !title.trim() || !title.isWellFormed() || title.length>80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) ||
        typeof message!=="string" || !files || (!message.trim() && !files.length) || message.length>3000 || message.includes("\0") ||
        (visit!==undefined && (typeof visit!=="string" || !requestIdentifier.test(visit)))) return problem("제목과 내용을 확인하세요.",400);
      const projectRef=chat==="new" ? form.projectRef : selected?.projectRef;
      if(chat==="new" && projectRef!==undefined && !projectRefs().includes(projectRef))
        return problem("등록된 프로젝트를 선택하세요.",400);
      const result=await intake.send(id,title,message,{bot,chat,visit,roleId:roles.get(bot),projectOwned:!!selected?.projectId,projectRef},files);
      return result.state==="conflict"?problem("이미 다른 내용으로 보낸 요청입니다.",409):json(result);
    } catch {return problem("대화에 연결하지 못했습니다. 잠시 후 다시 시도하세요.",503);}
  };
}
