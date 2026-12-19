// 소유자 승인을 카드 버튼·카드 여러 답·일반 댓글 어느 모양으로 받아도 같은 규칙으로 찾아 주는 공통 판정기
const eventNumber = id => /^e[1-9]\d*$/u.test(id ?? "") ? Number(id.slice(1)) : undefined;
const negative = /보류|거절|취소|반대|아니|하지\s?마|멈춰|no\b/iu;
// 소유자가 고른 선택지나 쓴 댓글이 승인인지 본다. "승인", "진행"으로 시작하고 부정어가 없어야 한다.
export const approvingText = text => typeof text==="string" && !negative.test(text) && /^\s*(승인|진행)/u.test(text);

// 카드 답의 줄("질문 → 고른 답")을 질문별로 나눈다. 질문이 하나면 본문 전체가 고른 답이다.
export function chosenAnswers(answer,ask) {
  const questions=Array.isArray(ask?.questions) ? ask.questions : [];
  const text=String(answer?.data?.text ?? "");
  if (questions.length<=1) return [{prompt:questions[0]?.prompt,label:text.trim()}];
  return text.split(/\r?\n/u).flatMap(line=>{
    const at=line.lastIndexOf(" → ");
    return at>0 ? [{prompt:line.slice(0,at).trim(),label:line.slice(at+3).trim()}] : [];
  }).filter(({prompt})=>questions.some(question=>String(question?.prompt ?? "").trim()===prompt));
}

// 승인 이벤트 앞뒤 기록을 읽는다. show(number, after)는 after 다음 이벤트부터 nextCursor로 나눠 돌려준다.
export async function readAround(show,number,approvalEventId,{before=300,maxPages=40}={}) {
  const n=eventNumber(approvalEventId);
  if (!n) return undefined;
  const start=Math.max(0,n-before);
  let after=start ? "e"+start : undefined, item, events=[];
  for (let page=0;;page++) {
    const view=await show(number,after);
    item=view.item; events.push(...(view.events ?? []));
    if (!view.nextCursor || page>=maxPages) break;
    after=view.nextCursor;
  }
  return {item,events};
}

/*
 * 한 승인 이벤트가 이 봇의 요청에 대한 소유자 승인인지 판정한다.
 * - 카드 답: answers가 질문 이벤트 id. 고른 답 중 승인 문구가 있어야 한다.
 * - 일반 댓글: 이 봇이 앞서 남긴 요청 글(카드든 댓글이든) 가운데 mustInclude를 모두 담은 가장 최근 글에 대한 답으로 본다.
 *   요청과 승인 사이에 소유자의 다른 댓글이나 이 요청을 담지 않은 새 카드가 있으면 인정하지 않는다.
 * 두 경우 모두 요청 글에 mustInclude(스크립트 sha256, 범위 확인 값 등)가 전부 있어야 하고, 승인 뒤 소유자가 보류·취소하면 무효다.
 */
export function findOwnerApproval({events,approvalEventId,botId,mustInclude=[],accept=approvingText}) {
  const index=events.findIndex(event=>event.id===approvalEventId);
  const answer=events[index];
  const fail=reason=>({approved:false,reason});
  if (index<0) return fail("approval_event_unreadable");
  if (answer.kind!=="commented" || answer.actor?.kind!=="owner" || answer.data?.ask) return fail("not_owner_answer");
  const includes=event=>{
    const body=(String(event?.data?.text ?? "")+"\n"+JSON.stringify(event?.data?.ask ?? "")).toLowerCase();
    return mustInclude.every(value=>body.includes(String(value).toLowerCase()));
  };
  const fromBot=event=>event?.kind==="commented" && event.actor?.kind==="bot" && event.actor.botId===botId;
  let request, labels;
  if (eventNumber(answer.data?.answers)) {
    request=events.find(event=>event.id===answer.data.answers);
    if (!fromBot(request)) return fail("question_not_found");
    labels=chosenAnswers(answer,request.data.ask).map(({label})=>label);
  } else {
    const earlier=events.slice(0,index);
    const at=earlier.findLastIndex(event=>fromBot(event) && includes(event));
    if (at<0) return fail("request_not_found");
    request=earlier[at];
    const between=earlier.slice(at+1);
    if (between.some(event=>event.kind==="commented" && (event.actor?.kind==="owner" || event.data?.ask)))
      return fail("request_superseded");
    labels=[String(answer.data?.text ?? "").trim()];
  }
  if (!includes(request)) return fail("scope_not_in_request");
  if (!labels.some(accept)) return fail("not_approved");
  const later=events.slice(index+1);
  if (later.some(event=>event.kind==="commented" && event.actor?.kind==="owner" && negative.test(String(event.data?.text ?? ""))))
    return fail("approval_withdrawn");
  return {approved:true,request,answer,form:answer.data?.answers ? "card" : "comment"};
}
