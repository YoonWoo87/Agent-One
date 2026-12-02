# Windows 배포와 운영

Windows 설치물은 검토한 Git 커밋에서 생성합니다. 비서와 독립 OT 도구는 같은 원장을 읽고 각자 승인된 명령만 실행합니다. 개인 설정과 SQLite는 설치 디렉터리 밖의 Windows 로컬 드라이브에 둡니다. 개인 NAS 주소와 계정 참조는 이 설정에만 저장합니다.

## ZIP 생성과 검증

```powershell
pwsh -NoProfile -File release/bundle-windows.ps1 -Commit $Commit -NodeVersion $NodeVersion -OrcaVersion $OrcaVersion -Output $Zip
```

배포자는 검토한 커밋과 ZIP 및 매니페스트 SHA-256을 승인된 경로로 전달합니다. 설치할 Windows에서 ZIP의 해시를 먼저 확인하고 새 폴더에 압축을 풉니다. 동봉된 `manifest.sha256`도 승인된 값과 대조한 뒤 설치합니다.

## Orca 첫 설정

다운로드한 ZIP에서 `platform/windows/setup.ps1`을 실행하면 검증판 설치부터 기존 봇 확인, 누락된 봇의 생성 카드 요청, 역할 지침과 고정 스킬 배치, 전용 MCP 등록과 설정시험까지 이어집니다. 기존 BISEO가 있으면 그 봇의 Home으로 한 번만 생성 요청을 보냅니다. 다른 기존 봇에게 맡기려면 `-ProvisioningBot`에 그 봇의 이름을 지정합니다. 기존 봇이 전혀 없으면 Orca에서 `Agent-One BISEO`를 한 번 만든 뒤 설치 설정을 실행합니다. 누락된 봇은 Orca 카드에서 소유자가 승인합니다. 같은 표시명의 로컬 봇을 다시 만들지 않습니다. 표시 이름이 다른 경우 `-BotNames @{secretary='내 비서'}`처럼 명시할 수 있습니다.

```powershell
$Package = Join-Path $Distribution 'package'
$Runtime = @{ Root=$Install; NodePath=$Node; OrcaPath=$Orca }
$ViewerPassword = Read-Host '개인 뷰어 비밀번호' -AsSecureString
$Setup = @{
    ConfigPath=$Config; Package=$Package; ManifestSha256=$ManifestSha256
    OwnerSettings=$OwnerInputs; ReportWorkspace=$OrcaWorkspace; ApprovalWaitSeconds=300
    PortResolver=$ResolveProjectPorts; ViewerPassword=$ViewerPassword
}
& (Join-Path $Distribution 'platform/windows/setup.ps1') @Runtime @Setup
```

새 사용자는 아래 설정 예에서 `producerId`와 `evaluatorId`를 뺀 소유자 입력 JSON을 준비해 `-OwnerSettings`로 넘깁니다. 사용할 기존 보고 Run이 있으면 `report`에 지정합니다. 새 보고 Run이 필요하면 `report`를 생략하고 `-ReportWorkspace`에 Orca에 등록된 본인의 로컬 작업 폴더 절대 경로를 지정합니다. 설정 스크립트가 전용 터미널과 Run, Orca 실제 봇 ID를 사용해 Windows의 소유자 전용 폴더에 `-ConfigPath`를 생성합니다. 기존 개인 설정은 재사용합니다.

재실행 시 요청한 생성 카드, 같은 지침·스킬 파일과 도구 등록을 재사용합니다. `waiting_for_seed_bot`, `waiting_for_report_route`, `waiting_for_bot_approval`, `waiting_for_private_config`가 표시되면 해당 소유자 설정을 마치고 이어갑니다. `offer_unconfirmed`이면 지정된 봇의 Home에서 실제 수신을 먼저 확인합니다. `skills_pending`이면 역할별 `unavailableSkills`를 확인합니다. 비공개 원전에는 승인된 GitHub 계정의 CLI 로그인이 필요합니다. 다운로드 문제를 해결한 뒤 새 절대 경로를 `-SkillStage`에 전달해 다시 준비할 수 있습니다.

`ready`는 개인 NAS와 로컬 원장, 보고 수신함 명의, 두 MCP의 실제 초기화 및 권한별 도구 목록, 사설 원문 경로의 소유자 인증을 모두 확인한 상태입니다. NAS의 기존 승인 디렉터리와 Windows SMB 인증, Orca 및 Tailscale 로그인은 소유자에게 속합니다. `-PortResolver`를 지정하면 등록된 루프백 뷰어를 시작하거나 재사용하고, 로그인된 이 PC의 사설 Tailscale Serve에 전용 경로를 추가하거나 확인합니다. 이미 별도 승인된 사설 연결이 있는 경우 그 경로를 사용합니다. 올바른 암호 입력 전에는 `waiting_for_viewer_verification`에서 기다립니다.

각 봇의 **봇 설정 → 스킬**에는 역할별 스킬이 표시됩니다. **봇 설정 → 도구**에서 BISEO에는 생산자용 `agent-one`, 독립 OT에는 평가자용 `agent-one-ot`가 표시됩니다. 나머지 역할은 계획된 스킬, 승인된 Orca 공용 도구와 역할별 선택 연동을 사용합니다. 도서관은 개인 원본 조회가 필요한 경우 승인된 프로젝트 범위로 BISEO의 검색에 위임합니다. 설정시험은 실제 사용자 목표의 수락, 보고 발신과 휴대폰 열람을 검증하는 I02 실사용 시험과 별개입니다.

## 개별 설치 명령

```powershell
$Manager = Join-Path $Distribution 'platform/windows/manage.ps1'
$Package = Join-Path $Distribution 'package'
$Runtime = @{ Root=$Install; NodePath=$Node; OrcaPath=$Orca }
& $Manager -Action Install @Runtime -Package $Package -ManifestSha256 $ManifestSha256
& $Manager -Action Diagnose @Runtime
```

## 개인 설정과 실행

`config.json`과 상위 디렉터리의 소유자는 실행 계정이어야 합니다. 현재 사용자, SYSTEM, Windows Administrators 외에는 허용 ACL이 없어야 합니다. 개인 상태 디렉터리의 전체 경로는 재분석 지점이 없는 로컬 고정 드라이브를 사용합니다.

```json
{
  "ownerId": "owner:local",
  "projectId": "project:agent-one",
  "libraryId": "library:projects",
  "producerId": "bot:secretary",
  "evaluatorId": "bot:independent-ot",
  "origin": "https://windows.example.ts.net",
  "report": {"runId": "run_REPLACE", "senderHandle": "term_REPLACE"},
  "nas": {
    "ownerId": "owner:local",
    "libraryId": "library:projects",
    "sinkId": "nas:projects",
    "credentialRef": "credential:projects",
    "smbAccount": "domain\\account",
    "uncRoot": "\\\\approved-nas\\Projects\\Agent-One"
  },
  "viewer": {"login": "owner@example.invalid", "passwordSha256": "REPLACE_WITH_64_HEX"}
}
```

비서와 OT에는 서로 다른 Orca 봇 식별자를 씁니다. Windows가 같은 NAS·공유·계정으로 연결돼 있어야 합니다. 유휴 SMB 세션이 닫혔다면 해당 Windows 계정에서 기존 승인 UNC 폴더의 메타데이터를 연 뒤 진단을 다시 실행합니다. 비밀번호는 사설 방법으로 전달하고 설정에는 임의의 강한 비밀번호의 SHA-256만 넣습니다. 전용 보고 Run과 발신 핸들을 확인한 뒤 진단을 실행합니다.

```powershell
& $Manager -Action Operate @Runtime -ConfigPath $Config -Mode doctor
& $Manager -Action Operate @Runtime -ConfigPath $Config -Mode producer
& $Manager -Action Operate @Runtime -ConfigPath $Config -Mode evaluator
```

`producer`와 `evaluator`는 각각 Orca에 따로 등록할 표준입출력 MCP 명령입니다. 운영 활성화 승인 후 다른 봇에 각각 연결하고 초기화와 도구 목록을 확인합니다. 비서는 실제 파일과 증거를 제출하고, 독립 OT는 NAS의 해당 원본을 조회해 판정합니다. 비서는 수락 결과와 공식 보고 영수증이 모두 확인된 경우에 채팅으로 결과를 전달합니다. 동일 요청의 응답을 잃으면 같은 후보로 이어갑니다.

```powershell
& $Manager -Action Operate @Runtime -ConfigPath $Config -Mode viewer -PortResolver $ResolveProjectPorts
& $Manager -Action Operate @Runtime -ConfigPath $Config -Mode revoke -GoalId $GoalId -Revision $Revision
```

뷰어는 중앙 레지스트리의 `agent-one/i02-windows/viewer` 포트를 쓰고 IPv4 루프백에서만 수신합니다. 해당 포트가 이미 사용 중이면 실행을 거부합니다. 운영 승인 후 이 루프백 포트에 등록된 사설 Tailscale Serve `/agent-one-i02` 경로를 연결합니다. 발행된 원문 링크는 이 경로를 사용하며, 원문 요청에는 프록시 신원과 별도 비밀번호가 필요합니다.

## 복귀와 회수

해당 뷰어와 MCP 프로세스를 닫고 이전 검증판으로 복귀한 뒤 다시 실행합니다. 작업이 끝나면 전용 봇의 Agent-One 도구 등록과 이 배포가 소유한 Serve 경로만 회수합니다. 개인 설정, SQLite, NAS 원본과 다른 봇의 도구는 계속 보관합니다.

```powershell
& $Manager -Action Rollback @Runtime
& $Manager -Action Diagnose @Runtime
```

## 라이브러리 검색

파일 검색이 필요할 때 비서의 `search` 도구에 현재 `libraryId`와 검색어를 전달합니다. 검색은 보관 영수증이 확인된 현재 프로젝트의 파일 이름과 원본 ID를 찾습니다. 색인을 갖춘 64 KiB 이하의 TXT, Markdown, CSV, JSON은 본문도 검색합니다. 기존 판본에 본문 색인이 없으면 파일 이름과 원본 ID를 검색할 수 있습니다. 해당 판본의 기존 제출값과 원본을 동일하게 재제출하면 NAS 영수증을 대조한 후 로컬 본문 색인을 채웁니다. 도구가 반환하는 링크는 같은 원문의 정확한 판본을 가리키며 철회한 판본은 검색에서도 빠집니다. `complete: false`이면 일부 원문을 확인하지 못했거나 요청 범위를 확인하지 못한 상태입니다.
