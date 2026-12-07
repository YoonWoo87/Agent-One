// Serve the work dashboard from a read-only connection to the active runtime database.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWorkIntake, submitWorkRequest, maxAttachmentBytes } from "./work-intake.mjs";
import { homedir } from "node:os";
import { openChatMetadata } from "./work-chat-metadata.mjs";
import { createWorkspace, loadWorkspaceRoles } from "./work-space.mjs";
import { compatibleOrca } from "../../packages/orca-adapter/cli.mts";
import { DatabaseSync } from "node:sqlite";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { createOriginalViewer, sourceUrl } from "../../packages/viewer/original-viewer.mts";
import { createWorkDashboard, listViewerWork, tailscaleViewerIdentity } from "./work-reader.mts";
import { bindMacOwnerNas } from "./bind-owner-nas.mts";

const [configPath, databasePath, optionsPath] = process.argv.slice(2);
const windows = process.platform === "win32"
  ? await import("../windows/dashboard-context.mjs").then(({ openWindowsDashboard }) =>
      openWindowsDashboard(configPath, optionsPath))
  : undefined;
const directoryPath = windows ? undefined : optionsPath;
for (const file of windows ? [] : [configPath,dirname(configPath),databasePath,dirname(databasePath),...(directoryPath?[directoryPath,dirname(directoryPath)]:[])]) {
  const stat = lstatSync(file);
  if (realpathSync(file)!==file || stat.uid!==process.getuid() || (stat.mode & 0o077))
    throw new Error("The viewer requires owner-only local files");
}
if (!windows) process.umask(0o077);
const config = windows?.config ?? JSON.parse(readFileSync(configPath,"utf8"));
if (directoryPath) {
  const directory=JSON.parse(readFileSync(directoryPath,"utf8"));
  if (directory.projectId!==config.projectId || !Array.isArray(directory.botIds) ||
      !directory.botIds.includes(config.orcaIntake?.secretaryBot) ||
      directory.botIds.some(id=>typeof id!=="string" || !/^[a-z0-9-]{12,128}$/i.test(id)))
    throw Error("Invalid project bot directory");
  config.orcaIntake.workspaceBots=directory.botIds;
}
const { ownerId, projectId, libraryId, producerId, origin } = config;
const port = config.viewer?.port;
if (!Number.isInteger(port) || port < 1 || port > 65535 || new URL(origin).origin!==origin || !origin.startsWith("https://"))
  throw new Error("Invalid private viewer endpoint");
const authenticate = windows?.authenticate ?? tailscaleViewerIdentity(config);
const binding = windows?.binding ?? bindMacOwnerNas({ownerId,libraryId},config.nas,createFilesystemArchivePort);
if (binding.kind!=="ok") throw new Error("Owner NAS binding is unavailable");

const db = new DatabaseSync(databasePath,{readOnly:true});
db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=3000");
const scope = JSON.stringify([ownerId,projectId,libraryId]);
const lookup = db.prepare("SELECT request,receipt FROM runtime_editions WHERE scope=? AND goal=? AND revision=? AND revoked=0 AND receipt IS NOT NULL");
const edition = (loc) => {
  const row = lookup.get(scope,loc.sourceId,loc.revision);
  if (!row) return null;
  const request = JSON.parse(row.request);
  return request.manifest.manifestSha256===loc.manifestSha256
    ? {sourceId:loc.sourceId,projectId,request,receipt:JSON.parse(row.receipt)} : null;
};
const orcaConfig = config.orcaIntake && {...config.orcaIntake,ownerId,projectId,libraryId,
  roleProfiles:config.roleProfiles,projectBriefDirectory:config.projectBriefDirectory ?? dirname(databasePath)};
if (orcaConfig) {
  const runtimeConfig = windows ? undefined : join(dirname(databasePath),"config.json");
  orcaConfig.workspaceRoles=loadWorkspaceRoles(runtimeConfig,orcaConfig);
}
const intake = orcaConfig && openWorkIntake(join(windows?.stateDirectory ?? dirname(configPath),"web-intake.sqlite"),orcaConfig);
const dashboard = createWorkDashboard(authenticate,actor=>listViewerWork(db,actor,scope,config,loc=>sourceUrl(origin,loc)), "/", intake);
const orcaData = windows?.orcaData ?? join(homedir(),"Library","Application Support","orca");
const metadata = intake && openChatMetadata(join(orcaData,"agent-session-domain.db"),
  [join(homedir(),".codex"),join(orcaData,"codex-runtime-home","home")]);
const dashboardVersion=JSON.parse(readFileSync(new URL("../../packages/viewer/workspace/version.json",import.meta.url)));
function withoutFailure(read) { try {return read();} catch {return undefined;} }
const orcaVersion=config.orcaIntake && withoutFailure(()=>execFileSync(config.orcaIntake.orcaExecutable,["--version"],
  {encoding:"utf8",timeout:3000,windowsHide:true}).trim());
function versions(){
  const install=join(dirname(dirname(databasePath)),"install");
  const core=withoutFailure(()=>{
    if (windows) return windows.coreVersion();
    const selected=readFileSync(join(install,"selected"),"utf8").trim();
    if(!/^[a-f0-9]{64}$/.test(selected))return undefined;
    const manifest=JSON.parse(readFileSync(join(install,"releases",selected,"manifest.json"),"utf8"));
    return {version:manifest.version,build:manifest.commit?.slice(0,7)};
  });
  return {orca:orcaVersion,core,dashboard:{version:dashboardVersion.version,
    build:/^[a-f0-9]{40}$/.test(dashboardVersion.build)?dashboardVersion.build.slice(0,7):undefined}};
}
const hasTable = intake ? db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?") : undefined;
const originChats = hasTable?.get("runtime_origin") && db.prepare("SELECT goal,revision FROM runtime_origin WHERE scope=? AND bot=? AND chat=?");
const assignmentChats = hasTable?.get("runtime_assignment") && db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND bot=? AND chat=? LIMIT 1");
const formalProjects = assignmentChats && hasTable.get("runtime_formal_item_goal") &&
  db.prepare("PRAGMA table_info(runtime_formal_item_goal)").all().some(column=>column.name==="project_ref") &&
  db.prepare(`SELECT DISTINCT g.project_ref FROM runtime_assignment a JOIN runtime_formal_item_goal g
    ON g.scope=a.scope AND g.goal=a.goal WHERE a.scope=? AND a.bot=? AND a.chat=?`);
const workspace = intake && createWorkspace({
  authenticate, intake, origin, metadata, versions, config:orcaConfig, call:compatibleOrca(orcaConfig.orcaExecutable),
  jobs:actor=>listViewerWork(db,actor,scope,config,loc=>sourceUrl(origin,loc)),
  linked:(bot,chat)=>originChats?.all(scope,bot,chat) ?? [],
  projectRefs:()=>formalProjects ? db.prepare("SELECT DISTINCT project_ref FROM runtime_formal_item_goal WHERE scope=? ORDER BY project_ref").all(scope).map(row=>row.project_ref) : [],
  runtimeProject:(bot,chat)=>{
    const projects=formalProjects ? formalProjects.all(scope,bot,chat) : [];
    return projects.length===1 ? projects[0].project_ref : undefined;
  },
  ownsRuntimeChat:(bot,chat)=>Boolean(originChats?.get(scope,bot,chat)||assignmentChats?.get(scope,bot,chat)),
});
const original = createOriginalViewer({
  authenticate,
  resolve: async (_,loc)=>edition(loc),
  allowsRead: async (actor,item)=>actor.ownerId===ownerId && actor.projectId===projectId && actor.principalId===producerId
    && Boolean(edition({sourceId:item.sourceId,revision:item.request.manifest.revision,manifestSha256:item.request.manifest.manifestSha256})),
  sourceArchive: ()=>binding.value,
});

async function readIntakeForm(incoming, limit=40_000) {
  const chunks=[];
  let size=0;
  for await (const chunk of incoming.iterator({destroyOnReturn:false})) {
    size+=chunk.byteLength;
    if (size>limit) {incoming.resume();return;}
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
const intakeErrors = {
  400:"제목과 요청 내용을 확인한 뒤 다시 시도해 주세요.",
  403:"승인된 Tailscale 계정으로 대시보드를 다시 열어 주세요.",
  409:"이미 사용한 요청입니다. 대시보드를 새로고침해 주세요.",
  413:"요청이 너무 깁니다.",
  415:"대시보드 입력란에서 다시 보내 주세요.",
};

const server = createServer(async (incoming,outgoing)=>{
  try {
    if (!incoming.url?.startsWith("/")) {outgoing.writeHead(404).end();return;}
    if (windows && incoming.method==="GET" && incoming.url==="/__agent_one_dashboard_health"
      && incoming.headers.host===`127.0.0.1:${port}`) {
      listViewerWork(db,{ownerId,projectId,principalId:producerId},scope,config,loc=>sourceUrl(origin,loc));
      outgoing.writeHead(200,{"cache-control":"no-store","content-type":"application/json"})
        .end(JSON.stringify({version:dashboardVersion.version,build:dashboardVersion.build,pid:process.pid,
          ownerAuth:windows.ownerAuth}));
      return;
    }
    const request = new Request(origin+incoming.url,{method:incoming.method,headers:incoming.headers});
    const pathname=new URL(request.url).pathname;
    if (windows && (!await authenticate(request) || !await windows.acceptsSocket(incoming.socket))) {
      outgoing.writeHead(403,{"cache-control":"no-store"}).end();
      return;
    }
    if (windows?.legacyHost && incoming.headers.host?.toLowerCase()===windows.legacyHost
      && (request.method==="GET" || request.method==="HEAD")) {
      outgoing.writeHead(307,{"cache-control":"no-store",location:origin+incoming.url}).end();
      return;
    }
    if (intake && pathname==="/requests" && request.method==="POST") {
      const outcome=await submitWorkRequest(request,authenticate,intake,()=>readIntakeForm(incoming));
      const headers={"cache-control":"no-store","content-type":"text/plain; charset=utf-8","x-content-type-options":"nosniff"};
      if (outcome.location) headers.location=outcome.location;
      outgoing.writeHead(outcome.status,headers).end(intakeErrors[outcome.status] ?? "");
      return;
    }
    const result = await workspace?.(request,()=>readIntakeForm(incoming,Math.ceil(maxAttachmentBytes/3)*4+40_000)) ?? await (pathname==="/" ? dashboard(request) : original(request));
    outgoing.writeHead(result.status,Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(503,{"cache-control":"no-store"});
    outgoing.end();
  }
});
server.on("close",()=>{intake?.close();metadata?.close();db.close();});
process.once("SIGTERM",()=>server.close());
process.once("SIGINT",()=>server.close());
server.listen(port,"127.0.0.1");
