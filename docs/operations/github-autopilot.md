# GitHub 자동 처리

두 담당자(`snetdori`, `YoonWoo87`)와 Windows 참여자 `rsk0305`가 올린 PR과 이슈를 사람이 매번 승인하지 않아도 Agent-One이 병합, 서명, 게시까지 처리한다. 2026-12-12 Windows 담당자가 결정했고, 소유자의 동의는 [#125](https://github.com/YoonWoo87/Agent-One/issues/125)에서 받는다.

2026-12-19부터 평소 수정은 `dev` 대상 PR로 올려 Windows 검사만으로 병합하고, 주 1회 또는 `release:now` 때 `dev`를 묶어 출시한다. [개발 브랜치와 묶음 출시](dev-branch.md)

코드가 감시하고, 판단이 필요할 때만 개발 PM(Sonnet)의 "Agent-One GitHub 자동 처리" 대화를 깨운다. 알림마다 비서(Opus)의 큰 문맥을 다시 읽지 않게 하려는 것이다. 그 대화가 없으면 개발 PM 자신의 Home Chat에 한 번 열어 달라고 하고(PM Home Chat이 없을 때만 비서 Home Chat에), 이 대화는 계속 이어 쓴다. 다른 봇이 열어 준 대화는 Orca가 제목 앞에 "그 봇 이름: "을 붙이므로 그런 제목도 같은 대화로 본다. 개발 PM 봇이 없으면 예전처럼 비서가 받는다. 감시는 [`github-autopilot.mjs`](../../packages/runtime/github-autopilot.mjs)가 GraphQL 질의 한 번으로 열린 PR, 최근 병합 PR, 열린 이슈, 릴리스를 읽고 할 일을 정한다. 모델은 호출하지 않는다.

## 실행

Windows는 `After-Update.ps1`이 `Agent-One GitHub autopilot` 예약 작업을 만든다. 예약 작업은 5분마다 업데이트 폴더의 `Start-AgentOne-Autopilot.ps1`을 실행하고, 이 스크립트가 활성판의 감시기를 한 번 돌린다. 상태는 업데이트 폴더의 `autopilot.json`, 실행 기록은 `autopilot.log`에 남는다. 알림 대화에 작업 저장소 경로를 알려 주려면 `settings.json`에 `agentOneRepo`를 넣는다.

Mac은 자동 업데이트가 `com.agent-one.autopilot.…` 로그인 항목을 만들어 같은 감시기를 `mac`으로 5분마다 돌린다. 예전 1분 주기 항목은 업데이트 때 5분으로 바뀐다.

감시기는 깨어날 때마다 GitHub 전체를 읽지 않는다. 할 일이 없으면 마지막 확인에서 20분이 지났을 때만 읽는다. 그 사이에는 초안이 아닌 열린 PR이 있는지만 가볍게 조회하고, 있으면 바로 읽는다. 출시 PR이나 게시가 진행 중이거나, 직전 확인에서 병합·댓글·알림 같은 일을 했거나, 보내지 못한 알림이 남아 있으면 5분마다 읽는다. 그래서 새 PR은 다음에 깨어날 때 알아채고, 일이 없을 때 새 이슈나 병합된 PR의 `release:now`를 알아채기까지 최대 20분쯤 걸리고, 그다음 병합과 출시는 5분 간격으로 이어진다. 더 빨리 돌리려면 Windows는 `Start-ScheduledTask -TaskName 'Agent-One GitHub autopilot'`, Mac은 `launchctl kickstart gui/$(id -u)/com.agent-one.autopilot.…`로 한 번 실행한다. 이렇게 직접 실행해도 20분 규칙은 같으므로 급하면 `updater/autopilot.json`의 `lastRun`을 지운 뒤 실행한다. 설정은 [macOS 운영서](macos.md#github-자동-처리와-mac-전용판-게시)에 있다.

## 누가 맡는가

- 작성자의 PC가 먼저 맡는다. `snetdori`와 `rsk0305`는 Windows, `YoonWoo87`은 Mac이다. 각 PC는 `gh api user`로 읽은 자기 GitHub 계정으로 구분하므로 같은 OS의 PC가 여럿이어도 겹치지 않는다.
- 맡은 PC는 PR이나 이슈에 `<!-- agent-one-autopilot claim side=… -->` 표식이 든 댓글을 한 번 남긴다. 표식을 가장 먼저 남긴 계정의 PC가 끝까지 맡는다.
- 작성자의 PC가 1시간 동안 표식을 남기지 않으면 다른 PC가 넘겨받는다. 그래서 한쪽 PC가 꺼져 있어도 멈추지 않는다.
- 표식을 남긴 PC가 꺼지거나 멈춰 그 PR에 6시간 동안 커밋도 댓글도 없으면, 다른 PC가 새 표식을 남기고 넘겨받는다. 그 뒤로는 새 표식을 남긴 PC가 맡는다. 이슈는 답을 기다리며 오래 열려 있을 수 있어 넘겨받지 않는다.
- 위 세 계정이 아닌 작성자, 포크, 초안, main이나 dev가 아닌 PR은 처리하지 않는다. 위 세 계정이 아닌 계정으로 로그인한 PC는 아무것도 맡지 않는다.

## PR 병합 조건

`dev` 대상 PR은 Windows 필수 검사(`windows`)가 통과하고, 다른 검사에 실패가 없고, 충돌이 없으면 검수 없이 병합한다. Mac 검사는 CI가 건너뛴다. 아래 조건은 main 대상 PR(출시 PR과 급한 수정)에 적용한다.

main 대상 PR의 현재 head 커밋에 아래가 모두 있어야 `gh pr merge --merge --match-head-commit <head>`로 일반 병합한다.

1. Mac·Windows 필수 검사(`macos`, `windows`)가 있고, 모든 검사가 끝났고, 실패가 없다.
2. 위 세 계정 중 하나의 댓글에 `<!-- agent-one-review verdict=APPROVE head=<head> -->` 표식이 있다. 다른 커밋을 승인한 표식은 세지 않는다.
3. GitHub가 충돌 없음(`MERGEABLE`)으로 판정했다.

검수는 그 변경을 만들지 않은 검수 봇이 한다. Windows 검사가 모두 통과했는데 승인 표식이 없으면 알림 대화를 깨워 검수를 맡기게 한다. GitHub의 Mac 실행기는 줄이 길 때가 많아 검수는 Mac 검사와 동시에 진행하고, 병합은 Mac 검사까지 모두 통과한 뒤에 한다. 검사 실패, 충돌, 수정 요청(`REQUEST_CHANGES`), 병합 실패도 알림 대화를 깨워 같은 브랜치에서 고치게 한다. 다만 러너를 잡지 못해(실행기 없음·단계 0개) 취소된 검사(대개 GitHub가 Mac 실행기를 잡지 못해 시간이 초과된 것)는 코드 실패가 아니므로 알림 대화를 깨우지 않고 Agent-One이 같은 실행을 최소 30분 간격으로 세 번까지 다시 돌리며, 세 번 뒤에도 취소되면 개발 PM을 한 번 깨운다. 단계가 진행된 뒤 취소된 검사는 코드 실패와 같이 취급한다. 알림 대화를 깨우는 일은 PR, head 커밋, 사유마다 한 번뿐이다. 새 커밋이 올라오면 다시 판단한다. GitHub의 auto-merge 기능과 강제 푸시는 쓰지 않는다. 취소된 실행의 jobs 조회가 연속 2번 실패하는 동안은 대기하고, 연속 3번째 실패에서 실패로 알려 PM을 한 번 깨운다. 조회가 한 번 성공하면 횟수를 처음부터 센다. jobs는 한 번에 100개까지 읽는다. 재실행 소진 알림은 PR head마다 한 번이라, 소유자가 같은 실행을 수동 재실행해 또 취소돼도 새 head가 올라오기 전에는 다시 알리지 않는다. `rerun-failed-jobs`가 취소된 작업을 다시 돌리는지는 실제 GitHub에서 확인하지 못했고, 시험은 gh를 모의 처리한다.

승인받은 커밋에 최신 main을 병합만 한 새 커밋은 승인을 이어받는다. 감시기가 같은 두 부모를 자기 저장소 사본에서 다시 병합해 충돌 없이 똑같은 결과가 나올 때만 인정하고, 손으로 푼 충돌이나 다른 변경이 섞이면 다시 검수한다. 마지막 판정이 수정 요청이면 이어받지 않는다. 검사는 새 커밋에서 다시 통과해야 한다. 충돌을 풀 때마다 처음부터 다시 검수받느라 그사이 main이 또 바뀌어 줄이 계속 도는 것을 막는다.

병합하면 그 PR 브랜치를 지운다. 지우지 못해도 병합은 그대로이고, 지운 브랜치는 PR 화면에서 되살릴 수 있다.

main이 바뀌면(출시 PR, 급한 수정) 서명 담당 계정의 PC가 main을 dev에 넣는다. dev에 새 변경이 없으면 빨리 감기, 있으면 병합 커밋이고, 충돌하면 개발 PM을 main 커밋마다 한 번 깨운다.

비서와 PM의 배정은 기존 동시 실행 한도([동시 작업 운영서](work-concurrency.md#동시-실행-상한))를 그대로 따른다.

## 이슈

자동 처리를 켠 뒤 담당자가 연 이슈는 알림 대화에 한 번 넘긴다. 개발 PM은 분류하고, 수정이 필요하면 직접 또는 팀원에게 구현을 맡겨 `Closes #번호`가 든 PR을 올리게 하고, 결과를 이슈에 답글로 남긴다. 그 PR은 위 조건으로 병합된다. 다른 담당자의 구현 PR을 기다리기만 하는 이슈는 개발 PM이 이슈에 답글을 남기고 그 Item을 닫는다. 그 PR이 올라오면 감시기가 맡아 검수를 다시 맡기므로 Item을 열어 둘 필요가 없다. `auto:skip`, `release:now`, `auto:paused` 라벨이 붙은 이슈는 넘기지 않는다.

## 기다리는 Orca 기능

Agent-One이 Orca의 새 기능을 기다려 임시로 우회한 곳은 [`orca-feature-watch.mjs`](../../packages/runtime/orca-feature-watch.mjs) 목록에 적는다. 항목마다 확인할 Orca 명령의 도움말, 새 옵션을 찾는 패턴, 바꿀 Agent-One 코드를 둔다. 감시기는 GitHub를 읽을 때(20분마다, 일이 이어지는 동안은 깨어날 때마다. 확인이 실패해도 그 간격은 바뀌지 않는다) 설치된 Orca의 그 도움말을 30초 안에 읽고, 옵션이 보이면 고칠 곳을 적은 이슈를 한 번 연다. 이슈는 위 규칙대로 비서에게 넘어가 PR, 검수, 병합, 출시로 이어진다. 이미 열린 이슈(다른 PC가 연 것 포함)에 같은 항목 표식이 있으면 다시 열지 않는다. 반영이 끝나면 목록에서 그 항목을 뺀다.

## 출시

출시는 OS마다 서명 키를 가진 계정의 PC만 한다. Windows는 `snetdori`, Mac은 `YoonWoo87`이다(`RELEASERS`). `rsk0305`의 PC는 PR과 이슈만 맡고 출시 PR을 만들거나 게시하지 않는다. 서명 키와 `release/allowed_signers`는 바뀌지 않는다.

두 OS는 서로에게 서명이나 게시를 요청하지 않는다. 출시 PR 하나가 병합되면 Windows와 Mac이 그 커밋으로 같은 번호의 자기 판을 각자 서명해 게시한다.

출시 PR은 두 가지다. 게시 시각이 아니라 태그 커밋으로 세므로 늦게 게시한 판이 그 사이 병합을 가리지 않는다.

- 마지막 정식판의 태그 커밋 뒤에 main에 바로 병합된 PR(급한 수정)이 있으면 main에서 바로 낸다(30분 간격으로 다시 시도). dev 변경은 섞지 않는다.
- `dev`에 출시되지 않은 변경(`main...dev`의 `ahead_by`)이 있고 가장 오래된 dev 병합이 7일을 기다렸으면 `dev`에서 묶어서 낸다. 직전 정식판이나 직전 출시 시도와는 1시간을 띄운다. 값은 `github-autopilot.mjs`의 `DEV_RELEASE_WAIT`, `RELEASE_GAP`이다. main을 아직 dev에 넣지 못했으면 기다린다.
- dev에 병합된 PR이나 열린 이슈에 `release:now` 라벨이 있으면 다음 확인 때 바로 낸다. 열린 PR에 붙은 라벨은 그 PR이 병합된 뒤에 센다.
- 출시 PR은 Windows가 만든다. Mac은 같은 조건을 한 시간 늦게 보고, 그때도 출시 PR이 없으면 직접 만든다.

순서는 이렇다.

1. 작업 사본(업데이트 폴더의 `repo`)의 `dev`(급한 수정이면 `main`)에서 `release/changelog.mjs release X.Y.Z`로 `vX.Y.Z 변경 기록 확정` PR을 만들고 `auto:release` 라벨을 붙인다. `다음 버전`과 `changes/`가 모두 비어 있으면 출시하지 않는다. `changes/`의 파일은 출시 PR에서 CHANGELOG로 옮겨지고 지워진다.
2. 그 PR도 위 병합 조건을 거친다.
3. 병합 커밋의 main 검사가 모두 통과하면 각 OS의 게시 단계가 CI 산출물을 받아 해시와 커밋을 대조한다. Windows는 [`autopilot-publish-windows.ps1`](../../release/autopilot-publish-windows.ps1), Mac은 [`autopilot-publish-macos.mjs`](../../release/autopilot-publish-macos.mjs)다. Mac은 4단계 대신 패키지 매니페스트의 해시와 커밋을 대조하고, 5단계에서 `agent-one-release`로 서명한다.
4. 격리 폴더에서 직전 정식판을 설치하고, 새 판으로 업데이트하고, 직전 판으로 되돌린다.
5. 자기 패키지 한 줄을 담은 체크섬에 ssh-agent의 자기 키로 서명하고, 그 커밋의 `release/allowed_signers`로 검증한다.
6. 초안에 올리고, 다시 내려받아 해시와 서명을 확인한 뒤 `--latest=false`로 게시한다. 태그가 같은 커밋을 가리키는지 확인한다.
7. 설치는 각 PC의 자동 업데이트가 일하는 Agent-One 대화를 체크포인트에서 멈추게 한 뒤 한다. [업데이트 우선 설치](update-priority.md)

어느 단계든 실패하면 출시를 멈추고 알림 대화에 이유를 알린다. 같은 번호는 두 OS 모두 같은 커밋이어야 하므로, main이 바뀌면 같은 커밋으로 한 번만 다시 시도하고 또 실패하면 그 번호를 건너뛴다. 코드 수정은 다음 출시 PR의 새 번호로 두 OS가 함께 낸다. 실패를 무시하고 게시하지 않는다.

`-CheckOnly`를 붙이면 4단계까지만 확인하고 아무것도 게시하지 않는다.

## 서명 키

Windows 키는 Windows ssh-agent에, Mac 키는 macOS 키체인의 ssh-agent에 등록돼 있어 사람이 암호를 입력하지 않는다. 그 대신 이 PC의 로그인 세션에서 실행되는 프로그램은 서명을 요청할 수 있다. 키가 노출됐다고 의심되면 [후보 접수 및 게시 절차](publication-intake.md)대로 `release/allowed_signers`에서 그 줄을 지우는 PR을 먼저 병합한다.

## 멈추기

- 모든 PC: 위 세 계정 중 한 명이 열린 이슈나 PR에 `auto:paused` 라벨을 붙인다. 라벨을 떼면 다시 돈다.
- 이 PC만: `settings.json`에 `"autopilot": "off"`를 넣는다.
- 특정 이슈만: `auto:skip` 라벨을 붙인다.
