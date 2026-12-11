// 본체 서명 키가 자기 영역의 체크섬에만 유효한지 확인한다.
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

const ssh=process.platform==="win32" ? join(process.env.SystemRoot,"System32/OpenSSH/ssh-keygen.exe") : "/usr/bin/ssh-keygen";
const identities=["agent-one-release","agent-one-windows-release"];
const registered=readFileSync(new URL("../../release/allowed_signers",import.meta.url),"utf8");

test("each release key is registered once and only for its own namespace",()=>{
  const entries=registered.trim().split("\n").filter(line=>!line.startsWith("#")).map(line=>line.split(" "));
  assert.ok(entries.length>0);
  for (const [identity,namespace,type] of entries) {
    assert.ok(identities.includes(identity),identity);
    assert.equal(namespace,`namespaces="${identity}"`);
    assert.equal(type,"ssh-ed25519");
  }
  // 폐기한 키의 줄은 없어도 되지만, 신원과 키는 겹치지 않아야 한다.
  assert.equal(new Set(entries.map(([identity])=>identity)).size,entries.length);
  assert.equal(new Set(entries.map(entry=>entry[3])).size,entries.length);
});

test("the Windows key cannot sign a joint release and the joint key cannot sign a Windows release",t=>{
  const scratch=mkdtempDisposableSync(join(tmpdir(),"allowed-signers-"));
  t.after(()=>scratch.remove());
  const sums=join(scratch.path,"SHA256SUMS"), signers=join(scratch.path,"allowed_signers");
  writeFileSync(sums,"0".repeat(64)+"  synthetic.zip\n");
  let text=registered;
  for (const identity of identities) {
    const key=join(scratch.path,identity);
    execFileSync(ssh,["-q","-t","ed25519","-N","","-f",key]);
    const synthetic=readFileSync(key+".pub","utf8").split(" ")[1];
    text=text.split("\n").map(line=>line.startsWith(identity+" ") ? line.replace(/ssh-ed25519 \S+/,"ssh-ed25519 "+synthetic) : line).join("\n");
  }
  writeFileSync(signers,text);
  for (const signer of identities) for (const namespace of identities) {
    const signature=execFileSync(ssh,["-Y","sign","-f",join(scratch.path,signer),"-n",namespace],{input:readFileSync(sums),stdio:["pipe","pipe","ignore"]});
    writeFileSync(sums+".sig",signature);
    for (const identity of identities) {
      const result=spawnSync(ssh,["-Y","verify","-f",signers,"-I",identity,"-n",namespace,"-s",sums+".sig"],{input:readFileSync(sums)});
      assert.equal(result.status===0,registered.includes(`\n${identity} `) && signer===namespace && identity===signer,`${signer} / ${namespace} / ${identity}`);
    }
  }
});
