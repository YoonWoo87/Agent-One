# GitHub 검토 수신 도구와 등록 절차

Agent-One의 설치판에는 `packages/runtime/receive-github-review.mjs`가 있습니다. 원래 비서 대화가 있는 호스트에서 비공개 Agent-One 저장소를 조회할 수 있는 GitHub CLI와 해당 대화에 연결된 Orca CLI를 사용합니다.

운영자가 관리하는 경로 JSON에 `issue`, `item`, `itemUid`, `chat`을 등록합니다. 같은 호스트에서 Node에 경로 JSON의 절대 경로, GitHub 댓글 ID, 영수증 SQLite의 절대 경로를 전달합니다.

```text
node <설치판>/packages/runtime/receive-github-review.mjs <경로-JSON-절대-경로> <댓글-ID> <영수증-SQLite-절대-경로>
```

같은 댓글에는 기존 영수증을 사용합니다. 수신 도구는 Orca 요청 ID를 전송 전에 보존합니다. 전송을 시작하기 전 중단이 확인된 경우 기존 요청을 재개할 수 있습니다. 전송을 시작한 뒤 응답을 잃으면 같은 요청의 Orca 영수증만 조회합니다. 옛 판본의 미완료 기록처럼 요청 ID가 없거나 영수증을 찾지 못하면 `delivery_unconfirmed`를 유지합니다.

자동으로 수신하려면 Orca Cloud에서 해당 저장소를 연결하고 검토 이슈와 등록 검토자에 제한한 `github.comment` 규칙을 사용합니다. 등록 뒤 발생한 사건의 원본 댓글 ID로 수신 도구를 실행합니다. 이미 작성된 댓글을 운영자가 직접 대조해 전달한 경우에는 새 자동 수신의 실행 근거와 구분합니다.
