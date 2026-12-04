// All chat IDs are resolved against the bot's current Orca directory before use.
import { readAttachments } from "./work-intake.mjs";
import { readFileSync } from "node:fs";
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
const identifier = /^[a-z0-9-]{12,128}$/i;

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
        messages.push({role,text,...timing(role,text)});
      } else if (envelope[2].startsWith("[Agent-One 웹] ")) {
        const body = envelope[3].split(/\r?\n(?:\[Payload:|─{4,})/u,1)[0].trim();
        messages.push({role,...timing(role,text),text:body.replace(/^사용자가 웹에서 시작한 새 대화입니다\.[^\n]*\n\n/u,"")});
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

export function createWorkspace({authenticate,intake,origin,config,call,jobs,linked,metadata,versions}) {
  const directory=new Set([config.secretaryBot,...config.workspaceBots ?? []]);
  const avatars=new Map([...directory].map((id,index)=>[id,index%8]));
  async function read(args) {
    const response=await call([...args,"--environment","local","--json"]);
    if (!response?.ok || !response.result) throw Error("Orca unavailable");
    return response.result;
  }
  async function chats(bot) {
    const data=await read(["bot","chats","--bot",bot]);
    return data.chats.filter(c=>identifier.test(c.id) && !c.closed).map(c=>({id:c.id,title:c.title || "홈",displayTitle:c.title?.replace(/^\[Agent-One 웹\] (.*) · [a-f0-9]{8}$/u,"$1") || "홈",home:!!c.home}));
  }
  return async function handle(request,readBody) {
    const url=new URL(request.url), path=url.pathname;
    if (!assets.has(path) && !path.startsWith("/space/")) return;
    const actor=await authenticate(request);
    if (url.origin!==origin || !actor) return problem("접속 권한을 확인하세요.",403);
    const asset=assets.get(path);
    if (asset && ["GET","HEAD"].includes(request.method))
      return new Response(request.method==="HEAD"?null:asset.body,{headers:{...headers,"content-type":asset.type.startsWith("text/")?asset.type+"; charset=utf-8":asset.type}});
    const post=path==="/space/send";
    if (request.method!==(post?"POST":"GET")) return problem("지원하지 않는 요청입니다.",405);
    if (post && (request.headers.get("origin")!==origin || request.headers.get("sec-fetch-site")==="cross-site"))
      return problem("대시보드를 다시 열어 주세요.",403);
    try {
      if (path==="/space/index") {
        const {bots}=await read(["bot","list"]);
        return json({versions:versions?.(),secretary:config.secretaryBot,bots:bots.filter(b=>directory.has(b.id)).map(b=>({id:b.id,name:b.name,avatar:avatars.get(b.id),paused:!!b.paused})),
          jobs:jobs(actor),recent:intake.recent().map(({id,title,state})=>({id,title,state}))});
      }
      if (!["/space/chats","/space/thread","/space/send"].includes(path)) return problem("페이지를 찾을 수 없습니다.",404);
      const bot=url.searchParams.get("bot"), chat=url.searchParams.get("chat");
      if (!directory.has(bot)) return problem("등록된 봇을 선택하세요.",404);
      const list=await chats(bot);
      if (path==="/space/chats") return json(list);
      if (!(post && chat==="new") && !list.some(c=>c.id===chat)) return problem("대화를 다시 선택하세요.",404);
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
      const {id,title,message}=form ?? {};
      const files=readAttachments(form?.attachments);
      if (Object.hasOwn(form ?? {}, "model")) return problem("이 대화의 모델은 봇 설정을 따릅니다.",400);
      if (typeof id!=="string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
        typeof title!=="string" || !title.trim() || title.length>80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) ||
        typeof message!=="string" || !files || (!message.trim() && !files.length) || message.length>3000 || message.includes("\0")) return problem("제목과 내용을 확인하세요.",400);
      const state=await intake.send(id,title,message,{bot,chat},files);
      return state==="conflict"?problem("이미 다른 내용으로 보낸 요청입니다.",409):json({state});
    } catch {return problem("대화에 연결하지 못했습니다. 잠시 후 다시 시도하세요.",503);}
  };
}
