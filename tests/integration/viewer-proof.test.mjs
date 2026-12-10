import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createViewerProof, installedViewerRelease, runningViewerRelease } from "../../packages/runtime/viewer-proof.mjs";
import { observeCoreBuilds } from "../../platform/macos/work-versions.mjs";
import { createWindowsViewerServer } from "../../platform/windows/operate.mjs";

const old="5a2debda547b31b037881bb3ffd95b377f2749a8";
const next="ec151c9eeae101b83d32d257ac378e98ab16bf46";
const name="x-agent-one-viewer-proof";

async function listen(server,port=0) {
  await new Promise((resolve,reject) => server.once("error",reject).listen(port,"127.0.0.1",resolve));
  return server.address().port;
}
function close(server) {
  return new Promise(resolve=>server.close(resolve));
}

test("a fresh loopback challenge identifies the serving instance, independent of PID or startup time",async()=>{
  using root=mkdtempDisposableSync(join(realpathSync(tmpdir()),"viewer-proof-"));
  const directory=realpathSync(root.path), record=join(directory,"viewer-instance.json");
  const install=join(directory,"install"), selection=join(install,"installation.json");
  function release(coreCommit) {
    const contents=JSON.stringify({version:1,handoff:{os:"windows",architecture:"x64",coreCommit}});
    const digest=createHash("sha256").update(contents).digest("hex");
    const packageRoot=join(install,"releases",digest);
    mkdirSync(packageRoot,{recursive:true});
    writeFileSync(join(packageRoot,"windows-release.json"),contents);
    assert.equal(installedViewerRelease(packageRoot,"win32"),digest);
    return digest;
  }
  const former=release(old), latter=release(next);
  writeFileSync(selection,JSON.stringify({active:latter}));

  let proof, savedReply, savedRequest;
  const config={origin:"https://fixture.invalid",viewer:{login:"owner@fixture.invalid"}};
  const start=()=>createWindowsViewerServer(config,{viewer:()=>async()=>new Response("fixture",{status:401})},{
    answer(req,res) {
      const answered=proof.answer(req,res);
      if(answered) savedRequest=req.headers[name];
      return answered;
    },
  });
  let server=start();
  const port=await listen(server);
  const read=()=>observeCoreBuilds(directory,install,"win32",port);
  try {
    proof=createViewerProof(directory,port,former);
    proof.publish();
    const stale=readFileSync(record);
    assert.deepEqual(await read(),{running:{commit:old,version:"1.1.6"},installed:{commit:next,version:"1.1.7"}});
    assert.equal(await runningViewerRelease(directory,port===65535 ? port-1 : port+1),null);
    const unauthenticated=await fetch(`http://127.0.0.1:${port}/`,{method:"HEAD",headers:{[name]:"invalid"}});
    assert.equal(unauthenticated.status,401);
    assert.equal(unauthenticated.headers.has(name),false);
    const proxied=await fetch(`http://127.0.0.1:${port}/`,{method:"HEAD",
      headers:{[name]:savedRequest,"tailscale-user-login":"owner@fixture.invalid"}});
    assert.equal(proxied.headers.has(name),false);
    if(process.platform !== "win32"){
      chmodSync(record,0o644);
      assert.equal(await runningViewerRelease(directory,port),null);
      chmodSync(record,0o600);
    }
    // Rotating the secret in the same Node process models even a same-PID, same-tick restart.
    proof=createViewerProof(directory,port,latter);
    proof.publish();
    const fresh=readFileSync(record);
    writeFileSync(record,stale);
    assert.equal((await read()).running,undefined);
    writeFileSync(record,fresh);
    assert.equal((await read()).running.commit,next);
    const captured=await fetch(`http://127.0.0.1:${port}/`,{method:"HEAD",headers:{[name]:savedRequest}});
    savedReply=captured.headers.get(name);
    assert.match(savedReply,/^[a-f0-9]{64}$/u);
    await close(server);
    assert.equal((await read()).running,undefined);

    server=createServer((req,res)=>res.writeHead(204,{[name]:savedReply}).end());
    await listen(server,port);
    assert.equal((await read()).running,undefined);
    await close(server);

    server=createWindowsViewerServer(config,{viewer:()=>async()=>new Response("legacy",{status:401})});
    await listen(server,port);
    assert.equal((await read()).running,undefined);
    assert.equal((await read()).installed.commit,next);
  } finally { if(server.listening)await close(server); }
});
