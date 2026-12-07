# Agent-One 후보 접수

검증 담당자는 승인된 Agent-One 수신 디렉터리의 절대 경로를 사용한다. 정확한 원격 main과 작업 브랜치의 SHA, 로컬 검증 명령과 결과를 적은 Markdown을 준비한다. 해당 근거에는 비공개 설정, 운영 원장, 사용자 자료와 키를 넣지 않는다.

```text
node release/submit-publication.mjs <checkout> <inbox> <refs/heads/work/branch> <main-sha> <candidate-sha> <verification.md>
```

접수기는 원격과 main, 작업 브랜치의 커밋을 조회한다. 같은 기준과 후보로 같은 근거를 접수하면 기존 요청 ID를 돌려준다. 완료된 요청 디렉터리에는 request.json, verification.md, candidate.bundle이 있다. 상태 pending_review는 이 수신함 기록을 가리킨다.

게시 담당자는 받은 request.json의 바이트 지문과 git bundle verify 결과를 대조한다. 기존 Agent-One 독립 검토와 게시 권한을 사용해 원격 기준, 필요한 검증 수용 여부, 양 OS 설치 파일과 기존 서명 신원을 확인한다. 각 단계의 원래 요청 ID와 원격 SHA, 서명된 릴리스, 대상 설치판의 결과를 기록한다. 실제 검토자가 접근할 수 있는 수신함과 게시 권한은 프로젝트 운영자가 연결한다.

## 기존 게시 담당에게 전달

Agent-One 등록 전달 경로는 비공개 `YoonWoo87/Agent-One` 저장소의 이슈다. `node release/forward-publication.mjs <request-directory> --preview`로 전송 내용을 점검한다. 점검된 저장소 원본 후보와 근거에는 `node release/forward-publication.mjs <request-directory>`를 실행한다. 이슈는 기존 Mac 게시 담당에 할당되며 번들과 원본 해시를 같이 전달한다. 같은 로컬 요청에서 수신 URL을 재조회하면 기존 이슈를 반환한다. 발송 응답을 잃었을 때는 기존 이슈를 대조한다. 이슈 접수는 검토 대기를 표시하며 정식판 반영은 기존 게시 담당의 검토와 서명 릴리스로 확인한다.
