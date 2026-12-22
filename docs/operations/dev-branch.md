# 개발 브랜치와 묶음 출시

2026-12-19 Windows 담당자가 결정했다. 아직 운영 전 개발 단계라 작은 수정마다 PR 검수, Mac 검사, 병합, 서명, 출시, 설치를 다 거치면 일이 너무 길어진다. 그래서 평소 수정은 `dev`에 가볍게 쌓고, 출시는 묶어서 한 번에 한다.

## 시작

이 전환 PR이 main에 병합되면 Windows 담당자(또는 그 Claude 작업)가 main의 같은 커밋에서 `dev` 브랜치를 한 번 만든다(`gh api -X POST repos/YoonWoo87/Agent-One/git/refs -f ref=refs/heads/dev -f sha=<main 커밋>`). `dev`가 없는 동안 자동 처리는 dev 동기화와 묶음 출시를 건너뛰고, main에 병합된 PR은 지금처럼 바로 출시한다. `dev`에 보호 규칙을 걸 때는 서명 담당 계정이 main을 넣는 직접 갱신(빨리 감기, 병합)을 허용해야 한다. 막히면 자동 처리가 main 커밋마다 개발 PM에게 한 번 알린다.

## 평소 수정

- 작업 브랜치는 `dev`에서 만들고 PR은 `dev` 대상으로 올린다.
- CI는 `dev` 대상 PR에서 Windows 검사만 돈다(`verify.yml`의 Windows 시험, `release-assets.yml`의 `windows` 빌드). Mac 작업은 건너뛴다.
- [GitHub 자동 처리](github-autopilot.md)는 Windows 검사가 통과하고 충돌이 없으면 검수 표식 없이 `--match-head-commit`으로 일반 병합하고 브랜치를 지운다. 검사 실패와 충돌은 지금처럼 개발 PM을 한 번 깨운다.
- 사용자가 느낄 변경은 지금처럼 `changes/<브랜치 이름>.md`에 한 줄을 적는다. 출시 때 한꺼번에 변경 기록으로 옮겨진다.
- `dev`에 푸시될 때마다 `release-assets.yml`이 Windows와 Mac 패키지를 만든다. dev 채널 PC가 이 산출물을 받는다.

## PC에서 바로 쓰기(dev 채널)

업데이트 설정의 `settings.json`(Windows는 업데이트 폴더, Mac은 개인 설정 폴더의 `updater`)에 `"channel": "dev"`를 넣으면 서명된 정식판 대신 `dev`의 최신 빌드를 설치한다.

- 그 OS 빌드(Windows는 `windows`, Mac은 `macos` 작업)가 통과한 가장 최근 `dev` 푸시를 고른다. 그 커밋이 `dev` 이력에 있는지 확인하고, CI 산출물을 내려받아 빌드 기록(`windows-core.json`, `macos-core.json`)의 커밋과 해시를 대조한다. 서명 확인은 하지 않는다.
- 신뢰 범위: 서명이 없으므로 dev에 병합될 수 있는 코드(세 담당 계정의 PR, 저장소 쓰기 권한 계정의 직접 푸시)는 검수 없이 dev 채널 PC에서 실행된다. 확인하는 것은 push 이벤트의 dev 빌드인지와 산출물이 손상되지 않았는지뿐이다. dev 채널은 개발에 쓰는 PC에만 켠다.
- 설치 절차(격리 설치 확인, DB 백업, 포인터 교체, 계약 변경 보류)는 정식판과 같다.
- 일하는 봇이 있어도 기다리지 않고, 봇을 멈추지도 않고 다음 10분 확인 때 바로 설치한다. 이 PC의 자동 처리가 dev에 병합했으면 10분을 기다리지 않고 약 1분 뒤 업데이트 작업을 바로 시작한다(Windows). 설치는 새 판본 폴더를 더하고 가리키는 곳만 바꾸므로 일하던 대화는 끊기지 않고, 다음 도구 호출부터 새 판본을 쓴다. NAS 배포가 진행 중일 때만 끝날 때까지 미룬다. 2026-12-22까지는 조용할 때를 최대 2시간 기다린 뒤 대화를 멈추게 해서, 병합하고 몇 시간 뒤에야 반영을 확인할 수 있었다.
- 설치 기록은 `dev-applied.json`에 따로 남기고 정식판 기록(`last-applied.json`)은 건드리지 않는다. 업데이트 스크립트도 설치한 dev 빌드의 것으로 바뀐다(Windows는 `After-Update.ps1`, Mac은 고른 판본의 도구를 그대로 실행). 정식판으로 돌아가면 정식판의 스크립트로 되돌아간다. 업데이트 브리핑은 정식판에서만 한다.
- 결과 상태: `dev_current`(최신 설치됨), `dev_held_for_nas`(NAS 배포가 끝나기를 기다림), `dev_build_unavailable`(통과한 빌드 없음).
- 정식판으로 돌아가려면 `channel`을 지운다. 다음 확인에서 최신 정식판을 다시 설치한다.

## 묶음 출시

- `dev`에 출시되지 않은 변경이 있고 가장 오래된 변경이 7일을 기다렸으면(자동 처리가 dev가 main보다 앞선 것을 처음 본 시각 `devPendingSince`와 보이는 dev 병합 중 이른 쪽부터 센다. 직전 dev 묶음 출시(이 PC가 PR을 만든 시각 `devCutAt`, 또는 `release:dev` 라벨이 붙은 출시 PR의 병합 시각 중 늦은 쪽)보다 이른 시각은 쓰지 않고, 급한 수정 출시는 이 시계를 되돌리지 않는다) 자동 처리가 `dev`에서 `vX.Y.Z 변경 기록 확정` PR을 만든다(`github-autopilot.mjs`의 `DEV_RELEASE_WAIT`). 직전 출시와는 1시간을 띄운다.
- 더 빨리 내려면 열린 이슈나 `dev`에 병합된 PR에 `release:now` 라벨을 붙인다(비서에게 "출시해"라고 하면 된다). 다음 확인 때 바로 만든다.
- dev 묶음 출시 PR에는 `auto:release`와 함께 `release:dev` 라벨이 붙는다. 두 PC가 이 라벨로 직전 묶음 출시를 알아본다.
- 그 출시 PR은 지금처럼 독립 검수, 양 OS 검사를 거쳐 main에 병합되고, Windows와 Mac이 각자 서명해 게시한다. 검수는 묶인 변경 전체를 본다.
- 출시되지 않은 변경은 `main...dev` 비교의 `ahead_by`로 센다.

## main과 dev 맞추기

출시 PR이나 급한 수정이 main에 들어가면 자동 처리가 main을 dev에 넣는다. dev에 새 변경이 없으면 빨리 감기(강제 아님), 있으면 병합 커밋이다. 충돌하면 개발 PM을 main 커밋마다 한 번 깨워 dev 대상 PR로 풀게 하고, 풀릴 때까지 묶음 출시는 미뤄진다. 동기화와 출시는 서명 담당 계정(`snetdori`, `YoonWoo87`)의 PC만 한다.

## 급한 결함

봇이 멈추는 급한 결함만 지금처럼 main 대상 PR로 올린다. 독립 검수와 양 OS 검사를 거쳐 병합되면 dev 변경을 섞지 않고 main에서 바로 출시 PR을 만든다. 변경 기록이 없어 낼 것이 없는 main PR(문서·CI 수정 등)은 한 번 확인한 뒤 다시 세지 않으므로 dev 출시를 막지 않는다.
