import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { withMacSmbMount } from "./bind-owner-nas.mts";
import { openRuntime } from "./runtime.mjs";

const string={type:"string"}, integer={type:"integer"}, verdict={enum:["PASS","FAIL","UNPROVEN","NOT_RUN"]};
const strings={type:"array",items:string};
const candidate={goalId:string,revision:integer,candidateSha256:string};
const object=(properties)=>({type:"object",properties,required:Object.keys(properties),additionalProperties:false});
const tools={
  submit:["producer","Archive original bytes for a goal revision. Retry with identical inputs. A receipt alone does not accept the goal.",
    object({goalId:string,revision:integer,objective:string,requiredTestIds:strings,files:{type:"array",items:object({path:string,base64:string})}})],
  inspect:["evaluator","Read one exact archived original for independent testing.",
    object({goalId:string,revision:integer,file:string})],
  evidence:["both","Record observed evidence. Independent evaluator evidence uses an ot: test ID.",
    object({...candidate,id:string,testId:string,expected:string,observed:string,sourceRef:string,verdict})],
  ot:["evaluator","Record an independent operational verdict citing the recorded evaluator evidence IDs.",
    object({...candidate,verdict,evidenceIds:strings})],
  finish:["producer","Check the independent verdict and NAS receipt, reconcile the official Orca report and return exact original links.",
    object({...candidate,unresolved:integer})],
};

async function serveTools(runtime,role) {
  const available=Object.entries(tools).filter(([,t])=>t[0]===role || t[0]==="both");
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
    let msg;
    const send=(value)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg?.id??null,...value})+"\n");
    try {
      msg=JSON.parse(line);
      if (!Object.hasOwn(msg,"id")) continue;
      if (msg.method==="initialize") {
        const offered=msg.params?.protocolVersion;
        send({result:{protocolVersion:["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(offered)?offered:"2025-06-18",
          capabilities:{tools:{}},serverInfo:{name:"agent-one",version:"1.0.0"}}});
      } else if(msg.method==="ping") send({result:{}});
      else if(msg.method==="tools/list") send({result:{tools:available.map(([name,[,description,inputSchema]])=>({name,description,inputSchema}))}});
      else if(msg.method==="tools/call" && available.some(([name])=>name===msg.params?.name)) {
        try {
          const value=await runtime.execute(role,msg.params.name,msg.params.arguments);
          send({result:{content:[{type:"text",text:JSON.stringify(value)}]}});
        } catch(error) { send({result:{isError:true,content:[{type:"text",text:error.message}]}}); }
      } else send({error:{code:-32601,message:"Unknown method or tool"}});
    } catch {send({error:{code:-32600,message:"Invalid request"}});}
  }
}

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
      server.listen(port,"127.0.0.1");
    });
  } finally {runtime.close();}
}
