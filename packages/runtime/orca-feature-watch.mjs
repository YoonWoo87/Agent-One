// 기다리는 Orca 기능이 설치된 Orca에 생겼는지 확인하고, 생기면 Agent-One 쪽 수정을 맡길 GitHub 이슈를 한 번 연다.

// 설치된 Orca의 명령 도움말에 새 옵션이 보이면 기능이 생긴 것으로 본다. 항목을 더하거나 빼려면 이 목록만 고친다.
export const AWAITED_ORCA_FEATURES=Object.freeze([
  {
    id:"inbox-thread-filter",
    title:"메일함을 지시 번호로 거르는 옵션",
    help:["orchestration","inbox"],
    pattern:"--(?:thread|thread-id|request|request-id|reply-to)(?![\\w-])",
    change:[
      "`packages/runtime/assignments.mjs`의 `matchingMail`이 회신 하나를 찾으려고 Run 메일함을 최신 100통, 다 차 있으면 500통까지 읽습니다.",
      "메일이 많은 Run에서는 500통 응답이 읽기 한도(4MB)를 넘어 최신 100통으로만 판단합니다(PR #222).",
      "새 옵션으로 그 지시(`row.message`)에 대한 답장만 읽도록 바꾸고, 같은 지시의 서로 다른 회신 검사(`conflict`)는 그대로 유지하세요.",
    ],
  },
]);

// 도움말 명령이 멈춰도 확인 한 번이 오래 막히지 않게 한다.
const HELP_TIMEOUT_MS=30_000;

const marker=id=>`<!-- agent-one-orca-feature id=${id} -->`;

// 아직 이슈를 열지 않은 항목 가운데 설치된 Orca에 생긴 것을 돌려준다. 도움말을 읽지 못하면 생기지 않은 것으로 본다.
export function detectFeatures({run,orca,opened={},issues=[],features=AWAITED_ORCA_FEATURES}) {
  const found=[];
  for (const feature of features) {
    if (opened[feature.id] || issues.some(issue=>issue.body?.includes(marker(feature.id)))) continue;
    let help="";
    try { help=String(run(orca,[...feature.help,"--help"],{timeout:HELP_TIMEOUT_MS})); }
    catch (error) { help=String(error?.stdout||""); }
    if (new RegExp(feature.pattern,"u").test(help)) found.push(feature);
  }
  return found;
}

export function featureIssue(feature) {
  return {
    title:`Orca 새 기능 반영: ${feature.title}`,
    body:[
      `설치된 Orca의 \`orca ${feature.help.join(" ")} --help\`에 기다리던 옵션이 나타났습니다(확인 패턴 \`${feature.pattern}\`).`,"",
      "## 바꿀 곳",...feature.change.map(line=>`- ${line}`),"",
      "도움말과 실제 동작을 먼저 확인하세요. 옵션이 기대와 다르면 이유를 답글로 남기고 이 이슈를 닫으세요.",
      `수정이 끝나면 \`packages/runtime/orca-feature-watch.mjs\` 목록에서 이 항목(\`${feature.id}\`)을 빼세요.`,"",
      marker(feature.id),
    ].join("\n"),
  };
}

// 이슈를 열고 연 항목을 기록한다. 한 항목이 실패해도 다음 확인 때 다시 시도한다.
export function openFeatureIssues({run,gh,repo,orca,state,issues,now}) {
  const opened={...(state.orcaFeatures||{})};
  const results=[];
  for (const feature of detectFeatures({run,orca,opened,issues})) {
    const {title,body}=featureIssue(feature);
    try {
      run(gh,["issue","create","--repo",repo,"--title",title,"--body",body]);
      opened[feature.id]=now;
      results.push({type:"orca_feature",target:feature.id,ok:true});
    } catch (error) {
      results.push({type:"orca_feature",target:feature.id,error:String(error?.message||error).slice(0,300)});
    }
  }
  for (const feature of AWAITED_ORCA_FEATURES)
    if (!opened[feature.id] && issues.some(issue=>issue.body?.includes(marker(feature.id)))) opened[feature.id]=now;
  return {state:{...state,orcaFeatures:opened},results};
}
