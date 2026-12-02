import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { serveTools, startWakeReconciliation } from "../../packages/runtime/mcp.mjs";
import { execFileSync } from "node:child_process";
import { withMacSmbMount } from "./bind-owner-nas.mts";
import { openRuntime } from "./runtime.mjs";

export async function operate(configPath,mode,extra=[]) {
  const path=resolve(configPath), directory=dirname(path);
  for (const file of [directory,path]) {
    const stat=lstatSync(file);
    if (stat.uid!==process.getuid() || (stat.mode & 0o077) || realpathSync(file)!==file)
      throw new Error("Use an owner-only private configuration directory and file");
  }
  process.umask(0o077);
  const config=JSON.parse(readFileSync(path,"utf8"));
  const runtime=openRuntime(config,directory);
  let stopWakes;
  try {
    if (mode==="producer" || mode==="evaluator") return await serveTools(runtime,mode);
    if (mode==="revoke") { console.log(JSON.stringify({revoked:runtime.revoke(extra[0],Number(extra[1]))})); return; }
    if(!["viewer","doctor"].includes(mode)) throw new Error("Choose producer, evaluator, viewer, doctor or revoke");
    const {port,login,passwordSha256}=config.viewer;
    if(!Number.isInteger(port)||port<1||port>65535||typeof login!=="string"||!login.trim()||!/^[0-9a-f]{64}$/.test(passwordSha256)) throw new Error("Invalid viewer configuration");
    if(mode==="doctor") {
      await withMacSmbMount(config.nas,async()=>true);
      const status=JSON.parse(execFileSync(config.orcaExecutable,["status","--json"],{encoding:"utf8",timeout:15000}));
      if(status.ok!==true) throw new Error("Orca runtime unavailable");
      const run=JSON.parse(execFileSync(config.orcaExecutable,["orchestration","inbox","--terminal","run:"+config.report.runId,"--limit","1","--json"],{encoding:"utf8",timeout:15000}));
      if(run.ok!==true || !Array.isArray(run.result?.messages)) throw new Error("Report inbox unavailable");
      console.log(JSON.stringify({orca:"reachable",smb:"matched",reportInbox:"readable",database:"open",viewerConfig:"valid"}));
      return;
    }
    const expected=Buffer.from(passwordSha256,"hex");
    const viewer=runtime.viewer(async req=>{
      if(req.headers.get("tailscale-user-login")!==login)return null;
      const header=req.headers.get("authorization")??"";
      if(!header.startsWith("Basic "))return null;
      const credential=Buffer.from(header.slice(6),"base64").toString("utf8");
      if(!credential.startsWith("agent-one:") || !timingSafeEqual(expected,createHash("sha256").update(credential.slice(10)).digest()))return null;
      return {ownerId:config.ownerId,principalId:config.producerId,projectId:config.projectId};
    });
    const server=createServer(async(req,res)=>{
      try {
        const r=await viewer(new Request(config.origin+req.url,{method:req.method,headers:req.headers}));
        const headers=Object.fromEntries(r.headers);
        if(r.status===401 && req.headers["tailscale-user-login"]===login)headers["www-authenticate"]='Basic realm="Agent-One"';
        res.writeHead(r.status,headers).end(Buffer.from(await r.arrayBuffer()));
      } catch {res.writeHead(503,{"cache-control":"no-store"}).end();}
    });
    await new Promise((done,fail)=>{
      const stop=()=>server.close();
      server.once("error",fail);
      server.once("close",()=>{process.off("SIGTERM",stop);process.off("SIGINT",stop);done();});
      process.once("SIGTERM",stop);process.once("SIGINT",stop);
      server.listen(port,"127.0.0.1",()=>{stopWakes=startWakeReconciliation(runtime);});
    });
  } finally {await stopWakes?.();runtime.close();}
}
