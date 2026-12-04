// 대시보드의 전용 로그인 적용과 기존 인증 차단을 검증한다.
import { createHash, pbkdf2Sync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { dashboardIdentity } from "../../../platform/windows/dashboard-context.mjs";

test("uses a separate owner-only credential as soon as it is set", async t => {
  const dir=mkdtempSync(join(tmpdir(),"agent-one-auth-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"credentials.json");
  const legacy="synthetic legacy value";
  const login="owner@example.invalid";
  const authenticate=dashboardIdentity({ownerId:"owner",projectId:"test",producerId:"producer",
    viewer:{login,passwordSha256:createHash("sha256").update(legacy).digest("hex")}},path);
  const request=(user,password,tailnet=login)=>new Request("https://example.invalid/",{headers:{
    authorization:"Basic "+Buffer.from(user+":"+password).toString("base64"),"tailscale-user-login":tailnet}});
  assert.equal((await authenticate(request("agent-one",legacy)))?.principalId,"producer");
  const password="합성 비밀번호:테스트용";
  const salt=Buffer.alloc(32,0xee);
  writeFileSync(path,JSON.stringify({schema:1,username:"new-user",salt:salt.toString("hex"),
    verifier:pbkdf2Sync(password,salt,600_000,32,"sha256").toString("hex")}));
  assert.equal(await authenticate(request("agent-one",legacy)),null);
  assert.equal(await authenticate(request("new-user","different")),null);
  assert.equal(await authenticate(request("new-user",password,"other@example.invalid")),null);
  assert.equal((await authenticate(request("new-user",password)))?.principalId,"producer");
  writeFileSync(path,"invalid JSON");
  assert.equal(await authenticate(request("agent-one",legacy)),null);
});
