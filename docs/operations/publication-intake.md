# Agent-One 후보 접수

검증 담당자는 승인된 Agent-One 수신 디렉터리의 절대 경로를 사용한다. 정확한 원격 main과 작업 브랜치의 SHA, 로컬 검증 명령과 결과를 적은 Markdown을 준비한다. 해당 근거에는 비공개 설정, 운영 원장, 사용자 자료와 키를 넣지 않는다.

```text
node release/submit-publication.mjs <checkout> <inbox> <refs/heads/work/branch> <main-sha> <candidate-sha> <verification.md>
```

접수기는 원격과 main, 작업 브랜치의 커밋을 조회한다. 같은 기준과 후보로 같은 근거를 접수하면 기존 요청 ID를 돌려준다. 완료된 요청 디렉터리에는 request.json, verification.md, candidate.bundle이 있다. 상태 pending_review는 이 수신함 기록을 가리킨다.

게시 담당자는 받은 request.json의 바이트 지문과 git bundle verify 결과를 대조한다. 기존 Agent-One 독립 검토와 게시 권한을 사용해 원격 기준, 필요한 검증 수용 여부, 양 OS 설치 파일과 기존 서명 신원을 확인한다. 각 단계의 원래 요청 ID와 원격 SHA, 서명된 릴리스, 대상 설치판의 결과를 기록한다. 실제 검토자가 접근할 수 있는 수신함과 게시 권한은 프로젝트 운영자가 연결한다.

## Windows 담당자의 병합과 본체 게시

Windows 프로젝트 담당자 `snetdori`는 현재 `main`과 정확한 PR 후보를 대조하고, 상대 담당자의 독립 검토와 양 OS 필수 검사를 확인한 뒤 일반 병합한다. 병합된 정확한 커밋에서 macOS arm64와 Windows x64 본체 패키지를 생성하고, 기존에 등록된 Agent-One Ed25519 서명 신원으로 체크섬에 서명해 함께 정식판으로 게시한다. 게시한 릴리스의 태그, 대상 커밋, 두 패키지의 해시와 서명을 다시 확인해 원래 요청에 기록한다.

이 위임은 [저장소 작업 규칙](../../AGENTS.md)에 따른다. Dashboard 게시, 각 PC의 설치 전환, 운영 설정 및 서명 권한 변경은 해당 작업의 승인 절차를 따른다. 서명은 기존에 허용된 키 또는 서명 서비스에서 수행한다.

## 등록 이슈로 전달

Agent-One 등록 전달 경로는 비공개 `YoonWoo87/Agent-One` 저장소의 이슈다. `node release/forward-publication.mjs <request-directory> --preview`로 전송 내용을 점검한다. 점검된 저장소 원본 후보와 근거에는 `node release/forward-publication.mjs <request-directory>`를 실행한다. 이슈는 통지를 위해 Mac 프로젝트 담당자 `YoonWoo87`에게 할당되며 번들과 원본 해시를 같이 전달한다. 교차 검토가 끝난 Windows 위임 작업의 병합과 게시는 `snetdori`가 진행한다. 같은 로컬 요청에서 수신 URL을 재조회하면 기존 이슈를 반환한다. 발송 응답을 잃었을 때는 기존 이슈를 대조한다. 이슈 접수는 검토 대기를 표시하며 정식판 반영은 서명된 릴리스로 확인한다.
