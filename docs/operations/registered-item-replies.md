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

전문 작업 결과가 새로 들어왔는지는 앞선 복구의 최초 전송 시각을 기준으로 판단합니다. 이전 판본에서 최초 전송 시각이 없는 기록은 원장을 갱신한 시각 이후의 결과가 들어오면 자동 재개합니다. 기존 전송 영수증은 같은 ID로 계속 확인할 수 있습니다.

별도로 해결할 수 있는 원인은 `advance_item`의 `remediation`에 현재 목표 판본과 승인된 역할·스킬, 수행 범위·검증 기준을 지정합니다. Agent-One이 원인과 배정 ID를 Item에 기록하고 기존 역할 경로로 한 번 배정합니다. 같은 원래 배정의 회신이 확인되면 뷰어가 기존 Item 대화를 다시 열고, 비서는 `collect_role`로 결과를 확인한 뒤 다음 실제 작업을 진행합니다. 회신 없는 종료, 충돌 또는 구판 배정도 확인된 상태로 알려 후속 판단을 이어갑니다.

실행할 다음 조치와 활성 담당 작업이 없고 소유자만 정할 수 있는 결정이 필요하면 `advance_item`의 `approvalQuestion`에 구체적인 질문을 넣고 `approvalKind`에 종류를 적습니다. 종류는 `ui`(사용자에게 보이는 UI·제품 결정), `scope`(목표·범위 변경), `cost`(새 비용), `irreversible`(원본 삭제, 되돌릴 수 없는 DB 변경), `external`(외부 발송·돈), `permission`(권한 확대), `owner_action`(로그인·자료 제공처럼 소유자만 할 수 있는 조치)입니다. 종류가 없으면 `decide_yourself`로 거부되고, 비서는 추천안대로 정한 뒤 `record_decision`으로 결정과 이유를 남깁니다. `ui`, `scope`, `owner_action`은 `approvalOptions`에 2~4개 선택지를 적을 수 있습니다. 실기기 확인처럼 결과를 묻는 질문에는 "됨", "안 됨"처럼 답이 되는 선택지를 적습니다. 비서의 셸에서 `orca bot item set --ask`나 `--status needs-you`로 직접 묻는 호출은 훅이 거부합니다. `record_decision`과 근거로 닫은 Item은 하루 한 번 "Agent-One 업데이트 소식" 대화에 요약됩니다. 그 대화가 아직 없으면 요약은 생길 때까지 모아 둡니다. 질문을 올릴 때는 `prerequisite`에 승인 범위를 적습니다. `attempts`, `missing`, `prerequisite`(6000자 이하)를 채웁니다. 형식 오류는 거부하지 않고 고쳐서 카드로 올립니다. 물음표가 없거나 줄바꿈이 있는 질문, 140자 이상인 질문(카드에는 줄여 싣고 본문에 전문), 빈 `attempts`·`missing`·`prerequisite`, 맞지 않는 선택지(기본 승인·보류로)를 고치고, 고친 항목을 응답의 `normalized`에 돌려줍니다. 질문 종류가 없거나 앞선 답으로 충분한 질문은 정책이라 지금처럼 돌려보냅니다. 비서는 소유자에게 댓글로 묻지 않고 항상 이 카드로 묻습니다. 원래 Item에 Needs you 질문과 승인·보류 선택지가 표시됩니다. 명령 응답이 유실되면 같은 Item 활동에서 승인 범위, 질문, 선택지, 상태 전환을 대조합니다. 사용자의 답변은 같은 대화로 돌아오며 Item을 진행 중으로 옮깁니다. 소유자 승인은 카드 버튼, 카드 여러 답의 "질문 → 답" 줄, Item에 단 "승인"·"진행" 댓글 어느 모양이든 같은 규칙으로 인정합니다(`packages/runtime/owner-approval.mjs`). 댓글 승인은 비서의 가장 최근 요청 글에 대한 답으로 보고, 그 글에 필요한 값(스크립트 sha256, 범위 변경 확인 값)이 있어야 합니다. 요청과 승인 사이에 소유자의 다른 댓글이나 새 질문 카드가 있으면, 또는 승인 뒤 소유자가 보류·취소하면 인정하지 않습니다. `nas_script_run`과 범위 변경 등록(`register_chat_goal`의 `approvalEventId`)이 이 규칙을 씁니다. 비서는 답변을 확인하고 승인된 범위에서 다음 작업을 실행합니다. 사용자 답변으로 해결할 수 없는 외부 조건은 Item에 증거와 함께 기록합니다.

전문 역할의 배정에는 이 일이 충족하려는 완료 기준을 `criteria`에 목표의 `requiredTestIds`로 적습니다. 어느 기준에도 해당하지 않는 일은 배정이 거부되므로 별도 Item에서 다룹니다. 새 요구는 소유자가 승인한 목표 판본에 추가합니다. 같은 기준을 두 번 고치고도 통과하지 못했으면 다음 수정에는 `reassessment`가 필요합니다. 막힌 단계를 요구하는 규칙이나 사용자 지시, 앞선 수정이 실패한 이유, 이번에 달라진 점을 적습니다. 근거가 없는 단계는 빼고 원래 목표를 진행합니다. 독립 검수(`ot`)와 도서관(`wiki`) 배정에는 이 입력이 필요하지 않습니다.

해결 배정 입력은 기록 전에 검사하고, 전문 역할에 전달하기 직전에 원래 Item의 판본·상태·담당·대화를 다시 확인합니다. 재개 메시지의 전송 영수증이 유실되면 저장한 원래 대상과 본문, 요청 ID를 사용합니다. 본문이 보존되기 전의 설치판에서 이미 보낸 요청은 원래 요청 ID의 읽기 전용 상태를 조회합니다.

원래 대화에 기존 Orca Run이 있으면, Orca가 해당 총괄 대화의 Run으로 확인한 경우에만 같은 Item의 해결 배정에 사용합니다. 이 재사용은 해당 해결 배정 범위에 적용합니다.

이전 배정을 이어갈 때는 같은 목표·역할의 실제 회신을 먼저 확인합니다. 참조가 거부되면 해당 값을 정정해 같은 원인에 대한 해결 배정을 다시 접수할 수 있습니다.

## 프로젝트의 NAS 직접 배포 등록

운영 `config.json` 옆의 관리자 관리 파일 `nas-deployment.json`에 연결을 등록합니다. 키는 현재 `v2`, `v3`, `travel`입니다. 다른 프로젝트의 실제 배포 경로는 소유자와 접수·상태 계약을 확인한 후 전용 어댑터를 추가합니다.

각 프로젝트의 필드는 다음과 같습니다.

| 필드 | 내용 |
|---|---|
| `bot` | 프로젝트 비서의 Orca 봇 ID. 대화와 모델은 고정하지 않으며 기존 설정의 `chat` 값은 사용하지 않음 |
| `readerRoot` | 관리자 관리의 신뢰 배포 CLI 체크아웃 절대 경로 |
| `python` | 새 요청 접수에 필요한 관리자 승인 Python 실행 파일의 절대 경로. 기준판과 기존 요청 조회만 할 때는 생략 가능 |
| `clientConfig` | V3의 선택 항목. 기존 보호 클라이언트 설정의 절대 경로 |
| `anchoredSubmit` | 세 CLI의 기준 SHA 검사를 적용한 설치를 확인한 뒤 true로 전환 |
| `fixedRequestId` | V3의 고정 요청 ID 지원을 확인한 뒤 true로 전환 |
| `approved` | 정확 후보 SHA별 `itemUid`, `main`, `active`, `checkout`, `localReport` 및 여행의 `bundle` 경로. 여행은 PC에서 빌드한 결과물을 `artifact`(`path` 절대 경로, `sha256`)로 더할 수 있음 |
| `history` | 기존 정확 NAS 요청 ID별 원래 `itemUid`, `candidate`. 조회에 사용 |
| `scriptRunner` | 선택 항목. `nas_script_run`이 쓰는 NAS 관리 실행기. `python`(절대 경로), `runner`(pc-nas-admin.py 절대 경로), `runnerSha256` |

읽기 전용 전환에서는 `approved`를 생략하고 `anchoredSubmit`을 false로 둡니다. 배포 코드는 `readerRoot`의 검토된 도구에서 불러오며 작업 폴더인 `checkout`에서 정확 후보 Git 객체를 준비합니다. 도구의 관리자 설정은 담당자가 관리하고, 비서나 후보 소스에는 수정 권한을 주지 않습니다.

여행 후보에 `artifact`를 등록하면 접수 명령에 `--artifact <경로> --artifact-sha256 <해시>`가 붙고, NAS는 빌드하지 않고 받은 결과물을 씁니다. Agent-One은 보내기 전에 파일의 SHA-256을 다시 계산해, 파일이 없거나 다르면 NAS에 보내지 않고 `artifact_mismatch`를 돌려줍니다. `artifact`가 없으면 지금처럼 NAS가 빌드합니다. `readerRoot`의 CLI가 두 인수를 지원하는 판인지 확인한 뒤에만 등록합니다. 지원하지 않는 판이면 접수가 PC에서 `submission_rejected`로 거절되고 NAS에는 아무것도 가지 않습니다.

승인된 후보는 `approved`의 `itemUid`에 적힌 Item을 소유한 비서만 그 Item의 대화에서 접수할 수 있습니다. 비서의 모델이나 대화를 바꿔도 프로젝트 등록은 그대로 사용합니다. 이미 접수한 요청이 있는 Item은 그 요청을 접수한 대화에서 이어갑니다.

원래 대화에서 `nas_deploy_preflight`를 호출해 연결과 NAS 기준판을 확인합니다. 확인된 후보는 `nas_deploy_submit`으로 접수합니다. 접수 뒤에는 Agent-One이 원래 ID의 상태를 추적합니다. 연결이 끊겨도 이 도구는 기존 요청의 조회만 실행합니다. `submission_unconfirmed`가 반환되면 기존 보호 원장과 공식 복구 경로에서 원래 ID를 대조합니다. 요청이 없음을 확인하기 전에는 새 접수가 필요하다고 판단하지 않습니다.

여행 배포가 `failed`로 끝났으면 NAS가 이전 판으로 돌아온 것을 확인한 상태입니다. 원인을 해소한 뒤 같은 후보에 `retryOf`로 그 요청 ID를 넣어 `nas_deploy_submit`을 부르면 새 요청 ID로 다시 접수합니다. 새 커밋이나 후보 재등록은 필요하지 않습니다. 운영 판이 승인한 기준과 다르거나, 다른 요청이 진행 중이거나, 같은 후보가 이미 두 번 실패했으면 접수하지 않습니다. `recovery_required`는 복귀가 확인되지 않은 상태이므로 공식 복구가 먼저입니다. V2와 V3 NAS는 같은 커밋이면 원래 요청을 돌려주므로 해당하지 않습니다.

새 접수에는 후보가 수정할 수 없는 위치의 Python 실행 파일을 등록하고 `nas_deploy_preflight`의 `submissionEnabled`가 true인지 확인합니다. Windows 로컬 경로에는 드라이브 문자도 포함합니다. 원래 Item에 열린 사용자 결정이 있으면 기존 요청은 조회할 수 있고 새 요청은 결정이 끝날 때까지 접수하지 않습니다.

### NAS 관리 스크립트 실행

앱 서버·접속문 교체처럼 웹 배포 서비스 밖의 운영 쓰기는 `nas_script_run`으로 실행합니다. Orca의 Claude 봇 대화는 자동 모드 안전장치가 비서 지시만으로 하는 운영 쓰기를 거부하므로, 실행은 Agent-One 코드가 합니다.

되돌릴 수 있는 작업은 비서가 묻지 않고 `ownDecision: true`로 부릅니다. Agent-One은 다음을 모두 확인합니다.

- 스크립트 sha256이 PM 회신의 `operationScripts`에 있습니다.
- 같은 항목에 `rollbackScript`와 `checkScript`가 있고 파일 해시가 맞습니다. `writes`가 `false`인 읽기 스크립트에는 둘이 필요하지 않습니다.
- 데이터 삭제, 계정 권한 변경, 외부 발송으로 보이는 명령이 없습니다. 있으면 `owner_approval_required`를 돌려줍니다. 이 확인은 글자 대조라 모든 경우를 잡지 못하므로, 비서 지침도 같은 일을 소유자에게 묻게 합니다.

적용이나 적용 뒤 확인이 실패하면 `rollbackScript`를 실행하고 `rolled_back`을 돌려줍니다. 적용됐는지 알 수 없으면(`apply_unconfirmed`) 되돌리지 않습니다. 스크립트가 운영을 바꾸지 않고 멈췄으면 되돌릴 것이 없으므로 `rollbackScript`를 실행하지 않습니다. 결과는 하루 요약에 실립니다.

그 밖의 작업은 소유자 승인을 받습니다.

1. 비서는 `advance_item`의 `approvalQuestion`(`approvalKind` `operation`)으로 묻고, `prerequisite`에 스크립트마다 sha256 64자 전체, 효과, 되돌리는 방법을 적습니다.
2. 소유자가 승인으로 답하면 비서는 그 답 이벤트 ID를 `approvalEventId`로 넘겨 `nas_script_run`을 부릅니다.
3. Agent-One은 답이 소유자의 승인이고 그 질문 글에 sha256이 있는지, 파일 해시와 `scriptRunner.runnerSha256`이 맞는지 확인합니다. 확인한 바이트의 사본을 실행하고, 같은 승인·같은 스크립트는 아래 규칙에 맞을 때만 다시 실행합니다. 같은 NAS에 열린 웹 배포 요청이 있으면 실행하지 않습니다.

#### 같은 스크립트를 다시 실행하는 규칙

비서가 정한 스크립트, 소유자가 승인한 스크립트, 등록 운영 절차가 모두 같은 규칙을 씁니다. 끝난 상태마다 예외를 두지 않고, 운영에 남은 영향(`effect`) 하나로 정합니다.

| 영향 | 끝난 상태 | 같은 값으로 다시 실행 |
| --- | --- | --- |
| `unchanged` 바꾸지 않은 것이 확인됨 | PM이 `writes` false로 회신하고 쓰는 명령이 없는 읽기 스크립트 | 횟수 제한 없음 |
| `unchanged` | 마지막 출력 줄이 `{"state":"refused"}`이고 0이 아닌 코드로 끝남 | 모두 3번까지 |
| `unchanged` | 마지막 출력 줄 JSON에 `"production_unchanged":true`(사본 연습). 성공과 실패 모두 | 모두 3번까지 |
| `undone` 되돌린 것이 확인됨 | `rolled_back` | 모두 3번까지 |
| `applied` 바뀜 | 0으로 끝남 | 안 함 |
| `unknown` 모름 | 위의 말 없이 실패, `apply_unconfirmed`, `rollback_failed`, `runner_failed`, `transport_timeout`, `transport_error`, 끝난 기록 없음(`running`), 그 밖의 모든 상태 | 안 함 |

바꾸지 않았다는 말은 스크립트가 스스로 알린 값이며, Agent-One이 NAS를 따로 대조하지는 않습니다. 실행 중인 스크립트는 읽기 스크립트여도 겹쳐 실행하지 않습니다.

`scriptRunner`가 없으면 `script_runner_not_registered`를 돌려주고 아무것도 실행하지 않습니다.

### 등록 운영 절차(배포마다 되풀이하는 운영)

앱 서버 교체처럼 배포마다 되풀이하는 운영은 스크립트를 매번 새로 쓰면 해시가 바뀌어 소유자 승인을 매번 다시 받게 됩니다(2026-12-20 점검: 같은 교체 승인 8번). 그래서 고정 템플릿을 한 번 등록해 씁니다.

1. PM은 프로젝트 저장소의 고정 위치에 템플릿을 둡니다. 배포한 40자 커밋이 들어갈 자리에 `{{AGENT_ONE_CANDIDATE}}`를 쓰고, 실패하면 스스로 이전 판으로 복귀하게 만듭니다. 회신의 `operationTemplates`로 작업 이름·경로·sha256·쓰기 여부·효과·되돌리기를 넘깁니다.
2. 회신에 작업 이름, sha256, 효과, 자동 복귀가 모두 있으면 비서는 묻지 않고 `ownDecision: true`로 `register_nas_operation`을 부릅니다. `owner_approval_required`가 오면 `advance_item`의 `approvalQuestion`(`approvalKind` `operation`)으로 한 번 묻고, 소유자가 승인하면 그 답 이벤트로 `register_nas_operation`을 부릅니다. Agent-One은 요청 글에 작업 이름과 템플릿 sha256 전체가 있는지, 파일 해시와 자리표시가 맞는지 확인하고 템플릿 바이트를 원장(`runtime_nas_operation`)에 보관합니다.
3. 이후 배포마다 비서는 묻지 않고 `nas_operation_run`을 부릅니다. Agent-One은 그 커밋이 같은 프로젝트에서 NAS 배포에 성공한 후보인지 확인하고, 보관한 템플릿에 커밋을 넣은 사본을 등록 실행기로 실행합니다. 같은 Item·작업·템플릿·커밋은 한 번만 실행합니다. 위와 같이 쓰기 전에 거절된 실행은 모두 3번까지 다시 할 수 있습니다. NAS가 바쁘면 차례 줄에 서고 비면 대화를 깨웁니다.
4. 템플릿을 고치면 새 판을 같은 조건으로 다시 등록합니다. `nas_operation_list`로 등록된 작업을 볼 수 있습니다.

루트 승인, 이미지 서명, 운영 기동·복귀, 실제 NAS 문의의 권한은 원래 프로젝트에 유지합니다. 소스별 최종 응답은 원래 대화로 전달되며 운영 활성 SHA와 헬스를 기존 경로로 대조해야 운영 반영을 완료 처리합니다. Agent-One 본체 서명 설치는 본체 게시 절차를 사용합니다.
## Travel의 시험 전용 보호 회신

적격 Travel 운영자는 실제 보호 원장에 시험 요청이 접수된 뒤 Agent-One 운영 설정 `nas-deployment.json`의 `travelTrial` 배열에 그 회신 경로를 등록합니다. 기존 `travel` 배포 경로는 같은 설정의 기존 키를 사용합니다. 각 시험 경로는 다음 값을 고정합니다.

- `requestId`는 실제 보호 ID, `reviewParent`는 별도의 자료 심사 부모 ID입니다.
- `item`, `itemUid`, `chat`, `botId`는 원래 Orca Item과 비서 대화를 고정합니다.
- `controller`, `issuer`, `phase`, `candidate`, `imageDigest`, `inputSha256`는 권위 발급자와 단계의 정확 입력을 고정합니다. 조작은 `travel-item129-test-controller`입니다.
- `reader`는 기존 보호 원장에 인증해 읽는 실행 파일의 절대 경로입니다. `readerSha256`로 파일을, `publicKey`와 `publicKeySha256`로 발급자의 Ed25519 SPKI를 대조합니다. 개인 서명 키는 발급자에게 있습니다.

Agent-One은 등록된 판독기의 `status --request <requestId>`만 호출합니다. 응답은 `receipts` 배열이며 각 항목은 `original`의 Base64 바이트와 `envelope`의 `key_id`, `claims`, `signature`를 담습니다. 발급자는 `agent-one-travel-protected-reply.v1` 뒤 NUL과 정렬한 ASCII JSON `{"claims":...,"key_id":...}`를 서명합니다. claims는 위 등록값의 snake_case 필드와 `project`, `operation`, `receipt_id`, `state`, `original_sha256`, `previous_sha256`를 담습니다. 첫 항목의 `previous_sha256`는 null이고 이후에는 직전 서명 메시지의 SHA-256입니다. Item 번호 키는 `item_number`이며 `chat`은 원래 대화 ID입니다.

서명이 확인된 `registered` 또는 `running` 상태에서만 대기합니다. 최종 성공, 거절, 실패, 회수 필요와 이후 독립 회수를 원래 바이트와 함께 보존합니다. 같은 원래 요청과 단계 결과에는 하나의 Orca 전송 ID를 재사용합니다. 회신 접수와 독립 턴 완료는 `agent wait`의 원래 ID로 구분합니다. 원래 비서 대화에서는 `nas_deploy_status`에 프로젝트 `travel`과 정확 요청 ID를 전달합니다. 권한 있는 제공자와 실제 요청이 준비되면 같은 Item에서 독립 수용을 검증합니다.

`nas_deploy_status`의 `state`는 서명된 시험 결과입니다. `turns` 배열은 각 결과를 전달한 Orca 요청 ID와 원래 대화의 처리 상태를 보여 줍니다. `delivery_unconfirmed`는 전송 접수 확인 전, `turn_unconfirmed`는 접수 후 원래 턴의 종료 확인 전입니다. 종료가 확인되면 `resumed` 또는 `turn_failed`와 실제 `turnOutcome`을 보관합니다. 판독기 연결이 끊긴 동안에는 저장된 서명과 원문을 다시 검증해 이미 확인한 최종 결과를 조회할 수 있습니다.

## 원래 Item에서 외부 차단과 인계 확인

외부 담당자만 해결할 수 있는 차단은 원래 Item 소유자가 남긴 댓글로 확인한다. 소유자는 다음 예시처럼 한 줄 JSON 댓글로 명시적으로 확인한다. 키 순서와 공백 없는 형식을 지키고 실제 Item UID, 외부 담당자, 부족한 근거와 재개 조건을 넣는다.

```json
{"state":"external_block_confirmed","itemUid":"example-item","owner":"Release team","missing":"Export permission","prerequisite":"Registrar receipt"}
```

이 댓글이 Item의 최신 이벤트(`lastEventId`)일 때만 새 차단을 적용한다. 이후 댓글이나 상태 변경이 생기면 소유자가 현재 근거를 새 댓글로 확인해야 한다. 이미 같은 근거로 처리한 예정 Item은 버전이 같으면 저장된 결과를 돌려준다. 비서는 `advance_item.externalBlock`에 그 댓글의 이벤트 ID와 담당자를 전달한다. Agent-One은 같은 Item과 현재 버전의 기록을 대조한다. 비서가 작업 중이면 현재 Item 버전과 확인 요청을 보존하고, 턴 종료 시 원래 근거를 다시 읽는다. 읽기가 일시적으로 실패하면 요청을 보존한다. 턴 종료 또는 유휴 상태에서 활성 작업·예약·사용자 질문·공식 대기가 없을 때만 "Agent-One 막힘" 메모를 단 대기로 표시한다. 소유자가 확인한 외부 차단은 1시간 재확인 질문을 다시 하지 않는다. 같은 근거로 진단을 반복하지 않는다.

응답이 유실된 인계는 `failedFollowupId`로 원래 시도를 추적한다. 비서는 `undeliveredLinks`로 같은 후보에 속한 미전송 PM·OT 배정과 수집된 실제 회신을 대조할 수 있다. 독립 검수의 재개는 `resumeBlockedTask`에 원래 Task·Run·배정을 연결하고, 소유자 승인이 필요하면 해당 Item의 승인 이벤트를 검증한다. 원래 전송 결과가 불명확하면 새 Task나 외부 요청을 보내지 않는다.

같은 후보·실패 관찰·수정 지시의 재작업을 다시 요청하면 `assign_rework`가 기존 배정 ID와 기록된 상태를 돌려줍니다. 비서는 그 ID로 배정을 이어서 조회합니다. 새 관찰이나 다른 보완 접근으로 요청하면 새 배정이 가능합니다. 기존 대화가 닫혀 전달 전 차단된 배정은 원래 대화 상태가 확인된 경우에 새 대화를 지정하여 이어갑니다.

## 작은 수정 여러 개를 한 번에 처리할 때

같은 프로젝트의 작은 수정은 Item 하나에 목록으로 모으고 개발 PM 배정 하나로 끝냅니다. PM은 수정마다 커밋을 나누고 고친 부분의 시험은 마지막에 한 번 합니다. 오래 걸리는 수정은 회신의 `release.leftOut`에 이유와 함께 적어 빼고 나머지를 먼저 묶음에 싣습니다.

Agent-One은 비서 대화에 새 예정 Item이 생기고 5분 동안 변화가 없으면 그 대화의 예정 Item 목록을 한 번에 보여 줍니다. 비서는 작은 수정을 합치고, 큰 기능은 바로 배정하고, 다른 Item의 결과가 꼭 필요한 일만 `waitForItem`으로 기다리게 합니다. 이미 보여 준 Item만 남아 있으면 다시 깨우지 않습니다.

## 고친 것을 모아 한 번에 배포할 때

수정 Item은 검증이 끝나면 배포 묶음에 넘기고 닫습니다. 배포는 프로젝트마다 하나뿐인 배포 Item이 맡습니다. 목록은 Agent-One 원장에 있고 배포 Item의 `item_progress` 결과 `release`에 나옵니다.

1. 비서가 배포 Item을 만들고 `release_bundle`의 `open`으로 묶음을 엽니다. 한 프로젝트에 열린 묶음은 하나입니다.
2. PM이 수정을 묶음 브랜치에 합치고 시험한 뒤 회신의 `requiredOutputs.release`에 커밋과 `testsPassed`를 적습니다.
3. 비서가 `complete_existing_item`에 `release`를 넣어 수정 Item을 닫습니다. Agent-One은 이 Item이나 배포 Item의 PM 회신에 그 커밋과 시험 통과가 있는지 대조합니다. 한 회신으로 여러 수정을 함께 실을 수 있습니다. 닫는 글에는 "검증 끝, 다음 배포에 포함"과 배포 Item 번호가 남습니다. 이때 이 Item을 기다리던 Item도 깨어납니다.
4. 첫 수정이 실린 지 24시간이 지나거나 비서가 `ready`를 부르면 배포 Item의 대화를 깨웁니다. 잠그지 않으면 하루에 한 번 다시 알립니다.
5. 비서가 `lock`으로 배포할 커밋을 고정합니다. 그 뒤에 끝난 수정은 새 배포 Item에 싣습니다.
6. 아래 두 길 가운데 맞는 길로 배포를 한 번 하고 수정마다 `record`로 결과를 적습니다. `applied`는 운영에서 확인함, `excluded`는 이번 배포에서 뺌, `rolled_back`은 이전 판으로 되돌려 운영에 없음을 뜻합니다. 뺀 수정에는 이어서 고칠 새 Item 번호(`followUpItem`)가 필요합니다.
7. 모든 수정이 `applied`나 `excluded`일 때만 배포 Item을 닫을 수 있습니다.

검증과 배포는 변경의 위험에 따라 두 길로 나눕니다(2026-12-23 소유자 결정).

| 길 | 해당하는 변경 | 배포 전에 하는 일 |
| --- | --- | --- |
| 빠른 길 | 이전 판으로 되돌릴 수 있는 웹 화면, 문구, 버그 수정 | 고친 부분의 시험과 타입 검사. 전체 시험은 배포한 날 밤에 한 번 |
| 보통 길 | 로그인, 권한, 사용자 동의, 돈, DB, 외부 발송, 앱 새 버전 | 잠근 커밋에서 전체 시험, 앱 파일, 독립 검수를 동시에 한 번씩 |

`testsPassed`는 이번 수정으로 새로 생긴 실패가 없다는 뜻입니다. 예전부터 있던 실패는 회신의 `tests`에 적고 다른 Item에서 고칩니다. DB 구조 변경, 데이터 이전과 삭제, 앱 서명과 게시는 백업, 독립 검수, 소유자 승인 기준을 그대로 지킵니다.

닫힌 수정 Item은 다시 열지 않습니다. 소유자가 Orca에서 배포 Item을 직접 닫으면 아직 나가지 않은 수정은 같은 프로젝트의 다음 묶음을 열 때 옮겨집니다. 정식 업무로 묶인 Item(`bind_formal_item`)도 `release`를 넣으면 묶음에 싣고 닫습니다. 이때 독립 검수와 운영 확인은 배포 Item이 맡습니다. `release` 없이 닫을 때는 기존 완료 절차를 그대로 씁니다. 묶음 원장은 설치 PC마다 따로 있습니다.

## 소유자가 목표의 완료 기준을 변경할 때

같은 목표에서 목적이나 필수 시험을 바꿀 때 비서는 원래 Item 대화에서 `goal_status`에 `goalId`와 `proposedRevision`을 전달합니다. 제안에는 바로 다음 `revision`, 새 `objective`, 전체 `requiredTestIds`를 적습니다. 반환된 `revisionProposal.previous`와 `proposed`를 소유자에게 보여 주고, 어떤 시험을 추가하거나 제외하는지 설명합니다. 제안 조회만으로 기준선이 바뀌지는 않습니다.

소유자에게는 질문 카드로 묻습니다. `advance_item`에서 `approvalKind`를 `scope`로 하고 `approvalOptions`의 첫 선택지로 `confirmation`을 그대로 넣습니다(이 문구만 40자 제한에서 제외). Agent-One은 이 문구를 카드 본문의 "범위 변경 확인 값" 줄로 옮기고 첫 버튼을 "승인"으로 바꿔 올립니다. 소유자가 "승인"을 누르면, 확인 문구가 본문에 있는 그 질문의 첫 선택지를 고른 답이므로 확인 문구를 고른 것과 같이 인정됩니다. 소유자가 `confirmation` 한 줄을 그대로 댓글로 남겨도 됩니다. 다른 선택지나 다른 문구를 고른 답은 인정하지 않습니다. 비서는 그 답의 이벤트 ID를 `approvalEventId`로 넣어 같은 내용으로 `register_chat_goal`을 호출합니다. 승인 답 뒤에 비서 댓글이나 Orca 기록이 붙어도 되지만, 소유자의 다른 행동이나 새 질문이 뒤따르면 최신 승인이 아니므로 거절합니다. 원래 비서·대화·Item·목표 판본과 일치할 때 새 기준선과 승인 영수증이 함께 기록됩니다. 소유자에게 확인 문구를 복사해 붙이라고 요청하지 않습니다. 이후에 `submit`으로 새 판본의 산출물을 제출합니다. 원래 기준을 그대로 적용하는 보완은 `assign_rework`와 `replace_candidate`를 사용합니다.

원래 Item과 대화 연결이 저장되지 않은 과거 목표는 기존 판본에서 계속 사용할 수 있습니다. 해당 목표에서 원래 소유자의 승인을 확인할 수 없으므로 새 판본 등록은 보류됩니다.

## 개발 PM이 이전 후보를 회신했을 때

보관된 현재 후보의 검토 배정에서 개발 PM이 `candidate_id`에 같은 목표의 이전 후보 해시를 적으면 `collect_role`이 회신을 차단 상태로 표시합니다. 비서는 현재 배정에 고정된 후보를 확인하고 같은 목표 판본에서 `reassign_role`로 검토를 다시 맡깁니다. 정정된 PM 회신과 현재 후보의 독립 OT가 모두 확인되면 수락을 검토합니다.

## 증거를 보완해 목표를 다시 검토할 때

PM과 독립 OT가 시험을 `PASS`로 기록할 때는 기대했던 결과와 실제 관찰한 결과를 모두 적습니다. 기대값이나 관찰값이 공백뿐인 기존 PASS는 새 수락의 근거로 집계하지 않습니다. `goal_status`의 `incompleteEvidenceIds`로 해당 기록을 찾고, 같은 기준으로 확인한 기대값과 관찰값을 새 근거로 제출합니다. 아직 수락되지 않은 과거 목표에서 독립 OT의 빈 PASS 인용이 남아 있으면, 이미 접수된 원래 회신을 보존하고 비서가 같은 후보의 독립 검수를 다시 배정할 수 있습니다. 새 검수 배정은 거기에서 관찰한 유효 근거를 인용합니다. 이전에 확정된 수락과 보고 영수증은 원래 업무 기록으로 조회합니다.
