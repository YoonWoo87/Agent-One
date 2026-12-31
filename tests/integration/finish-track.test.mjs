// 묻지 않는 진행을 켜는 소유자 말이 부정·조건·질문 문장에서 떼어 온 것이면 거절하는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {saidByOwner} from "../../packages/runtime/finish-track.mjs";

const said=(text,words)=>saidByOwner([{role:"user",text}],words);

test("a plain approval sentence still opens the track, whatever the other sentences say",()=>{
  for (const [text,words] of [
    ["예약 화면을 고쳐줘.\n전부 승인할 테니 묻지 말고\n결과까지 내줘.","전부 승인할 테니 묻지 말고 결과까지 내줘"],
    ["디자인은 바꾸지 마. 나머지는 모두 승인한다. 괜찮지?","모두 승인"],
    ["화면 수정은 전부 승인, 묻지 않고 끝까지 진행해 줘!","묻지 않고 끝까지"],
    ["이건 물어보지 말고 알아서 끝까지 해","물어보지 말고 알아서 끝까지"],
    ["v1.2 작업은 묻지 마. 무조건 결과까지 가져와","무조건 결과까지"],
  ]) assert.equal(said(text,words),true,text);
});

test("an approval cut out of a negated, conditional or asking sentence is refused",()=>{
  for (const text of [
    "모두 승인하지는 않아","모두 승인하지 마","모두 승인은 안 돼","모두 승인 말고 하나씩 물어봐","모두 승인한 건 아니야",
    "모두 승인할 수는 없어","모두 승인은 못 해","모두 승인하지마","아직 모두 승인은 보류야","묻지 말고 하면 안 돼, 모두 승인 아니야",
    "모두 승인할까?","모두 승인해도 될까","내가 모두 승인했나요","모두 승인?",
    "시험이 통과하면 모두 승인할게","문제가 없으면 모두 승인","예산이 남는 경우에만 모두 승인",
    "I do not mean 모두 승인","Don't read this as 모두 승인","If the tests pass, 모두 승인","Never treat 모두 승인 as given","Is this 모두 승인?",
  ]) assert.equal(said(text,"모두 승인"),false,text);
  assert.equal(said("전부 승인할 테니 묻지 말고 결과까지 내라는 건 아니야.","묻지 말고 결과까지"),false);
  assert.equal(said("모두 승인. 그리고 모두 승인하지는 않아.","모두 승인"),false);
});

test("a reluctant or postponed answer is refused",()=>{
  for (const text of ["모두 승인은 어렵다","모두 승인은 어려워","모두 승인은 곤란해","모두 승인은 나중에","모두 승인하기 싫어","모두 승인해도 되려나",
    "모두 승인은 힘들어","안 물어봐도 되는 건 아니니 모두 승인은 아니야"]) assert.equal(said(text,"모두 승인"),false,text);
});

test("telling it not to stop or not to ask is still an approval",()=>{
  for (const [text,words] of [
    ["전부 승인할 테니 중간에 멈추지 말고 끝내","전부 승인할 테니 중간에 멈추지 말고 끝내"],
    ["안 물어봐도 되니까 모두 승인","안 물어봐도 되니까 모두 승인"],
  ]) assert.equal(said(text,words),true,text);
});
