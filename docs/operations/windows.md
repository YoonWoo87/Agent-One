# Windows 배포와 운영

Windows 설치물은 검토한 Git 커밋에서 생성합니다. 비서와 독립 OT 도구는 같은 원장을 읽고 각자 승인된 명령만 실행합니다. 개인 설정과 SQLite는 설치 디렉터리 밖의 Windows 로컬 드라이브에 둡니다. 개인 NAS 주소와 계정 참조는 이 설정에만 저장합니다.

## ZIP 생성과 검증

```powershell
pwsh -NoProfile -File release/bundle-windows.ps1 -Commit $Commit -NodeVersion $NodeVersion -OrcaVersion $OrcaVersion -Output $Zip
```

배포자는 검토한 커밋과 ZIP 및 매니페스트 SHA-256을 승인된 경로로 전달합니다. 설치할 Windows에서 ZIP의 해시를 먼저 확인하고 새 폴더에 압축을 풉니다. 동봉된 `manifest.sha256`도 승인된 값과 대조한 뒤 설치합니다.

## Orca 첫 설정

`setup.ps1`은 설치된 공통 재사용 지침을 8개 역할의 `SOUL.md`에 포함하고 `roles[].sessionPolicy`에 검증 결과를 기록합니다. 기존 개인 지침은 유지하고 설치 관리 구간만 갱신합니다. 사용자가 수정한 구간에는 `preserved_custom`을 표시합니다. 역할 지침에 수동 검토가 필요하면 전체 상태는 `waiting_for_role_instructions_review`입니다. Codex 실행 파일은 `-CodexPath`로 지정할 수 있습니다. `codexRecents`에는 현재 계정의 연결된 봇에 대해 대기 중인 `Home`·`Look Around`와 보관 기록 중 조건에 맞는 대화가 미확인 후보로 표시됩니다. `idleSystemCandidates`는 유휴 시스템 대화 수이고 `unclassifiedArchives`는 관리 여부를 구분할 수 없는 보관 기록 수입니다. 제목과 ID는 출력하지 않습니다. 구역 생성, 이동, 읽음 처리는 수행하지 않습니다. 읽기 전용 기능이 없는 판본은 `preview_unavailable`을 표시합니다. 호환되는 Codex가 준비된 뒤 같은 설정을 다시 실행할 수 있습니다.

다운로드한 ZIP에서 `platform/windows/setup.ps1`을 실행하면 검증판 설치부터 기존 봇 확인, 누락된 봇의 생성 카드 요청, 역할 지침과 고정 스킬 배치, 전용 MCP 등록과 설정시험까지 이어집니다. 기존 BISEO가 있으면 그 봇의 Home으로 한 번만 생성 요청을 보냅니다. 다른 기존 봇에게 맡기려면 `-ProvisioningBot`에 그 봇의 이름을 지정합니다. 기존 봇이 전혀 없으면 Orca에서 `Agent-One BISEO`를 한 번 만든 뒤 설치 설정을 실행합니다. 누락된 봇은 Orca 카드에서 소유자가 승인합니다. 같은 표시명의 로컬 봇을 다시 만들지 않습니다. 표시 이름이 다른 경우 `-BotNames @{secretary='내 비서'}`처럼 명시할 수 있습니다.

역할별 AI 공급자는 `-RoleProviders @{secretary='claude'; technical_research='antigravity'}`처럼 지정합니다. 값은 `codex`, `claude`, `antigravity`이고 생략한 역할의 새 봇은 Codex로 요청합니다. 이미 있는 봇의 에이전트가 지정한 값과 다르면 설정을 바꾸지 않고 멈추므로 Orca의 봇 설정에서 먼저 바꿉니다. Orca가 해당 CLI를 찾지 못해도 시작 전에 멈춥니다. 전환과 복귀 순서, 공급자별 확인 범위는 [공급자 호환표](../compat/providers.md)에 있습니다.

```powershell
$Package = Join-Path $Distribution 'package'
$Runtime = @{ Root=$Install; NodePath=$Node; OrcaPath=$Orca }
$Setup = @{
    ConfigPath=$Config; Package=$Package; ManifestSha256=$ManifestSha256
    OwnerSettings=$OwnerInputs; ReportWorkspace=$OrcaWorkspace; ApprovalWaitSeconds=300
    PortResolver=$ResolveProjectPorts
}
& (Join-Path $Distribution 'platform/windows/setup.ps1') @Runtime @Setup
```

새 사용자는 아래 설정 예에서 `producerId`와 `evaluatorId`를 뺀 소유자 입력 JSON을 준비해 `-OwnerSettings`로 넘깁니다. 사용할 기존 보고 Run이 있으면 `report`에 지정합니다. 새 보고 Run이 필요하면 `report`를 생략하고 `-ReportWorkspace`에 Orca에 등록된 본인의 로컬 작업 폴더 절대 경로를 지정합니다. 설정 스크립트가 전용 터미널과 Run, Orca 실제 봇 ID를 사용해 Windows의 소유자 전용 폴더에 `-ConfigPath`를 생성합니다. 기존 개인 설정은 재사용합니다.

재실행 시 요청한 생성 카드, 같은 지침·스킬 파일과 도구 등록을 재사용합니다. `waiting_for_seed_bot`, `waiting_for_report_route`, `waiting_for_bot_approval`, `waiting_for_private_config`가 표시되면 해당 소유자 설정을 마치고 이어갑니다. `offer_unconfirmed`이면 지정된 봇의 Home에서 실제 수신을 먼저 확인합니다. `skills_pending`이면 역할별 `unavailableSkills`를 확인합니다. 비공개 원전에는 승인된 GitHub 계정의 CLI 로그인이 필요합니다. 다운로드 문제를 해결한 뒤 새 절대 경로를 `-SkillStage`에 전달해 다시 준비할 수 있습니다.

`ready`는 개인 NAS와 로컬 원장, 보고 수신함 명의, 두 MCP의 실제 초기화 및 권한별 도구 목록, 사설 원문 경로의 소유자 인증을 모두 확인한 상태입니다. NAS의 기존 승인 디렉터리와 Windows SMB 인증, Orca 및 Tailscale 로그인은 소유자에게 속합니다. `-PortResolver`를 지정하면 등록된 루프백 뷰어를 시작하거나 재사용하고, 로그인된 이 PC의 사설 Tailscale Serve에 전용 경로를 추가하거나 확인합니다. 이미 별도 승인된 사설 연결이 있는 경우 그 경로를 사용합니다. 이미 등록된 사설 경로를 시험할 때는 `-VerifyViewer`를 사용합니다. 소유자의 Tailscale 신원이 확인되면 `ready`가 됩니다. 이전 뷰어가 등록된 포트에서 계속 실행 중이면 그 뷰어만 종료한 뒤 같은 `-PortResolver`로 설정을 다시 실행해 선택한 새 설치판을 시작합니다.

각 봇의 **봇 설정 → 스킬**에는 역할별 스킬이 표시됩니다. **봇 설정 → 도구**에서 BISEO에는 생산자용 `agent-one`, 독립 OT에는 평가자용 `agent-one-ot`가 표시됩니다. 조회 전용 도서관을 지원하는 설치판은 도서관 봇에 `agent-one-library`를 등록하고 `search` 및 `read_original` 응답을 확인합니다. 위키 층을 지원하는 설치판은 `wiki_list`, `wiki_read`, `wiki_write`도 표시하며, 도서관봇은 도서관 루트의 `wiki\projects\<프로젝트>` 폴더에만 노트를 씁니다([위키 설계](../plan/library-wiki.md)). 그 외 전문 역할은 역할별 스킬과 승인된 Orca 공용 도구를 사용합니다. 설정시험은 실제 사용자 목표의 수락, 보고 발신과 휴대폰 열람을 검증하는 I02 실사용 시험과 별개입니다.

### 승인된 프로젝트의 중간 보관

중간·종료 보관은 기본으로 켜져 있습니다. 개인 설정에 `checkpointCapture`가 없으면 켜진 것으로 보고, 업데이트한 설치판에도 그대로 적용됩니다. 끄려면 개인 설정이나 소유자 입력 JSON에 `"checkpointCapture": false`를 적습니다. `-EnableLibraryCheckpoints`는 기존 설정에 도서관 봇 식별자를 함께 넣을 때 씁니다.

Agent-One은 10분마다 모델 없이 비서가 닫은 Orca Item을 확인합니다. 아직 보관하지 않은 Item은 설명, 완료 기준, 닫는 메모, 연결, 기록(댓글과 상태 변화)을 `item-<번호>.md` 한 파일로 만들어 같은 도서관에 체크포인트(`item_closed`)로 보관합니다. 한 번에 세 개까지 보관하고, NAS가 닫혀 있으면 다음 확인 때 같은 바이트로 이어서 보관합니다. 닫힌 뒤 메모가 더해져 Item 판본이 오르면 새 판본을 한 번 더 보관합니다. 보관한 기록은 비서와 도서관봇 검색에 나오고, 도서관봇의 위키 정리 대상이 됩니다.

BISEO는 확정된 결정과 승인된 중간 판본을 `checkpoint`로 보관한 뒤 다음 단계로 진행합니다. 관리된 시험의 PASS·FAIL이 Agent-One에 기록되면 시험 ID, 결과, 후보 해시의 요약도 보관합니다. 승인된 파일만 전달하며 체크포인트 하나에는 최대 8개 파일과 1 MiB를 보관합니다. 연결 장애에는 동일 목표·판본·종류·체크포인트 ID로 `replay_checkpoint`를 호출합니다. 완료된 판본을 철회하면 같은 목표와 판본의 체크포인트도 조회에서 제외됩니다. 자료의 원본 보존은 NAS 정책을 따릅니다.

못 올린 체크포인트는 PC의 원장에 남고, Agent-One이 10분마다 이어서 올립니다.

### 자료실 잠시 멈춤

NAS를 끄거나 다시 설치하는 동안에는 개인 설정 폴더(`config.json`이 있는 폴더)에 `library-paused`라는 빈 파일을 만듭니다. 파일이 있는 동안 Agent-One은 도서관 폴더를 열지 않습니다.

- 시험 결과와 체크포인트는 PC의 원장에 쌓이고, 닫힌 Item 보관과 위키 정리는 뒤로 미룹니다.
- 업데이트 뒤 설정 맞춤은 도서관 연결 확인만 건너뛰고 끝까지 진행합니다. 결과의 `smb`에 `paused`로 나옵니다.
- 원본 열람, 위키 읽기와 쓰기, 도서관 영수증이 필요한 공식 완료는 멈춤이 풀릴 때까지 되지 않습니다.

파일을 지우면 밀린 것을 자동으로 올립니다. 비서가 `submit`으로 낸 최종 원본은 비서가 `replay_archive`로 이어서 올립니다. 켜고 끌 때 프로그램을 다시 시작할 필요는 없습니다. 이 기능이 없는 이전 판으로 켜져 있던 봇 대화는 대화가 새 판으로 다시 시작된 뒤부터 따릅니다.

```powershell
$Pause = Join-Path (Split-Path -Parent $Config) 'library-paused'
New-Item -ItemType File -Path $Pause   # 켜기
Remove-Item -LiteralPath $Pause        # 끄기
```

## 프로젝트 공통 직접 배포 기준 적용

Agent-One은 변경 범위의 로컬 검사와 정확한 커밋을 확인한다. 등록 이슈로 후보를 접수하고, 교차 검토와 필수 검사를 마친 PR을 `main`에 일반 병합한다. 병합과 본체 게시는 [후보 접수 및 게시 절차](publication-intake.md)를 따른다. 병합 커밋, 서명된 설치물, 대상 PC의 설치 버전을 각각 확인한다. 배포 전에는 변경 범위에 맞춰 계약 시험, 서명·원본 확인, Windows 운영 모드와 기존 원장 호환, 백업·복귀 절차를 확인한다.

NAS의 기존 파일 보관과 Agent One 코드의 원격 게시·설치물 배포는 별개다. 등록 서비스와 대상이 확인되기 전에는 로컬 검증과 후보 준비까지 진행한다. 실 설치물 전환은 대상 판본·검증·복구 수단을 해당 Agent One 작업에 연결한다.

## 개별 설치 명령

```powershell
$Manager = Join-Path $Distribution 'platform/windows/manage.ps1'
$Package = Join-Path $Distribution 'package'
$Runtime = @{ Root=$Install; NodePath=$Node; OrcaPath=$Orca }
& $Manager -Action Install @Runtime -Package $Package -ManifestSha256 $ManifestSha256
& $Manager -Action Diagnose @Runtime
```

## 기존 설치 업데이트

정식판 체크섬 서명을 검증한 뒤 기존 설치 경로에 배포한다. `agent-one-vX.Y.Z`는 기존에 신뢰한 Agent-One 공개키와 `agent-one-release` 신원으로, Windows만 게시한 `agent-one-windows-x64-vX.Y.Z`는 [`release/allowed_signers`](../../release/allowed_signers)의 `agent-one-windows-release` 신원으로 검증한다. 명령은 [Windows 본체 단독 게시](publication-intake.md#windows-본체-단독-게시)를 따른다. 기존 설치의 개인 설정과 SQLite를 사용한다. 다음 비서 MCP 연결에서 현재 판본의 Orca 세션 정책을 갱신하고 Codex 최근 목록을 미리보기로 조회한다. 직접 적용하고 결과를 확인할 때는 기존 개인 설정으로 아래 진단을 실행한다.

```powershell
& $Manager -Action Operate @Runtime -Mode doctor -ConfigPath $Config
```

`localSettings.sessionPolicy`와 `localSettings.codexRecents`에서 적용 결과를 확인한다. 재사용 지침 중 사용자가 직접 수정한 구역은 보존된다. Codex가 준비된 뒤 진단을 다시 실행할 수 있다. 서명판 적용과 기존 대화 ID 재사용은 각 설치에서 확인한다.

### 자동 업데이트 스크립트

업데이트 폴더의 `settings.json`에 `"channel": "dev"`를 넣으면 정식판 대신 `dev` 브랜치의 최신 CI 빌드를 서명 없이 설치한다. [개발 브랜치와 묶음 출시](dev-branch.md#pc에서-바로-쓰기dev-채널)

자동 업데이트 스크립트는 [`platform/windows/updater`](../../platform/windows/updater)에 있고 서명판에 들어간다. 예약 작업은 설치 PC의 업데이트 폴더에서 `Update-AgentOne-Auto.ps1`을 실행한다. 이 스크립트는 서명을 검증해 새 판을 설치한 뒤, 활성판 안의 `After-Update.ps1`을 실행한다. `After-Update.ps1`이 하는 일은 다음과 같다.

- 명령 검사 훅과 비서의 차례 종료 훅을 맞춘다.
- [`team-sync.mts`](../../packages/profile-binding/team-sync.mts)로 역할 봇의 팀원 파일과 SOUL 팀 구간을 맞춘다. 직전에 맞춘 판을 기준으로 바뀐 문단을 넣는다. SOUL에 그대로 남아 있던 직전 판의 같은 문단은 지워 기준이 두 번 실리지 않게 하고, 소유자가 고친 문단은 둔다.
- 업데이트 폴더의 스크립트를 활성판의 것으로 바꾼다. 판본에 없는 스크립트는 지우지 않고 `drift-result.json`의 `localOnly`에 적는다.
- 이전 판으로 실행 중인 뷰어를 새 판으로 다시 켠다.
- `Agent-One signed Windows update` 예약 작업을 10분마다 실행하게 바꾼다. PC가 바빠 설치가 도중에 끊기지 않게 실행 제한도 12분에서 60분으로 늘린다. 이 작업과 GitHub 자동 처리 작업은 예약 작업의 기본 우선순위(보통보다 낮음)를 보통으로 올려, 봇의 계산이 CPU를 채워도 설치가 밀리지 않게 한다. 소유자가 다른 값으로 바꿨으면 그대로 둔다. 새 판은 진행 중인 일보다 먼저 설치한다. [업데이트 우선 설치](update-priority.md)
- `Agent-One GitHub autopilot` 예약 작업이 없으면 만든다. 5분마다 [GitHub 자동 처리](github-autopilot.md)를 실행한다. 할 일이 없으면 20분마다만 GitHub를 읽는다. 예전 1분 주기 작업은 5분으로 바꾼다.
- 새로 설치한 것과 같은 결과가 되도록 이 판의 `setup.ps1`을 `-Reconcile`로 다시 실행한다. 도구 연결, 훅, SOUL, 역할 스킬과 개인 설정의 역할 스킬 목록이 처음 설치와 같은 코드로 맞춰진다. 앞선 판이 넣은 스킬은 새 고정 판본으로 바꾸고, 소유자가 고친 스킬과 이 설치 스크립트가 만들지 않은 도구 연결은 그대로 두고 결과의 `kept`에 적는다. 저장소 밖에서 손으로 만든 예전 실행기(`~/.orca/agent-one-launchers/operate.cjs`)로 등록된 도구는 처음 설치와 맞춤 모두 지우고 설치판의 표준 연결(`start-mcp.ps1`)로 다시 등록하며 결과의 `migrated`에 적는다. 다시 등록하지 못하면 예전 연결을 되돌린다. 아직 봇이 없는 역할은 새로 요청하지 않고 `kept`에 남긴다. 이름을 바꾼 봇은 SOUL의 역할 ID로 찾는다. 결과는 업데이트 폴더의 `setup-result.json`에 남고, 성공할 때까지 다음 실행에서 다시 한다. 실패한 이유는 `reason`에 적는다. Orca 조회가 실패하면 그 자리에서 두 번 더 시도한다. 스킬을 받지 못해 `skills_pending`으로 끝난 경우도 끝난 것으로 치지 않는다. 영수증에 `skills_pending`과 받지 못한 스킬을 적고 업데이트 뒤 단계를 실패로 올리며, 받기에 실패한 스킬 준비 폴더(`skills-<판본>`)는 다시 쓰지 않고 다음 실행에서 새로 받는다. 설치 스크립트는 `Distribution\managers\<판본>`에 서명 확인한 배포본에서 채운다.
- [`update-briefing.mjs`](../../packages/runtime/update-briefing.mjs)로 비서 봇의 "Agent-One 업데이트 소식" 대화에 새 판의 출시 노트를 보내고, 비서가 5줄 이내로 바뀐 점을 브리핑한다. 판본마다 한 번만 보내며 상태는 업데이트 폴더의 `briefing.json`, 결과는 `briefing-result.json`에 남는다. 바깥 프로그램은 봇의 새 대화를 열 수 없으므로, 소식 대화가 없을 때는 비서의 Home Chat에 대화를 열어 달라고 부탁하고, 대화가 생길 때까지 하루 동안은 다시 부탁하지 않는다. 직전 브리핑 이후의 정식판을 번호마다 하나씩, 최대 5개까지 모아 보낸다. 브리핑이 실패해도 업데이트는 실패로 처리하지 않고 `briefing-result.json`에 이유만 남기며, 다음 실행에서 다시 시도한다.
- 열린 Item 점검: 자동 업데이트가 돌 때마다 [`item-health.mjs`](../../packages/runtime/item-health.mjs)가 Agent-One 봇들의 열린 Item을 모델 없이 규칙으로 점검한다(1시간에 한 번). 완료 조건인 Agent-One PR이 병합·닫힘, 다른 Item이 이어받음, Agent-One 업데이트로 막힌 단계를 다시 시도할 때, 확인 예약 반복(5·10·20개째), 진행 중인데 돌고 있는 작업 없이 2시간 조용함, 예약 없는 대기 6시간, 진행 중 하루 넘음, 예정 Item 일주일(비서가 아닌 봇은 하루)이면 그 Item의 대화(닫혔으면 Home Chat)에 한 번 알린다. 담당 봇이 카드 대신 댓글로 소유자에게 물었고(승인 요청, 여쭙니다 등) 그 뒤 소유자 답이나 봇의 다른 글이 없으면, 기록이 바뀐 Item의 최근 기록만 읽어 찾아내 같은 내용을 질문 카드로 올리라고 가장 먼저 알린다. 댓글 질문은 확인 필요로 잡히지 않아 소유자 목록에서 '대기'로 숨기 때문이다. GitHub 댓글을 기다리는 Item은 그 이슈·PR의 댓글을 직접 읽어, 대기를 건 뒤 다른 사람이 올린 댓글이 있는데도 깨어나지 않았으면 알린다. Orca는 다른 GitHub 앱(클로드의 GitHub 연결 등)으로 올린 댓글로는 대기를 깨우지 않기 때문이다(2027-01-01). 하루 넘게 소유자 답을 기다리는 Item과 열린 Item 없이 하루 넘게 조용한 대화(다른 봇이 열어 "봇 이름: " 제목이 붙은 배정 대화는 제외)는 하루 한 번 비서 Home Chat에 묶어 보낸다. 같은 Item·대화는 한 번만 올리고 대화는 10개까지만 적는다. 한 대화로 보내기가 실패해도 이미 보낸 대화에는 다시 보내지 않는다. 시간 값은 파일 맨 위 `LIMITS`에 있다. 상태는 `item-health.json`, 결과는 `item-health-result.json`(Windows)이나 자동 업데이트 결과의 `items`(Mac)에 남는다.
- 최신 Claude 모델: 자동 업데이트가 돌 때 [`claude-models.mjs`](../../packages/runtime/claude-models.mjs)가 6시간에 한 번, 일하는 대화가 없을 때만 `claude update`를 실행한다. Orca의 모델 목록은 설치된 Claude Code가 정하므로 옛 Claude Code에는 새 모델이 나타나지 않는다. 그다음 Orca 봇 설정에 `claude-sonnet-5-5`처럼 버전이 박힌 Agent-One 봇을 공식 `orca bot set`으로 별칭(`sonnet` 등)으로 바꾼다. 별칭은 대화를 시작하거나 이어받을 때마다 그 계열의 최신 모델이 된다. 대화마다 쓰던 계열과 추론 강도는 유지한다. Opus 5.5로 하던 대화는 최신 Opus로, Sonnet 5.5로 하던 대화는 최신 Sonnet으로 간다. `orca bot set`은 그 봇의 모든 대화를 기본값으로 바꾸므로, 대화별 값은 Orca 앱의 모델 선택기와 같은 로컬 요청(`agentSession.setOption`)으로 맞춘다. 이 요청은 CLI에 없는 Orca 내부 기능이라, 거절되면 `orca bot set`을 실행하지 않고 결과의 `kept`에 이유를 적는다. 봇 모델은 Orca 저장소를 읽기 전용으로 열어 확인하며, 읽을 수 없으면 아무것도 바꾸지 않는다. 끄려면 업데이트 `settings.json`에 `"claudeUpdate": "off"`를 넣는다. 상태는 `claude-models.json`, 결과는 `claude-models-result.json`에 남는다.
- 한도 조기 초기화: 자동 업데이트가 돌 때마다 [`limit-resume.mjs`](../../packages/runtime/limit-resume.mjs)가 Claude 5시간·주간 한도로 멈춘 열린 Agent-One 봇 대화를 찾는다. Orca는 한도가 예정보다 일찍 풀려도 처음 받은 초기화 시각까지 대화와 봇끼리 보낸 메일을 붙잡아 둔다. 멈춘 뒤에 Orca가 새로 읽은 사용량이 100% 아래로 내려갔으면 `orca agent send`로 멈춘 지점부터 이어서 하라고 보낸다. Orca는 창이 앞에 있을 때만 사용량을 새로 읽으므로, 그 기록으로 알 수 없으면 Claude Code로 Haiku에 짧은 요청을 하나 보내 한도가 풀렸는지 확인한다. 이 확인은 멈춘 대화가 있을 때만 하고 기본 계정만 지원한다. 멈출 때마다 대화당 한 번만 보내고(같은 대화는 1시간 간격), 그 시각이 지난 대화는 Orca에 맡긴다. 상태는 `limit-resume.json`, 결과는 `limit-resume-result.json`에 남는다. 한도로 멈춘 대화에는 Item 복구·재확인 알림과 Item 점검 알림을 보내지 않고, 한도가 풀리면 보낸다(2026-12-31).

스크립트 교체는 업데이트로 설치한 판(정식판, 또는 dev 채널이 설치한 dev 빌드)에서만 한다. 되돌린 판은 더 오래된 신뢰 키를 가질 수 있으므로 `drift-result.json`에 `skipped`로 남기고 바꾸지 않는다.

처음 전환할 때는 순서를 지킨다. 먼저 이 절이 들어간 판이 기존 업데이트로 설치될 때까지 기다린다. 그다음 업데이트 폴더의 `Update-AgentOne-Auto.ps1`을 활성판의 `platform/windows/updater/Update-AgentOne-Auto.ps1`로 한 번 바꾼다. 그 전에 바꾸면 업데이트 뒤 단계가 실행되지 않는다. 다음 실행부터는 `After-Update.ps1`이 나머지 스크립트를 맞춘다.

설치된 PC의 스크립트를 직접 고치는 것은 긴급할 때만 하고, 같은 날 저장소 PR로 옮긴다. `localOnly`가 비어 있지 않으면 비서가 "Agent-One 업데이트 소식" 대화에서 목록을 보여 주고 삭제 승인을 묻는다. 같은 목록은 한 번만 묻는다. 승인된 파일만 지우고, 필요한 수정이면 저장소로 먼저 옮긴다.

## 선택 설치 대시보드

대시보드에서 본체 실행 빌드를 보려면 지원하는 본체와 검증한 Windows 대시보드 패키지의 `platform/windows/Start-Dashboard.ps1`을 사용합니다. 시작 스크립트는 기존 포트 원장에서 본체 뷰어의 포트를 읽습니다. 본체는 기존 사용자 전용 `Production`의 상속 권한으로 `viewer-instance.json`을 만들며, 대시보드는 등록된 루프백 포트의 현재 응답으로 빌드를 확인합니다. 이전 공식 서명판이나 이전 시작 도구에서는 실행 빌드가 미확인일 수 있습니다. [버전 표시 안내](../optional/dashboard.md#화면-크기와-첨부)

대시보드는 현재 Windows 본체의 `Production/config.json`과 `runtime.sqlite`를 사용합니다. 운영 원장은 읽기 전용으로 열고, 웹 접수와 첨부는 개인 `%LOCALAPPDATA%\Agent-One\Dashboard` 폴더에 저장합니다. 접속할 때는 Tailscale에 소유자 계정으로 로그인한 뒤 사설 HTTPS 주소를 엽니다. 대시보드는 Serve가 전달한 소유자 신원과 연결을 연 Windows Tailscale 프로세스를 확인합니다. 대시보드에 별도 아이디와 비밀번호를 입력할 필요가 없습니다.

1. 검증한 소스 커밋에서 `release/bundle-dashboard-windows.ps1 -Commit <SHA> -Output <새 ZIP 경로>`를 실행하고 ZIP 해시를 대조합니다. 개인 Dashboard 폴더의 `releases/dashboard-local-<짧은 SHA>`에 풉니다.
2. Dashboard 폴더에 같은 커밋의 `Start-Dashboard.ps1`, `dashboard-supervisor.mjs`와 공식 릴리스 공개키를 둡니다. `active.json`에 압축 내부 `packages/viewer/workspace/version.json`의 `version`, `build`와 설치 폴더명 `directory`를 `active` 객체로 기록합니다.
3. 중앙 포트 원장의 `agent-one/dashboard-windows`에서 루프백 `viewer`와 전용 `serve-https`를 할당 확인하고, Tailscale Serve에서 해당 HTTPS 포트를 루프백으로 연결합니다. `Start-Dashboard.ps1`에 `-RegistryResolver`, `-NodePath`, `-OrcaPath`, `-GitHubPath`를 전달합니다. 로그인 후 지속 실행하려면 같은 Windows 사용자의 로그온 작업에서 `wscript.exe //B //NoLogo Run-DashboardTask.vbs <PowerShell 경로> <인코딩한 시작 명령>`으로 실행합니다. 시작 명령은 PowerShell `-EncodedCommand` 형식으로 전달합니다.

이미 사용 중인 사설 Tailscale HTTPS 기본 리스너의 루트 경로가 비어 있으면 그 경로를 대시보드 루프백에 연결할 수 있습니다. 시작 시 해당 루트의 대상과 Funnel 비활성 상태를 확인해 포트 번호 없는 주소를 선택합니다. 기존 전용 포트의 열람 요청은 새 주소로 이동합니다.

`-AutoUpdate`를 선택한 경우 로그인 시 시작하여 한 시간마다 서명된 더 새 정식판을 확인합니다. `dashboard-vX.Y.Z` 정식 태그가 main에 포함돼 있고, `agent-one-dashboard-vX.Y.Z-windows-x64.zip`과 기존 Agent-One 키로 서명한 `SHA256SUMS`, `SHA256SUMS.sig`가 모두 있어야 적용합니다. 새 프로세스의 빌드, 읽기 점검과 Tailscale Serve 인증 지원을 확인하고 활성 판본을 기록합니다. 점검에 실패하면 직전 판본을 다시 시작합니다. 적용 결과는 Dashboard 폴더의 `update.log`에서 확인합니다. Mac 변경을 함께 배포할 때는 [양 OS 대시보드 게시 절차](../optional/dashboard.md#소스에서-패키지-만들기)에 따라 Windows 패키지를 같은 소스에서 준비합니다.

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
  "viewer": {"login": "owner@example.invalid"}
}
```

### 도서관 저장 위치 선택

설치할 때 도서관(원본·첨부·보관 영수증)을 NAS에 둘지 이 PC 폴더에 둘지 고릅니다. 위 예시처럼 `nas`에 UNC 경로를 쓰면 NAS를 사용하며, 기존 설정은 바꾸지 않아도 그대로 동작합니다. NAS가 없으면 `nas` 항목을 아래처럼 바꿔 이 PC의 로컬 드라이브 폴더를 지정합니다.

```json
"nas": {
  "location": "local",
  "ownerId": "owner:local",
  "libraryId": "library:projects",
  "sinkId": "local:projects",
  "localRoot": "C:\\Users\\me\\Agent-One-Library"
}
```

`localRoot`는 드라이브 문자로 시작하는 절대 경로이고 미리 만들어 둔 폴더여야 합니다. 다른 계정이 지우거나 고치지 못하도록 `C:\` 바로 아래가 아니라 사용자 프로필 아래(예: `%USERPROFILE%\Agent-One-Library`)에 만듭니다. Agent-One은 폴더 권한을 검사하지 않습니다. USB 같은 이동식 드라이브도 받아들이지만, 분리되어 있으면 보관이 확인 불가(`unknown`)로 남습니다. 바로 가기, 심볼릭 링크, 정션이나 네트워크 드라이브는 거부합니다. 보관 형식과 정식 수락 조건(정확한 판본의 보관 영수증)은 NAS와 같고, 진단 결과에는 `"library":"local"`, `"smb":"not_used"`가 표시됩니다. 로컬 폴더는 이 PC가 꺼지거나 디스크가 고장 나면 함께 잃으므로 별도 백업을 권장합니다. 저장 위치를 나중에 바꾸면 새 위치에 새 보관소가 생기며, 기존 보관본은 옮기지 않고 원래 위치에 남습니다.

### 끝난 작업 사본의 NAS 보관과 PC 정리 (선택)

NAS를 쓰는 소유자는 PC 용량을 아끼기 위해 끝난 작업을 NAS로 옮길 수 있습니다. 기본은 꺼져 있으며, `nas`가 설정돼 있고 아래처럼 `pcCleanup.enabled`를 `true`로 적은 Windows PC에서만 동작합니다. NAS가 없는 사용자와 Mac에는 영향이 없습니다.

```json
"pcCleanup": {
  "enabled": true,
  "archiveRoot": "\\\\approved-nas\\home\\ProjectArchive",
  "projects": [ { "name": "travel", "path": "C:\\Users\\me\\Desktop\\여행", "mainRef": "origin/main" } ],
  "retentionDays": 7,
  "minFreeGb": 50
}
```

뷰어가 실행 중이면 하루 한 번, 또는 프로젝트 드라이브의 여유 공간이 `minFreeGb`보다 작으면 한 시간에 한 번까지 별도 프로세스로 돕니다. 대상은 각 프로젝트 checkout의 `.worktrees` 아래 작업 사본 중 변경이 없고 `mainRef`에 포함되며 `retentionDays` 동안 파일이 바뀌지 않은 것과, `.agent-one` 아래에서 같은 기간 바뀌지 않은 작업물 폴더입니다. 각 대상은 `archiveRoot\<name>\pc-cleanup-<날짜>\`에 tar.gz, 파일별 SHA-256 목록(`MANIFEST.json`), `receipt.json`으로 보관합니다. 임시 폴더에 전체를 복원해 모든 파일의 해시가 맞을 때만 PC에서 지웁니다. 보관은 Agent-One이 직접 쓰는 표준 tar.gz이며, 빈 폴더는 담고 바로 가기·심볼릭 링크·정션이 든 폴더와, `.agent-one` 아래에서 안에 `.git`(폴더든 파일이든)이 있는 작업물 폴더는 보관하지 않고 그대로 둡니다. 같은 날 같은 이름이 이미 보관돼 있으면 덮어쓰지 않고 폴더 이름 뒤에 `-2`, `-3`을 붙입니다. 파일 이름에 PC의 시스템 코드 페이지에 없는 글자(예: 한국어가 아닌 PC의 한글)가 있으면 Windows 기본 `tar`는 그 항목을 풀지 못하므로 7-Zip이나 Git의 `tar`로 풉니다. `node_modules`, `.venv`, `__pycache__`, `.pytest_tmp*` 같은 캐시와 `.git`은 보관하지 않습니다. NAS에 연결되지 않거나 검증이 실패하면 지우지 않고 다음 실행에서 다시 시도합니다. 마지막 결과는 설정 파일 옆 `pc-cleanup-state.json`에 남습니다.

다음은 옮기지 않고 PC에 남깁니다. 확인하지 못한 것도 남깁니다.

- 이름에서 Item 번호를 알 수 없거나 그 Item이 닫히지 않은 폴더. `AO-<name>-<번호>-…`와 `<name>-<번호>-…`에서 번호를 읽습니다.
- `nas-deployment.json`이 가리키는 파일이 든 폴더.
- `mainRef`에 없는 커밋이 있는 작업 사본. GitHub의 main이 운영보다 뒤처진 프로젝트는 `mainRef`에 운영 중인 커밋을 적습니다.
- 안에 다른 git 저장소가 있거나, rebase·merge가 끝나지 않은 폴더.
- `.env`, `*.pem`, `*.key`, `client_secret*`, 토큰처럼 비밀값으로 보이는 파일이 든 폴더. 결과의 `looksSecret`에 이름만 적습니다. 작업 사본에서 git에 저장된 것과 내용이 같은 파일은 빼고 봅니다.

배포나 NAS 스크립트가 도는 동안에는 시작하지 않고, 폴더 하나를 마칠 때마다 다시 확인해 도는 중이면 멈춥니다. NAS에 쓴 사본을 풀어 본 결과가 원본과 다를 때도 그 폴더를 남기고 멈춥니다. 멈춘 실행은 한 시간 뒤 다시 시도합니다.

기능을 켜지 않고도 대상을 미리 보거나 한 번만 돌릴 수 있습니다. `cleanup.json`에는 위 `pcCleanup`의 안쪽 내용만 적습니다. 한 번 실행은 미리 본 목록에 있는 폴더만, 그때도 조건에 맞을 때만 옮기며, 끝난 뒤 같은 목록으로 다시 부르면 거절합니다.

```powershell
node pc-cleanup.mjs $Config $Orca --preview cleanup.json preview.json
node pc-cleanup.mjs $Config $Orca --once cleanup.json preview.json
```

비서와 OT에는 서로 다른 Orca 봇 식별자를 씁니다. 첫 연결은 해당 Windows 계정에서 승인된 UNC 폴더에 설정합니다. 유휴 SMB 세션이 닫히면 Agent-One이 해당 디렉터리의 메타데이터를 열어 저장된 연결을 복구하고 계정·공유·경로를 다시 확인합니다. `viewer.login`에는 사설 Tailscale Serve가 전달하는 소유자 계정을 지정합니다. 기존 설정에 남아 있는 뷰어 비밀번호 해시는 그대로 둬도 새 설치판이 읽지 않으며, 이전 설치판으로 복귀할 때는 기존 설정을 사용할 수 있습니다. 전용 보고 Run과 발신 핸들을 확인한 뒤 진단을 실행합니다.

매니페스트의 Orca 버전은 패키지를 준비한 버전입니다. 설치된 버전이 바뀌면 현재 로컬 CLI의 지원 옵션을 조회해 같은 세션과 Run을 가리키는 호출 형식을 선택합니다. `Operate -Mode doctor`는 현재 런타임 도달과 실제 보고 수신함을 확인합니다. 새 CLI가 필요한 명령 계약을 제공하지 않으면 해당 Orca 작업을 보류하고 확인할 명령을 표시합니다. 서명된 설치 패키지의 무결성 검사와 개인 설정은 유지됩니다.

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

뷰어는 중앙 레지스트리의 `agent-one/i02-windows/viewer` 포트를 쓰고 IPv4 루프백에서만 수신합니다. 해당 포트가 이미 사용 중이면 실행을 거부합니다. 운영 승인 후 이 루프백 포트에 등록된 사설 Tailscale Serve `/agent-one-i02` 경로를 연결합니다. 발행된 원문 링크는 이 경로를 사용하며, 원문 요청은 Tailscale Serve가 전달하는 소유자 신원만 확인합니다. Serve는 외부 요청의 신원 헤더를 제거한 뒤 실제 로그인으로 채웁니다. 뷰어의 루프백 포트에는 같은 Windows 기기의 신뢰된 프로세스만 접근하는 구성을 사용합니다. [Tailscale Serve 신원 헤더](https://tailscale.com/docs/features/tailscale-serve#identity-headers)

`https://<PC의 Tailscale 이름>/agent-one-i02/items`는 아이템 대시보드입니다. 열린 Item의 단계와 일하는 봇을 보여 주는 읽기 전용 화면입니다. 뷰어가 5분마다 남기는 기록과, 열 때 읽는 Orca의 `orca-usage-readings.json`(Claude 사용량)과 남은 메모리를 보여 주며 모델과 Orca를 부르지 않습니다. Orca는 창이 앞에 있을 때만 사용량을 새로 적으므로 읽은 시각을 함께 보입니다. 단계는 마지막에 맡긴 역할과 배포 기록으로 정하므로, 배포 기록 없이 확인만 남은 Item은 작업이나 검수로 보일 수 있습니다.

## 복귀와 회수

해당 뷰어와 MCP 프로세스를 닫고 이전 검증판으로 복귀한 뒤 다시 실행합니다. 작업이 끝나면 전용 봇의 Agent-One 도구 등록과 이 배포가 소유한 Serve 경로만 회수합니다. 개인 설정, SQLite, NAS 원본과 다른 봇의 도구는 계속 보관합니다.

```powershell
& $Manager -Action Rollback @Runtime
& $Manager -Action Diagnose @Runtime
```

## Codex 봇의 원래 대화 인증

Claude 봇은 Orca가 봇 도구(MCP)에 대화 ID(`ORCA_AGENT_SESSION_ID`)를 넘겨줍니다. Orca 1.4.310 기준 Codex 봇의 일반 MCP에는 이 값이 오지 않아 `item_progress`처럼 원래 대화를 확인하는 도구가 `Use the authenticated Orca secretary chat` 오류로 거절됩니다([#98](https://github.com/YoonWoo87/Agent-One/issues/98), [#191](https://github.com/YoonWoo87/Agent-One/issues/191)). 이 확인을 끄면 한 봇 아래 여러 프로젝트 대화의 Item, 배정, 배포 승인이 섞이므로 끄지 않습니다.

Codex는 대화의 셸 명령에는 대화 ID를 넘겨줍니다. Orca가 MCP에 신원을 넘겨줄 때까지, Codex 비서의 역할 지침에 아래 내용을 한 번 지정할 수 있습니다. 설치 담당자가 `$Command`를 그 봇의 `orca bot tools --bot <봇 ID> --json` 결과에 있는 `agent-one` 등록 명령 그대로 바꿉니다. 맨 앞의 `powershell.exe` 경로를 빼고 나머지 인자를 넣습니다.

> 원래 대화를 확인하는 Agent-One 도구가 `Use the authenticated Orca secretary chat`로 거절되면, 지금 대화의 셸에서 아래 명령으로 같은 도구를 같은 인자로 한 번 호출한다. 대화 ID는 Orca가 셸에 준 환경을 그대로 쓰며, 다른 대화 ID를 직접 넣지 않는다. 또 실패하면 원래 오류를 보고한다.

```powershell
$Command=@('-NoProfile','-NonInteractive','-File','<등록된 start-mcp.ps1>','-Manager','<등록된 manage.ps1>','-Action','Operate',
  '-Root','<설치 폴더>','-NodePath','<node.exe>','-OrcaPath','<orca.exe>','-ConfigPath','<개인 config.json>','-Mode','producer')
$request=@{jsonrpc='2.0';id=1;method='tools/call';params=@{name='item_progress';arguments=@{itemNumber=12}}}|ConvertTo-Json -Depth 20 -Compress
$reply=$request | & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" @Command | Select-Object -First 1
($reply | ConvertFrom-Json).result
```

결과의 `isError`를 확인합니다. 이 경로는 같은 서명판과 개인 설정을 쓰고, 셸 환경의 대화 ID를 신원으로 씁니다. Orca가 확인해 주는 MCP 경로보다 약하므로 신원이 필요한 도구에서만 씁니다. 셸 환경 값은 Orca가 확인하지 않으므로, 그 셸에서 다른 대화 ID를 넣으면 다른 대화의 Item과 배정으로 인증이 통과합니다. 독립 OT 봇은 `-Mode evaluator` 등록 명령을 씁니다. Mac은 [macOS 운영서](macos.md#전용-시험-비서의-원래-대화-등록)의 같은 절을 따릅니다.

## 라이브러리 검색

파일 검색이 필요할 때 비서의 `search` 도구에 현재 `libraryId`와 검색어를 전달합니다. 검색은 보관 영수증이 확인된 현재 프로젝트의 파일 이름과 원본 ID를 찾습니다. 색인을 갖춘 64 KiB 이하의 TXT, Markdown, CSV, JSON은 본문도 검색합니다. 기존 판본에 본문 색인이 없으면 파일 이름과 원본 ID를 검색할 수 있습니다. 해당 판본의 기존 제출값과 원본을 동일하게 재제출하면 NAS 영수증을 대조한 후 로컬 본문 색인을 채웁니다. 도구가 반환하는 링크는 같은 원문의 정확한 판본을 가리키며 철회한 판본은 검색에서도 빠집니다. `complete: false`이면 일부 원문을 확인하지 못했거나 요청 범위를 확인하지 못한 상태입니다.

검색 응답의 `archiveVerificationFailures`는 일치한 보관 자료의 검증 상태를 전합니다. `unknown`은 확인 불가, `denied`는 검증 거부, `pending`은 검증 대기, `conflict`는 보관 요청 불일치, `receipt_mismatch`는 보관 영수증 불일치입니다. 봇은 불완전한 검색 결과와 함께 반환된 코드를 전달합니다.

## 목표 접수와 역할 배정

PM이 보조 작업을 분리할 필요가 있을 때 새 Orca 워커는 선택된 릴리스의 packages/orca-adapter/named-worker.mjs를 Node로 실행합니다. 프로젝트·업무·역할을 문자열 세 개로 주고 -- 뒤에 기존 worker-start 인자를 전달합니다. 새 작업 공간(`new-child`, `new-top-level`)을 요청했을 때 같은 업무의 공간이 있으면 `existing_workspace`, 목록을 확인하지 못하면 `workspace_unverified`, 같은 업무의 시작이 진행 중이면 `workspace_start_in_progress`로 거절합니다. 독립 검수·다른 후보·동시 편집에 별도 공간이 필요하면 worker-start 인자에 `--separate <이유>`를 줍니다. `--workspaces [--repo <selector>]`는 아무것도 바꾸지 않고 작업트리별 정리 후보와 남겨 둘 이유를 보여줍니다.

같은 업무의 수정이나 재확인은 원래 배정 ID를 후속에 연결합니다. 같은 역할과 기존 채팅을 사용할 수 있으면 그곳에서 이어지며 후속 배정에는 별도의 메시지 영수증이 남습니다. 권한이나 작업트리를 분리해야 할 때는 별도 채팅을 지정합니다. 독립 검토는 후보가 바뀌면 새 채팅에서 진행합니다. 새 채팅에는 프로젝트, 업무, 역할이 표시됩니다.

앞선 대화가 닫혔거나 봇의 공급자가 바뀌었으면 후속 배정은 새 채팅을 열고 앞선 배정의 지시, 처리 결과와 인계 카드를 함께 보냅니다. 전달되지 않은 배정과 회신 없이 끝난 배정은 `reassign_role`의 `supersedes`로 교체합니다. 보내는 도중 끊긴 배정은 1분 뒤 같은 배정 ID로 `assign_role`을 다시 부릅니다. Orca 메일과 담당 대화에 전달된 기록이 없을 때만 다시 보냅니다. `goal_status`의 `unfinished`는 남은 배정의 이유와 다음 조치를 보여줍니다. 뒤에 끝난 배정이 앞선 일을 이미 마쳤으면 `link_followup`으로 연결합니다.

설치 프로그램은 비서와 개발·UI/UX·퀀트 PM의 작업 폴더에 하위 에이전트 파일을 만듭니다. Claude용은 `.claude/agents`, Codex용은 `.codex/agents`에 놓입니다. 비서 봇 폴더에 `guides/providers.json`이 있으면 그 등급표의 모델과 effort를 사용합니다. 등급표를 바꾼 뒤 설치를 다시 실행하면 파일이 갱신됩니다. 직접 고친 파일은 유지하고 결과의 `roles[].team`에 `preserved`로 표시합니다.

개인 config.json의 `roleProfiles`는 소유자가 승인한 native 봇 ID와 역할의 배열이다. 각 항목에 ownerId, roleId, botId, displayName, provider, model, effort, memoryRef, projectRevision, permissionRef와 skills를 둔다. skills는 스킬 이름을 키로 하고 승인된 원전의 로컬 절대 경로 path와 SHA-256 sha256을 값으로 둔다. 모델·effort 필드는 요청 설정이다. 실제 적용값은 native 증거에서 확인한다. 개인 원전과 바인딩은 로컬에 보관한다. 기존 제출·검색만 쓰는 설치는 roleProfiles 없이 동작한다.

첫 설정 명령은 선택한 봇 및 검증된 스킬로 아직 없는 roleProfiles를 생성합니다. 이때 모델과 effort 요청은 해당 봇의 기존 기본값을 따릅니다.

정식 업무를 접수한 비서는 먼저 bind_formal_item으로 모든 프로젝트·목표 ID·담당 PM 역할을 묶는다. 그다음 register_chat_goal에 자신의 원래 대화 ID를 전달한다. 정식 업무가 아닌 Item은 `itemNumber`를 함께 넘기면 그 목표를 이 Item에 묶어 PM이 일하는 동안 비서를 다시 깨우지 않는다. 목표의 원래 대화가 이 대화일 때만 묶이고, 등록이 실패하면 묶이지 않는다. 운영 Run 수신함을 쓰는 작업은 register_goal을 사용한다. goal_status에서 기준선, 후보, 배정, 실패 증거, 보고 영수증을 재조회한다. assign_role은 같은 배정 ID로 재시도한다. unknown이면 collect_role로 원래 Task와 대화를 대조한다. 확인할 수 없는 배정은 보류한다. 연구 봇의 요청·결과는 수동으로 전달한다.

업그레이드 전에 이미 접수했거나 운영자가 확인한 비정식 Item은 운영자가 실제 완료 근거를 확인한 뒤 비공개 `config.json`의 `legacyItemCompletions` 배열에 등록한다. 각 항목에 `itemUid`, `itemNumber`, `version`, `botId`, `chatId`를 Orca 조회 결과와 같게 적는다. 비서는 원래 대화에서 해당 버전으로 `complete_existing_item`을 호출한다. 버전이 바뀌면 운영자가 다시 확인한다. 소유자가 Item에서 직접 "닫기"라고 답했고 그것이 소유자의 마지막 행동이면, 설정 등록 없이 같은 승인으로 본다. 비서가 완료 기준을 실제 근거로 확인했으면 소유자에게 묻지 않고 그 근거를 `basis`에 적어 닫는다. 이 Item에 끝난 담당 작업이나 NAS 배포가 있으면 그 결과 ID를 `evidence`에 적어야 하고, Agent-One이 실제로 끝났는지 대조한다. 근거는 Item에 기록되고 소유자는 필요하면 다시 연다. 소유자가 열어 두라고 답했거나, 소유자에게 올린 질문이 열려 있거나, 아직 읽지 않은 회신이 있으면 닫지 않는다. 회신 없이 남은 배정 기록은 닫기를 막지 않고 닫은 기록에 남는다. 원본 비서 대화를 쓸 수 없게 되면(예: 구독 종료, 모델·한도 문제로 인한 연속 실패 `chat_turn_failed`) 같은 봇의 후속 비서 대화에서 `transfer_item_chat`을 먼저 호출한다. 연속 실패로 막힌 Item은 `list_stuck_item_chats`로 찾는다. 이 도구는 읽기만 한다. 소유자가 그 Item에서 닫기로 답했거나, 비서가 같은 `basis`를 넘겼거나, Agent-One이 그 대화의 연속 실패를 이 Item의 지금 판본에 기록했고, 원본 대화가 작업 중이 아니며, 진행 중인 작업자와 정식 결속이 없을 때만 이 후속 대화로 옮기고 이전 사실을 Item에 기록한다. 그다음 `item_progress`와 `complete_existing_item`을 새 Item 판본으로 호출한다. 정식 업무로 묶인 Item은 `complete_formal_item`의 PM·독립 OT·원본 보관·보고 검증을 거친다. 업데이트를 설치하기 전에 열린 비서 대화는 시작할 때의 도구 목록을 계속 쓰므로, 새로 생긴 도구(예: `transfer_item_chat`)가 목록에 보이지 않으면 그 대화의 MCP 연결을 다시 하거나 새 비서 대화를 열어야 한다.

Orca가 인증된 비서 채팅 신원을 전달하면 그 채팅이 소유한 Run으로 배정합니다. 채팅에서 등록한 목표의 공식 보고는 원래 비서 대화로 연결합니다. `finish`가 `report.chatReply`를 반환하면 비서가 그 문구를 그대로 답합니다. 뷰어가 실행 중이면 원래 대화의 완전한 비서 응답 한 건을 읽어 영수증을 기록합니다. 같은 후보로 `finish`를 다시 호출해도 영수증을 확인할 수 있습니다. 이전 설치판의 미확인 상태 메일도 같은 원래 대화에서 완전한 본문 한 건을 확인할 때에만 확정합니다. 운영자 터미널에서 `register_goal`로 시작한 목표는 기존 전용 Run 보고 경로를 사용합니다.

터미널 코디네이터의 전용 Run은 뷰어 호스트가 실행 중일 때 정식 회신을 원래 비서 대화로 전달합니다. 비서가 자신의 Run을 소유하면 네이티브 Orca 회신을 같은 대화에서 받습니다. 차단된 배정은 사유를 확인한 뒤 `reassign_role`로 보완하고, 후보의 실제 시험 실패는 `assign_rework`로 처리합니다. 후보 제출 전에 병렬로 맡긴 기준선 검토는 첫 후보 제출 후에도 회수할 수 있습니다. 교체 전 후보를 명시한 답변은 현재 후보의 검증에 사용하지 않습니다.

대기 전환 검증이 포함된 설치판에서 `item_progress`로 Item 버전을 읽고 `advance_item`을 호출합니다. 대기는 동일 Item에 연결되고 해당 비서 대화로 실행되는 Orca 일회성 사건을 사용합니다. 목표·범위 변경, 새 비용, 되돌리기 어려운 일처럼 소유자의 결정이 필요하면 원래 Item에 Needs you 질문을 올리고, 사용자가 답변하면 같은 대화가 재개됩니다. 현재 실행과 검증된 회신, 열린 질문을 찾지 못해도 막힘으로 판정하지 않는다. Item은 진행 중으로 두고 다시 볼 시각을 원장에 적으며, 그때까지 일하는 담당이나 살아 있는 깨움이 보이지 않으면 뷰어 호스트가 비서 대화를 깨운다. 간격은 30분에서 시작해 깨워도 그대로면 두 배씩 늘고 4시간을 넘지 않는다. "Agent-One 막힘" 메모를 단 대기는 소유자가 확인한 외부 문제와 대화 실행 연속 실패에만 쓰고, 예전 판이 짐작으로 붙인 표시는 비서가 Item을 읽거나 차례를 끝낼 때 지운다. Item 닫기는 지금 일하는 것이 확인된 담당(`active_worker`)과 읽지 않은 회신(`reply_uncollected`)이 있을 때만 막고, 보내지 못했거나 회신 없이 끝난 배정 기록은 닫은 기록에 남긴다. 비서는 진행할지 계속 기다릴지 스스로 정해 Item에 남기고, 로그인·자료 제공·결제처럼 소유자만 할 수 있는 조치가 필요할 때만 묻는다. 예정은 아직 시작하지 않은 일에만 쓴다. 등록 사건이 도착하면 원래 대화에서 `resume_item_wait`를 호출합니다. `item_changed`가 반환되면 최신 Item과 회신을 읽고 다시 판정합니다.

Orca는 봇 대화 안에서 보낸 Item 변경만 받는다. 그래서 뷰어 호스트의 확인은 Item을 바꾸지 않고 비서 대화를 깨운다. 기다리던 Item이 끝났거나 배포됐거나 소유자의 답만 남았거나 막혔던 담당이 다시 일하면, 비서가 `item_progress`로 Item을 읽거나 차례를 끝낼 때 진행 중으로 바뀐다. 한 대화의 복구 실행이 연속 4번 실패하면 호스트는 원장에만 기록하고, 같은 봇의 다른 비서 대화가 차례를 끝낼 때 Item에 막힘(`chat_turn_failed`)을 남긴다. 그 전에도 `list_stuck_item_chats`에 보이며 `transfer_item_chat`으로 옮길 수 있다. 원래 대화가 다시 차례를 끝내면 그 Item을 읽지 않았어도 기록과 막힘을 지우고, 시작하지 않은 Item은 예정으로 되돌려 비서에게 한 번 더 보여 준다. 자동 복구는 실질 변화 없이 정상 종료한 차례가 3번이거나 실패가 5번 쌓이면 새 요청을 만들지 않고 `recovery_exhausted`로 남기며, 같은 봇의 비서 대화가 차례를 끝낼 때 진행 중 Item에 이유를 한 번 적는다. 소유자에게 묻거나 막힘으로 바꾸지 않는다. 담당 작업·작업 결과·등록 회신·배정 회신이 달라지거나 소유자 행동·예약 깨움 기록이 생기면 다시 세고, 봇의 일반 댓글은 세던 횟수를 지우지 않는다. 횟수는 Item 단위로 세므로 새 요청 ID로 진행을 다시 요청해도 이어지고, 기다리던 Item의 배포처럼 새 사건이 깨운 요청은 처음부터 센다. 오래 조용한 Item을 30분에서 4시간 간격으로 확인하는 것은 실패 상한 전까지 계속한다. 도착한 지 10분이 지난 미수집 회신은 비서에게 한 번 알린다. 배정이 `not_sent`(`orca_timeout`)로 끝나면 아무것도 보내지 않은 것이므로 같은 배정 ID로 다시 보낸다.

Windows 설치는 비서·독립 OT·도서관·기술조사 봇의 작업 폴더에 Codex, Claude, Antigravity용 명령 검사 훅을 모두 등록합니다. Codex에서는 해당 프로젝트 훅의 신뢰를 확인합니다. 공급자와 관계없이 비서 대화에서 시험해야 합니다. Claude 비서의 본 대화가 봇 작업 폴더와 임시 폴더 밖의 파일을 편집 도구로 고치는 것도 거부합니다. 이 훅은 비서의 셸 도구가 직접 실행하는 `orca bot item set --status waiting`을 거부합니다. 검증된 대기는 `advance_item`을 거치며, 예정 Item에 진행 가능한 작업이나 활성 담당자가 있으면 진행 중으로 전환합니다.

비서의 등록된 Stop 훅은 턴이 끝날 때 원래 대화의 Item을 재조회합니다. 등록된 설치 관리자가 선택된 판본의 해시와 설치 파일을 확인한 뒤 실행합니다. 한 번에 최대 8개를 확인하며 다음 턴에 이전 페이지에 이어서 처리합니다. Stop 훅에 대한 프로젝트 신뢰와 같은 대화의 상태 전환을 설치 후 확인합니다. 설치판을 복귀한 경우 이전 런타임을 가리키도록 등록된 훅도 복귀해야 합니다.

[GitHub 검토 수신 도구와 등록 절차](github-review-receipt.md)를 따릅니다. 원래 비서 대화가 있는 Windows PC에서 동일한 등록과 영수증을 사용합니다.

등록된 외부 회신과 Item에 결속된 해결 배정 결과는 실행 중인 뷰어를 통해 기존 대화로 돌아옵니다. [등록 회신과 해결 배정](registered-item-replies.md)을 참고합니다.

Item 도구가 `recovery_queued`를 반환하면 운영 뷰어가 기존 대화에 복구 작업을 전달합니다. 비서는 문제의 원인을 확인하고 승인 범위에서 가능한 해결을 실행합니다. 뷰어를 다시 시작해도 실행 기록을 이어서 확인합니다. 같은 Item의 새 전문 작업 결과도 확인하여 차단된 기존 대화를 다시 시작합니다.

Orca 설치판이 `bot item set --help`에서 `--wake-id`를 지원하면 Agent-One이 검증한 사건 ID를 Orca에도 전달합니다. 직접 명령의 대기 차단 설치 여부는 동일 호스트에서 사건 없는 전환 거부와 동일 Item의 등록 사건 수락을 대조합니다.

FAIL 증거의 ID와 이를 낸 후보, 원래 배정 ID를 assign_rework에 지정한다. 수정 후보를 replace_candidate로 제출하고 원래 시험을 다시 수행한다. 독립 검수는 재시험한 ot: 증거를 인용한다. 권한 철회는 그 목표 판본의 과거 후보 링크까지 차단한다. 운영 전에는 격리 설치에서 첫 접수·반려·재검수·보고를 확인한다. 복귀 시 모든 writer를 정지하고 전환 직전 일관된 DB 백업과 검증된 설치판을 한 쌍으로 복원한다. 이후에 들어온 업무는 별도로 보존해 재조정한다.

공동 정식판 후보 접수는 [Agent-One 후보 접수](publication-intake.md)를 참고합니다.

### 프로젝트 인수인계

비서는 목표 등록 후 `record_project_progress`로 마지막 결정, 다음 행동과 근거를 남깁니다. 새 PM 배정은 이 기록을 작업 지시보다 먼저 전달받습니다. 개인 설정 폴더의 브리프를 다른 프로젝트와 공유하지 마세요. [파일 위치와 대시보드에서 찾는 방법](../optional/dashboard.md#프로젝트-진행현황과-pm-세션)

여러 프로젝트를 한 답변으로 보고하려면 각 `finish`가 돌려준 `report.chatReplyBlock`을 같은 원래 대화에 한 번씩 그대로 싣는다. 프로젝트별 PM 회신과 필요한 독립 판정, 공식 보고 도착이 모두 확인되어야 전체 Item을 완료할 수 있다. 원래 비서 대화를 자동으로 다시 깨우려면 본체 뷰어 서비스가 실행 중이어야 한다. 선택 설치 대시보드만 실행하면 공식 회신의 자동 확인과 후속 호출이 진행되지 않는다.

프로젝트 NAS 직접 배포의 연결 확인과 원래 요청 조회는 [등록 배포 경로](registered-item-replies.md#프로젝트의-nas-직접-배포-등록)를 따릅니다.
