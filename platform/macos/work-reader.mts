import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId, PrincipalId } from "../../contracts/draft.mts";
import type { ArchiveRequest } from "../../contracts/archive-v1.mts";
import type { SourceLocator, ViewerCaller } from "../../packages/viewer/original-viewer.mts";

type Authenticate = (request: Request) => Promise<ViewerCaller | null>;
const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function tailscaleViewerIdentity(config: {
  viewer?: { login?: string }; ownerId: OwnerId; projectId: string; producerId: PrincipalId;
}) {
  const login = config.viewer?.login?.trim().toLowerCase();
  if (!login) throw new Error("Configure the owner's Tailscale login");
  return async (request: Request): Promise<ViewerCaller | null> =>
    request.headers.get("tailscale-user-login")?.toLowerCase() === login
      ? { ownerId: config.ownerId, projectId: config.projectId, principalId: config.producerId }
      : null;
}

type WorkSummary = {
  id: string;
  title: string;
  revision: number;
  status: string;
  report: string | null;
  originals: { name: string; href: string }[];
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/gu, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);

const dashboardStyle = `
  :root{color-scheme:light dark;font-family:system-ui,sans-serif;--surface:light-dark(#fff,#171f29);
    --background:light-dark(#f3f7f8,#101820);--line:light-dark(#d9e3e7,#394953);
    --ink:light-dark(#162931,#edf4f7);--subtle:light-dark(#4d616b,#b0c3ce);
    --accent:light-dark(#11634d,#9ee5cc);--selected:light-dark(#e6f4ef,#233e3a)}
  *{box-sizing:border-box}body{background:var(--background);color:var(--ink);margin:0}
  main{max-width:1080px;margin:auto;padding:clamp(.75rem,3vw,2rem)}
  header{display:flex;justify-content:space-between;align-items:baseline;gap:.5rem;flex-wrap:wrap}
  h1{font-size:1.45rem;margin:.3rem 0 1rem}h2{font-size:1.15rem;margin:0}h3{font-size:1rem}
  p{line-height:1.6}.secondary,small{color:var(--subtle)}
  .layout{display:grid;grid-template-columns:minmax(220px,1fr) minmax(0,2fr);gap:1rem}
  nav,article{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:1rem;
    min-width:0;overflow-wrap:anywhere}
  ul{list-style:none;margin:.65rem 0;padding:0}
  nav a,.files a{display:block;min-height:44px;padding:.65rem;border-radius:7px;color:var(--accent)}
  nav a{text-decoration:none;color:var(--ink)}nav a small{display:block;margin-top:.2rem}
  nav a[aria-current]{background:var(--selected)}a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .section{border-top:1px solid var(--line);margin-top:1rem}.status{color:var(--accent)}
  .workspace-title{font-size:clamp(1.55rem,4vw,2.25rem);font-family:"Instrument Sans",system-ui,sans-serif}
  .compose,.requests{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:1rem;
    margin-bottom:1rem;min-width:0}
  .compose{border-inline-start:4px solid var(--accent)}
  .compose form{display:grid;gap:.65rem;margin-top:.8rem}
  .compose label{display:grid;gap:.25rem}
  input,textarea,button{font:inherit;min-height:44px}
  input,textarea{width:100%;padding:.6rem .7rem;border:1px solid var(--line);border-radius:7px;
    background:var(--background);color:var(--ink);font-size:1rem}
  textarea{resize:vertical;min-height:6rem}
  button{justify-self:start;border:0;border-radius:7px;padding:.55rem .9rem;background:var(--accent);
    color:var(--surface);font-weight:650;cursor:pointer}
  :is(input,textarea,button):focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .requests{margin-top:1rem}.requests li{padding:.6rem 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
  .requests small{display:block}.requests [aria-current]{background:var(--selected)}
  .jump{color:var(--accent);padding:.55rem 0}
  @media(max-width:650px){.layout{grid-template-columns:minmax(0,1fr)} .compose button{width:100%}}
`;

export function createWorkDashboard(
  authenticate: Authenticate, listWork: (caller: ViewerCaller) => WorkSummary[], entry = "/",
  intake?: { recent(): {id:string;title:string;created:string;state:string}[] },
) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.pathname !== "/") return new Response(null, { status: 404, headers });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
    }
    const caller = await authenticate(request);
    if (!caller) return new Response(null, { status: 401, headers });
    const jobs = listWork(caller);
    const selected = jobs.find(job => job.id === url.searchParams.get("goal")) ?? jobs[0];
    const items = jobs.map(job => `<li><a ${job === selected ? 'aria-current="page" ' : ""}href="${entry}?goal=${encodeURIComponent(job.id)}#work-detail">${escapeHtml(job.title)}<small>${escapeHtml(job.status)} · 판본 ${job.revision}</small></a></li>`).join("");
    const detail = selected
      ? `<header><h2>${escapeHtml(selected.title)}</h2><span class="status">${escapeHtml(selected.status)}</span></header>
        <section class="section"><h3>최신 공식 보고</h3><p>${selected.report ? escapeHtml(selected.report) : "현재 판본의 공식 보고를 기다리는 중입니다."}</p></section>
        <section class="section"><h3>원본·첨부</h3>${selected.originals.length
          ? '<ul class="files">' + selected.originals.map(file => `<li><a href="${escapeHtml(file.href)}">${escapeHtml(file.name)}</a></li>`).join("") + "</ul>"
          : "<p>열 수 있는 보관 원본이 없습니다.</p>"}</section>`
      : "<h2>표시할 업무가 없습니다</h2>";
    const compose = intake ? `<section class="compose" aria-labelledby="compose-title"><h2 id="compose-title">운영비서에게 요청</h2>
      <p class="secondary">보내면 Orca 운영비서에 새 대화가 열립니다.</p>
      <form method="post" action="/requests"><input type="hidden" name="id" value="${randomUUID()}">
        <label>제목<input name="title" maxlength="80" required placeholder="예시  월간 보고서 검토"></label>
        <label>요청 내용<textarea name="message" maxlength="3000" required placeholder="할 일과 완료 기준을 적어주세요."></textarea></label>
        <button type="submit">Orca 운영비서에게 보내기</button>
      </form></section>` : "";
    const recent = intake?.recent() ?? [];
    const requestId = url.searchParams.get("request");
    const requests = recent.length ? `<section id="requests" class="requests"><h2>최근 보낸 요청</h2><ul>${recent.map(row=>
      `<li ${row.id===requestId ? 'aria-current="true"' : ""}>${escapeHtml(row.title)}<small>${row.state==="sent" ? "Orca 접수 확인" : "전달 확인 필요 · Orca에서 제목 확인"} · <time datetime="${escapeHtml(row.created)}">${escapeHtml(row.created.replace("T"," ").slice(0,16))} UTC</time></small></li>`).join("")}</ul></section>` : "";
    const body = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Agent-One 업무 뷰어</title><style>${dashboardStyle}</style></head><body><main>
      <header><h1 class="workspace-title">Agent-One ${intake ? "업무 대시보드" : "업무 뷰어"}</h1><a class="jump" href="#work-status">업무 목록으로</a></header>
      ${compose}
      <div class="layout"><nav id="work-status" aria-label="업무 목록"><h2>업무 상태</h2><ul>${items}</ul></nav><article id="work-detail">${detail}</article></div>${requests}
      </main></body></html>`;
    return new Response(request.method === "HEAD" ? null : body, { headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action " + (intake ? "'self'" : "'none'"),
    } });
  };
}

export function listViewerWork(db: DatabaseSync, actor: ViewerCaller, scope: string,
config: { ownerId: string; projectId: string; producerId: string },
originalLink: (locator: SourceLocator) => string,
): WorkSummary[] {
  const { ownerId, projectId, producerId } = config;
  if (actor.ownerId!==ownerId || actor.projectId!==projectId || actor.principalId!==producerId) return [];
  const goals=db.prepare(`SELECT g.goal,g.revision,g.value,e.revoked,e.receipt,e.request,r.state AS delivery,a.report,
      EXISTS (SELECT 1 FROM runtime_assignment j WHERE j.scope=? AND j.goal=g.goal AND j.revision=g.revision
        AND j.message IS NOT NULL) AS assigned
    FROM core_goal g
    LEFT JOIN runtime_editions e ON e.scope=? AND e.goal=g.goal AND e.revision=g.revision
    LEFT JOIN core_candidate c ON c.owner=g.owner AND c.project=g.project AND c.goal=g.goal AND c.revision=g.revision
      AND c.hash=json_extract(e.request,'$.manifest.candidateSha256')
    LEFT JOIN core_acceptance a ON a.candidate=c.sequence
    LEFT JOIN core_report_outbox r ON r.candidate=c.sequence
    WHERE g.owner=? AND g.project=?
      AND NOT EXISTS (SELECT 1 FROM core_goal newer WHERE newer.owner=g.owner AND newer.project=g.project
        AND newer.goal=g.goal AND newer.revision>g.revision)
    ORDER BY (r.state='verified') DESC,c.sequence DESC,g.rowid DESC LIMIT 50`).all(scope,scope,ownerId,projectId);
  return goals.map(g=>{
    const accepted=!g.revoked && g.delivery==="verified" && Boolean(g.receipt);
    const manifest: ArchiveRequest["manifest"] | undefined = accepted ? JSON.parse(String(g.request)).manifest : undefined;
    const title=JSON.parse(String(g.value)).objective;
    const status=g.revoked ? "보관 철회" : accepted ? "완료" : g.delivery ? "보고 확인 대기"
      : g.receipt ? "보관 완료 · 수락 대기" : g.assigned ? "배정됨" : "접수됨";
    return {id:String(g.goal),title,revision:Number(g.revision),status,report:manifest && g.report
      ? "필수 검수 통과 · NAS 보관 · 공식 보고 확인" : null,
      originals:manifest ? manifest.files.map(({path})=>({name:path,href:originalLink({sourceId:manifest.goalId,
        revision:manifest.revision,manifestSha256:manifest.manifestSha256,file:path})})) : []};
  });
}
