# GitHub 검토 수신 도구와 등록 절차

Agent-One의 설치판에는 `packages/runtime/receive-github-review.mjs`가 있습니다. 원래 비서 대화가 있는 호스트에서 비공개 Agent-One 저장소를 조회할 수 있는 GitHub CLI와 해당 대화에 연결된 Orca CLI를 사용합니다.

운영자가 관리하는 경로 JSON에 `issue`, `item`, `itemUid`, `chat`을 등록합니다. 같은 호스트에서 Node에 경로 JSON의 절대 경로, GitHub 댓글 ID, 영수증 SQLite의 절대 경로를 전달합니다.

```text
node <설치판>/packages/runtime/receive-github-review.mjs <경로-JSON-절대-경로> <댓글-ID> <영수증-SQLite-절대-경로>
```

같은 댓글에는 기존 영수증을 사용합니다. 전송 결과가 불확실하면 원래 대화와 영수증을 대조합니다. 새 댓글이 자동으로 도착하려면 별도로 등록된 GitHub 이벤트 수신 경로가 필요합니다.
