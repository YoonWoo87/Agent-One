# 등록된 NAS 요청의 회신으로 원래 Item 대화 재개

Agent-One 뷰어 프로세스가 기존 회신 재조정 경로에서 프로젝트별 등록 요청을 읽습니다. Travel 어댑터는 Windows의 검토된 여행 저장소에서 기존 보호 `local_direct_cli status`만 호출합니다. 다른 프로젝트의 소스는 별도 등록 인증과 응답 검증을 갖춘 어댑터를 연결합니다.

등록 담당은 원래 요청 ID가 확인되면 운영 `config.json`과 같은 비공개 디렉터리의 `registered-item-replies.json`에 등록합니다. 아래 값은 형식을 보여 주는 예시입니다. 실제 값은 프로젝트 등록 원장과 Orca Item 조회에서 대조합니다.

```json
[
  {
    "source": "travel-local-direct",
    "project": "travel",
    "item": 129,
    "itemUid": "original-item-uid",
    "botId": "registered-secretary-bot-id",
    "chat": "original-travel-chat-id",
    "requestId": "11111111111111111111111111111111",
    "candidate": "2222222222222222222222222222222222222222",
    "readerRoot": "C:/reviewed/travel-checkout"
  }
]
```

기존 뷰어가 실행 중이면 별도 포트나 예약 작업 없이 설정을 다시 읽습니다. 실제 응답이 `pending`, `running`, `absent`이면 조회를 유지합니다. 일치하는 최종 회신만 원래 Item 대화에 전달합니다. 등록 항목의 요청과 후보가 교체되면 기존 항목을 검토 후 제거합니다. 이름이나 과거 배포 상태 대신 정확한 Item UID, 봇·대화 ID, 원본 요청 ID, 후보 SHA를 사용합니다.

수신 요청과 Orca 전송 ID는 전송 전에 원장에 저장됩니다. 응답이 유실되면 같은 ID의 Orca 영수증을 재조회합니다. `accepted`는 Orca가 메시지를 받은 상태입니다. `orca agent wait <요청-ID> --json`과 기존 대화의 답변을 함께 보고 실제 재개를 확인합니다. 비서는 회신을 읽고 승인된 다음 실행이 있으면 `advance_item`으로 같은 Item을 진행 중으로 옮깁니다.

검증이나 기존 회신의 단건 전달에는 다음 명령을 사용합니다. `--probe`는 확인 답변만 요청하고 운영 전달과 별도 영수증을 사용합니다.

```text
node <설치판>/packages/runtime/registered-item-replies.mjs <단일-경로-JSON> <영수증-SQLite> --probe
```

현재 Travel 어댑터의 범위는 등록된 배포 요청의 상태 회신입니다. 담당자의 별도 메시지, 이관 승인 원장, 판독 슬롯 등 다른 응답은 그 소스의 원래 식별자와 등록 경로가 필요합니다. 미등록 요청은 기존 차단 근거를 유지합니다.

등록된 사건 없이 다음 단계가 막히면 Agent-One은 같은 Item과 대화에 결속된 복구 작업을 로컬 SQLite에 저장합니다. 기존 뷰어가 원래 대화에서 원인 확인과 승인된 해결 조치를 이어가도록 깨웁니다. 뷰어를 다시 시작해도 저장된 작업을 확인하며, 전송 응답을 잃은 경우 원래 전송 ID를 사용합니다. 같은 확인 지점에서는 복구를 한 번만 시작합니다. 같은 Item에 새 등록 회신이나 새 전문 작업 결과가 들어오면 다음 차단도 처리합니다. 복구 기록이 있는 예정 Item은 이전 복구 이후의 실제 전문 작업 결과를 확인하면 원래 대화에서 다시 시작합니다. 비서는 해결 조치와 독립 단계가 남아 있는 동안 이를 실행하고, 실제 외부 조건만 남으면 원인과 조건을 기록합니다.
