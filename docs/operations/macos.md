# Mac 배포와 운영

한 프로젝트에는 한 소유자, 전용 비서, 독립 OT 비서, 로컬 SQLite 디렉터리 및 소유자의 NAS 보관 경로를 지정한다. Orca가 기본 채팅·작업 실행·워커·메모리를 담당한다. Agent-One은 두 비서의 표준입출력 MCP 도구와 읽기 전용 HTTP 뷰어로 실행된다.

대시보드는 같은 운영 계정의 전용 원장 폴더를 사용한다. 지원하는 본체가 기동하면 원문 뷰어는 사용자 전용 파일 `viewer-instance.json`을 만들고, 기존 루프백 수신 주소에서 매번 새 확인값으로 실행 빌드를 증명한다. 이전 공식 서명판으로 복귀하면 남은 기록만으로 실행 빌드를 표시하지 않으며 설치판은 계속 확인할 수 있다. [버전 표시 안내](../optional/dashboard.md#화면-크기와-첨부)

새 본체는 검증한 배포물의 관리 도구로 별도 시작 명령을 준비한 뒤 지정된 원문 뷰어 서비스의 실행 위치를 전환한다. 이전 관리 도구는 새 패키지 파일 목록을 인식하지 못할 수 있다. 이전 서명판으로 복귀할 때는 이전 선택과 시작 명령을 함께 복원한다. 기존 개인 설정과 원장은 동일한 위치에서 사용한다.

## 배포 파일

검토한 커밋에서 `node release/bundle-macos.mjs <commit> <orca-version> <new-tar.gz>`를 실행한다. 출력된 배포 파일 SHA-256과 패키지 매니페스트 SHA-256을 인계한다. 배포 Mac에서 두 SHA를 대조하고 새 개인 디렉터리에 압축을 푼다. 압축 안의 Agent-One 디렉터리에는 package, release/prepare-macos-operations.mjs, 플랫폼 관리 명령과 이 운영서가 들어 있다. 이 디렉터리에서 아래 준비 명령의 PACKAGE는 package의 절대 경로다. 포함된 패키지를 사용할 때는 create-macos-package 명령을 생략한다.

## 개인 설정

Mac 계정만 접근 가능한 새 디렉터리(0700)에 config.json(0600)을 만든다. SQLite DB는 같은 디렉터리에 생긴다. 프로젝트·소유자가 다른 설정은 각각 별도 디렉터리에 둔다. 아래 예시는 배포할 컴퓨터에서 실제 값으로 채운다.

```json
{
  "ownerId": "owner:local", "projectId": "project:agent-one", "libraryId": "library:projects",
  "producerId": "bot:secretary", "evaluatorId": "bot:independent-ot",
  "origin": "https://mac.example.ts.net:10443",
  "orcaExecutable": "/absolute/path/to/orca",
  "report": {"runId": "run_REPLACE", "senderHandle": "term_REPLACE"},
  "nas": {"ownerId":"owner:local","libraryId":"library:projects","sinkId":"nas:projects",
    "account":"dedicated-account","host":"approved-nas","share":"Projects","mountPoint":"/Volumes/Projects","project":"Agent-One"},
  "viewer":{"port":18443,"login":"owner@example.invalid","passwordSha256":"REPLACE_WITH_64_HEX"}
}
```

도서관 저장 위치는 설치할 때 고른다. 위 예시처럼 `nas`에 SMB 마운트를 쓰면 NAS를 사용하며 기존 설정은 그대로 동작한다. NAS가 없으면 `nas`를 `{"location":"local","ownerId":"owner:local","libraryId":"library:projects","sinkId":"local:projects","localRoot":"/Users/me/Agent-One-Library"}`처럼 바꿔 이 Mac의 폴더를 지정한다. `localRoot`는 실제 경로의 절대 경로(심볼릭 링크 아님)이고, 현재 계정 소유이며 그룹·다른 사용자 쓰기 권한이 없는 기존 폴더여야 한다(`mkdir -m 700`). SMB로 연결한 NAS 폴더를 `localRoot`로 쓰지 않는다. NAS는 위의 SMB 설정으로 지정해야 호스트·공유·계정 확인을 거친다. 보관 형식과 정식 수락 조건은 NAS와 같고, doctor 결과에 `"library":"local"`, `"smb":"not_used"`가 표시된다. 로컬 폴더는 Mac 고장 시 함께 잃으므로 Time Machine 등 별도 백업을 권장한다. 저장 위치를 바꾸면 새 위치에 새 보관소가 생기며 기존 보관본은 원래 위치에 남는다.

report에는 전용 Orca 보고용 Run ID와 그 코디네이터의 핸들을 넣는다. 대화 재사용 설정은 `roleProfiles`에 연결한 로컬 봇에 적용한다. 이 배열을 사용하지 않으면 `producerId`, `evaluatorId`와 선택한 `librarianId`에 `orca bot list`가 반환한 로컬 봇 ID를 지정한다. NAS 설정은 실제 SMB 마운트에 기록된 호스트·공유·계정과 일치해야 한다. viewer.login은 실제 개인 Tailscale 로그인이다. 강한 임의 비밀번호는 사용자에게만 전달하고 설정에는 해당 UTF-8 비밀번호의 SHA-256만 입력한다. NAS 계정의 암호는 운영체제 마운트가 관리한다.

## 릴리스 준비

```sh
node release/create-macos-package.mjs "$PACKAGE" "$VERIFIED_COMMIT" "$(orca --version)"
node release/prepare-macos-operations.mjs "$PACKAGE" "$TRUSTED_MANIFEST_SHA256" "$INSTALL" "$CONFIG" "$LAUNCHERS"
```

변수에는 절대 경로와 검토한 판본을 사용한다. 준비 명령은 확인한 Orca 봇의 `SOUL.md`에 공통 세션 규칙을 한 번 추가한다. `sessionPolicy`에 확인한 역할과 보존한 개인 규칙을 기록한다. `waiting_for_local_bots`에는 연결이 필요한 역할이 표시되며, 본체 선택과 기본 런처 생성은 완료한다. 이때 봇 지침과 Codex 기록은 보류한다. 봇을 연결한 뒤 기존 런처 디렉터리에 `--upgrade`로 다시 실행한다. 로그인 항목, MCP 등록과 네트워크 경로는 운영 활성화 단계에서 설정한다. 런처 디렉터리는 새 경로여야 한다. 준비 후 `"$LAUNCHERS/doctor"`로 Orca 연결, 보고 수신함 조회, 전용 SMB 마운트, DB 및 뷰어 설정을 검사한다. 시작 전 producer와 evaluator 런처 각각에 MCP tools/list를 보내 등록 범위를 확인할 수 있다.

설치 시 현재 계정의 연결된 봇에 대해 대기 중인 `Home`·`Look Around`와 보관 기록 중 조건에 맞는 대화를 읽기 전용으로 조회한다. `codexRecents.state`가 `preview`이면 `idleSystemCandidates`에 유휴 시스템 대화 수, `unclassifiedArchives`에 관리 여부를 구분할 수 없는 보관 기록 수를 표시한다. 제목과 대화 ID는 출력하지 않는다. 구역 생성, 이동, 읽음 처리는 수행하지 않는다. 읽기 전용 기능이 없는 판본은 `preview_unavailable`을 표시한다. 사용자 구역과 읽음 상태는 그대로 유지된다. 새 후보를 조회하려면 `"$LAUNCHERS/codex-recents"`로 다시 실행한다.

## 전용 시험 비서의 원래 대화 등록

Codex 봇의 일반 MCP 프로세스에 대화 신원이 전달되는지 먼저 확인한다. 시험 비서의 원래 대화에서 `register_chat_goal`을 호출하면 목표와 대화가 함께 등록된다. `register_goal`은 별도 경로의 목표만 등록한다.

일반 MCP에서 원래 대화 인증 오류가 발생하는 Mac에서는 새 시험 비서의 역할 지침에 아래 내용을 한 번 지정할 수 있다. 설치 담당자가 자리표시자를 서명 확인한 설치에서 생성한 **해당 비서의 producer 런처 절대 경로**로 바꾼다.

> 원래 대화에서 받은 목표는 `register_chat_goal`로 등록한다. 그 호출이 실패하면 `register_goal`로 대체하지 않는다. `orca bot chats --environment local --json`에서 `self=true`인 대화가 하나인지 확인하고 그 ID를 사용한다. 일반 MCP가 원래 대화 인증을 요구하면 현재 대화의 native 셸에서 아래 producer 런처로 같은 호출을 한 번 실행한다. 대화 신원은 Orca가 제공한 환경을 상속한다. 또 실패하면 원래 오류를 보고한다.

```python
import json
import subprocess

def call_in_current_chat(name, arguments):
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": name, "arguments": arguments}}
    reply = subprocess.run(
        ["/absolute/path/to/verified/launchers/producer"],
        input=json.dumps(request) + "\n", text=True,
        capture_output=True, check=True,
    )
    return json.loads(reply.stdout)["result"]
```

이 방법은 원래 대화의 셸에서 같은 서명판을 호출한다. 시험 비서는 `isError`를 확인하고 성공한 경우 `goal_status`로 목표와 기준을 다시 조회한다. 일반 MCP의 인증 지원 여부와 셸을 통한 등록 성공은 각각 기록한다.

## 전용 시험 독립 검수

시험에 연결한 독립 OT 봇의 도구 목록을 확인한다. 같은 이름이나 같은 `inspect`·`evidence`·`ot` 기능을 가진 다른 프로젝트의 도구가 있다면 시험 대상과 구별할 수 있어야 한다. 새 격리 시험 봇에는 다른 프로젝트의 자체 도구를 등록하지 않는다. 호스트 도구가 같은 기능을 제공하면 해당 시험 봇에서만 도구 설정의 **Your MCP servers**를 끈다.

일반 MCP에 현재 대화 신원이 전달되지 않는 환경에서는 해당 프로젝트 설치의 **evaluator 런처 절대 경로**를 전용 독립 OT 봇의 지침에 한 번 지정한다. 검수 봇은 배정을 받은 대화의 셸에서 위 예시를 사용하되 실행 파일을 그 evaluator 런처로 바꾼다. 이 경로로 `inspect`를 호출해 원본을 읽고 같은 후보의 `evidence`와 `ot`를 기록한다. 원장이나 후보가 일치하지 않으면 검수 차단 원인을 회신한다.

`evidence.testId`에는 배정받은 독립 시험의 `ot:` 기준 ID를 넣고, `evidence.id`에는 그 검사 결과를 구분하는 고유 ID를 넣는다. `ot.evidenceIds`와 Orca 회신의 `requiredOutputs.evidence_refs`에는 저장에 성공한 `evidence.id` 값들을 넣는다. 원래 시험 기준을 바꿔야 하면 해당 목표 소유자의 승인을 받는다.

## 기존 설치 업데이트

기존에 신뢰한 Agent-One 공개키로 정식판의 릴리스에 동봉된 체크섬의 서명 파일(예: `SHA256SUMS-4814ed3.txt.sig`)를 검증한다. Mac 배포 파일과 패키지 매니페스트 해시를 각각 대조하고 새 폴더에 푼다. 그 배포 파일의 준비 스크립트와 기존 설치·개인 설정·런처 절대 경로를 사용한다. 같은 Mac에 연결된 프로젝트가 여러 개면 각 프로젝트의 기존 설정 경로로 실행한다.

```sh
node release/prepare-macos-operations.mjs "$PACKAGE" "$TRUSTED_MANIFEST_SHA256" "$INSTALL" "$CONFIG" "$LAUNCHERS" --upgrade
```

설치판은 신규 설치와 같은 세션 정책을 현재 연결된 봇과 로컬 Codex에 적용한다. 이미 등록한 MCP와 뷰어 런처 주소, 개인 설정과 SQLite를 그대로 쓴다. 적용이 끝나면 `selected`, `sessionPolicy`, `codexRecents`를 확인한다. `team`에는 역할 봇마다 팀원 파일과 SOUL 팀 운영 구간의 결과가 있다. 사용자가 쓴 SOUL 본문은 그대로 두고, 팀 운영 절과 직전 판 이후 바뀐 지침 문단을 표시 구간 하나로 끝에 붙인다. 사용자가 그 구간을 고쳤으면 유지한다. `briefing`에는 업데이트 브리핑 결과가 있다. 새 판본을 고르면 설치한 커밋의 공동 정식판 태그를 GitHub에서 찾아, 비서 봇의 "Agent-One 업데이트 소식" 대화에 바뀐 점 브리핑을 판본마다 한 번 맡긴다. 소식 대화가 없으면 비서 Home Chat에 대화를 열어 달라고 한 번 부탁한다. 상태는 개인 설정 폴더의 `briefing.json`에 남는다. `gh`는 PATH의 것을 쓰며, 다른 경로는 개인 설정의 `githubExecutable`에 적는다. 브리핑이 실패해도 고른 판본은 그대로이고 `briefing.state`가 `unconfirmed`로 나온다. 기존 프로세스는 진행 중인 작업을 마친 뒤 서비스별로 다시 연결한다. `"$LAUNCHERS/doctor"`와 동일 대화 ID 재사용, Codex 미확인 후보와 구역·읽음 상태 보존을 확인한다. 서명된 이전 판본으로 되돌릴 때는 검증한 그 판본의 패키지를 현재 준비 스크립트에서 같은 `--upgrade` 명령으로 선택한다.

## 자동 업데이트

개발 단계에는 `updater/settings.json`에 `"channel": "dev"`를 넣어 정식판 대신 `dev` 브랜치의 최신 CI 빌드를 서명 없이 받을 수 있다. [개발 브랜치와 묶음 출시](dev-branch.md#pc에서-바로-쓰기dev-채널)

자동 업데이트를 켜면 10분마다 새 Mac 전용판(`agent-one-macos-arm64-v…`)과 예전 공동 정식판(`agent-one-v…`)을 확인한다. Windows 전용 정식판은 받지 않는다. 체크섬 서명을 고정된 `agent-one-release` 키로 확인하고, Mac 배포 파일 해시와 패키지 매니페스트 해시·커밋을 대조한다. 일하는 Agent-One 대화를 체크포인트에서 멈추게 한 뒤([업데이트 우선 설치](update-priority.md)) 위의 `--upgrade` 명령을 그 판본의 준비 스크립트로 실행하며, 끝나면 비서가 업데이트 브리핑을 한다. 같은 판본의 업그레이드가 실패하면 다시 시도하지 않는다. 사용자가 이전 판본으로 되돌리면 그 판본에 머문다.

자동 업데이트가 들어 있는 판본을 위 절차로 한 번 설치한 뒤, 프로젝트의 개인 설정마다 한 번 실행한다. `gh`는 로그인되어 있어야 하며, PATH에 없으면 개인 설정의 `githubExecutable`에 절대 경로를 적는다.

```sh
node "$INSTALL/releases/$(cat "$INSTALL/selected")/platform/macos/auto-update.mjs" setup "$INSTALL" "$CONFIG" "$LAUNCHERS"
```

켤 때 지금 설치된 커밋의 Mac 정식판 태그를 시작점(`updater/last-applied.json`)으로 적는다. 정식판이 아닌 빌드를 쓰고 있으면 자동으로 바꾸지 않고 `held_untagged_install`로 머문다. 정식판을 위 절차로 설치한 뒤 다시 `setup`하면 이어서 동작한다. 같은 설치 폴더를 여러 프로젝트가 함께 쓰면, 먼저 업그레이드한 프로젝트가 판본을 바꾼 뒤 다른 프로젝트도 자기 설정으로 같은 판본의 `--upgrade`를 실행한다. Orca가 꺼져 있으면 뷰어가 아닌 Agent-One 실행이 없을 때를 조용한 때로 본다. 개인 설정 폴더의 `updater`에 설정과 실행 파일이 생기고, `~/Library/LaunchAgents`에 `com.agent-one.updater.…` 로그인 항목이 등록된다. 실행할 때마다 지금 고른 판본의 업데이트 도구를 쓰므로 도구도 새 판본과 함께 바뀐다. 결과는 `updater/result.json`, 기록은 `updater/update.log`에 남는다. 끄려면 `auto-update.mjs remove "$CONFIG"`를 실행한다. 자동 업데이트가 없는 이전 판본으로 되돌리면 실행 파일이 10분마다 실패만 남기므로, 그때는 먼저 끈다. SQLite 백업과 격리 설치 시험은 Windows와 달리 하지 않으며, 수동 `--upgrade`와 같다.

열린 Item 점검: 자동 업데이트가 돌 때마다 [`item-health.mjs`](../../packages/runtime/item-health.mjs)가 Agent-One 봇들의 열린 Item을 모델 없이 규칙으로 점검한다(1시간에 한 번). 완료 조건인 Agent-One PR이 병합·닫힘, 다른 Item이 이어받음, Agent-One 업데이트로 막힌 단계를 다시 시도할 때, 확인 예약 반복(5·10·20개째), 진행 중인데 돌고 있는 작업 없이 2시간 조용함, 예약 없는 대기 6시간, 진행 중 하루 넘음, 예정 Item 일주일(비서가 아닌 봇은 하루)이면 그 Item의 대화(닫혔으면 Home Chat)에 한 번 알린다. 담당 봇이 카드 대신 댓글로 소유자에게 물었고(승인 요청, 여쭙니다 등) 그 뒤 소유자 답이나 봇의 다른 글이 없으면, 기록이 바뀐 Item의 최근 기록만 읽어 찾아내 같은 내용을 질문 카드로 올리라고 가장 먼저 알린다. 댓글 질문은 확인 필요로 잡히지 않아 소유자 목록에서 '대기'로 숨기 때문이다. GitHub 댓글을 기다리는 Item은 그 이슈·PR의 댓글을 직접 읽어, 대기를 건 뒤 다른 사람이 올린 댓글이 있는데도 깨어나지 않았으면 알린다. Orca는 다른 GitHub 앱(클로드의 GitHub 연결 등)으로 올린 댓글로는 대기를 깨우지 않기 때문이다(2027-01-01). 하루 넘게 소유자 답을 기다리는 Item과 열린 Item 없이 하루 넘게 조용한 대화(다른 봇이 열어 "봇 이름: " 제목이 붙은 배정 대화는 제외)는 하루 한 번 비서 Home Chat에 묶어 보낸다. 같은 Item·대화는 한 번만 올리고 대화는 10개까지만 적는다. 한 대화로 보내기가 실패해도 이미 보낸 대화에는 다시 보내지 않는다. 시간 값은 파일 맨 위 `LIMITS`에 있다. 상태는 `item-health.json`, 결과는 `item-health-result.json`(Windows)이나 자동 업데이트 결과의 `items`(Mac)에 남는다.

최신 Claude 모델: 자동 업데이트가 돌 때 [`claude-models.mjs`](../../packages/runtime/claude-models.mjs)가 6시간에 한 번, 일하는 대화가 없을 때만 `claude update`를 실행한다. Orca의 모델 목록은 설치된 Claude Code가 정하므로 옛 Claude Code에는 새 모델이 나타나지 않는다. 그다음 Orca 봇 설정에 `claude-sonnet-5-5`처럼 버전이 박힌 Agent-One 봇을 공식 `orca bot set`으로 별칭(`sonnet` 등)으로 바꾼다. 별칭은 대화를 시작하거나 이어받을 때마다 그 계열의 최신 모델이 된다. 대화마다 쓰던 계열과 추론 강도는 유지한다. Opus 5.5로 하던 대화는 최신 Opus로, Sonnet 5.5로 하던 대화는 최신 Sonnet으로 간다. `orca bot set`은 그 봇의 모든 대화를 기본값으로 바꾸므로, 대화별 값은 Orca 앱의 모델 선택기와 같은 로컬 요청(`agentSession.setOption`)으로 맞춘다. 이 요청은 CLI에 없는 Orca 내부 기능이라, 거절되면 `orca bot set`을 실행하지 않고 결과의 `kept`에 이유를 적는다. 봇 모델은 Orca 저장소를 읽기 전용으로 열어 확인하며, 읽을 수 없으면 아무것도 바꾸지 않는다. 끄려면 업데이트 `settings.json`에 `"claudeUpdate": "off"`를 넣는다. 상태는 `updater/claude-models.json`, 결과는 자동 업데이트 결과의 `claude`에 남는다.

한도 조기 초기화: 자동 업데이트가 돌 때마다 [`limit-resume.mjs`](../../packages/runtime/limit-resume.mjs)가 Claude 5시간·주간 한도로 멈춘 열린 Agent-One 봇 대화를 찾는다. Orca는 한도가 예정보다 일찍 풀려도 처음 받은 초기화 시각까지 대화와 봇끼리 보낸 메일을 붙잡아 둔다. 멈춘 뒤에 Orca가 새로 읽은 사용량이 100% 아래로 내려갔으면 `orca agent send`로 멈춘 지점부터 이어서 하라고 보낸다. Orca는 창이 앞에 있을 때만 사용량을 새로 읽으므로, 그 기록으로 알 수 없으면 Claude Code로 Haiku에 짧은 요청을 하나 보내 한도가 풀렸는지 확인한다. 이 확인은 멈춘 대화가 있을 때만 하고 기본 계정만 지원한다. 멈출 때마다 대화당 한 번만 보내고(같은 대화는 1시간 간격), 그 시각이 지난 대화는 Orca에 맡긴다. 상태는 `limit-resume.json`, 결과는 `result.json`의 `limitResume`에 남는다. 한도로 멈춘 대화에는 Item 복구·재확인 알림과 Item 점검 알림을 보내지 않고, 한도가 풀리면 보낸다(2026-12-31).

### GitHub 자동 처리와 Mac 전용판 게시

자동 업데이트가 한 번 돌면 `com.agent-one.autopilot.…` 로그인 항목도 만든다. 이 항목은 5분마다(할 일이 없으면 20분마다만 GitHub를 읽는다) 지금 고른 판본의 `github-autopilot.mjs`를 `mac`으로 실행해 PR 병합, 이슈 전달, Mac 전용판 게시를 한다. 상태는 `updater/autopilot.json`, 기록은 `updater/autopilot.log`에 남는다. 끄려면 `updater/settings.json`에 `"autopilot": "off"`를 넣는다. 작업 저장소 경로를 비서에게 알리려면 `agentOneRepo`를 넣는다.

Mac 전용판을 암호 입력 없이 서명하려면 Mac 키를 키체인의 ssh-agent에 올리고, 공개키 파일 경로를 `updater/settings.json`의 `macReleaseKey`에 적는다.

```sh
ssh-add --apple-use-keychain ~/.ssh/<Mac 릴리스 키>
```

`macReleaseKey`가 없거나 서명이 실패하면 게시하지 않고 멈춘 뒤 비서에게 이유를 알린다. 이 설정은 `setup`을 다시 실행해도 남는다.

## 운영 활성화

매니페스트의 Orca 버전은 패키지를 준비한 버전입니다. 버전이 바뀌면 현재 로컬 CLI의 지원 옵션에서 같은 세션과 Run을 가리키는 호출 형식을 선택합니다. `doctor`로 런타임 도달과 보고 수신함을 확인합니다. 필요한 명령 계약을 확인할 수 없는 Orca 작업은 보류합니다.

운영 적용 승인 뒤 두 **서로 다른** Orca 봇에 각각 전용 명령을 등록한다. 아래 예시는 공백 없는 런처 경로 기준이다. 공백이 있으면 Orca 명령 문자열 안에서도 해당 실행 경로를 인용한다.

```sh
orca bot tools add "$LAUNCHERS/producer" --name agent-one --bot "$SECRETARY"
orca bot tools add "$LAUNCHERS/evaluator" --name agent-one-ot --bot "$OT_BOT"
"$LAUNCHERS/viewer"
```

도서관봇을 사용하는 프로젝트는 개인 설정에 비서·OT와 다른 `librarianId`를 지정하고 해당 봇에 `"$LAUNCHERS/librarian"`을 등록합니다. 이 도구는 `search`, `read_original`을 제공합니다. 위키 층을 지원하는 설치판은 `wiki_list`, `wiki_read`, `wiki_write`도 제공하며, 도서관봇은 도서관 루트의 `wiki/projects/<프로젝트>` 폴더에만 노트를 씁니다([위키 설계](../plan/library-wiki.md)). 중간·종료 보관은 기본으로 켜져 있습니다. 비서가 결정·중간 산출물을 제출 전에 보존할 수 있고, 기록된 관리 시험의 PASS·FAIL 요약과 비서가 닫은 Item의 설명·완료 기준·기록은 자동으로 보관합니다. 끄려면 개인 설정에 `"checkpointCapture": false`를 적습니다.

뷰어는 설정한 IPv4 루프백 포트에만 바인딩한다. 별도 터미널에서 기존 Serve와 충돌하지 않는 승인된 사설 HTTPS 포트를 연결한다. 예시 포트가 이미 사용 중이면 적용을 중지한다.

```sh
tailscale serve --https=10443 http://127.0.0.1:18443
```

같은 주소의 `/items`는 아이템 대시보드다. 열린 Item의 단계와 일하는 봇을 보여 주는 읽기 전용 화면이다. 뷰어가 5분마다 남기는 기록과, 열 때 읽는 Orca의 `orca-usage-readings.json`(Claude 사용량)을 보여 준다. 남은 메모리는 Windows에서만 보인다.

휴대폰은 Tailscale에 로그인하고 Orca 보고에 표시된 링크를 연다. HTTP Basic 이름은 agent-one이다. 뷰어는 Serve가 전달한 소유자 로그인과 별도 비밀번호를 모두 확인한다. 계속 실행할 운영 환경에는 준비 단계에서 생성한 viewer LaunchAgent plist가 있다. 지속 등록과 경로 상시화는 운영 활성화 때 해당 Mac 소유자가 승인한 범위에 적용한다.

## 실제 업무

1. 정식 업무는 원래 Item에서 bind_formal_item으로 모든 프로젝트·목표 ID·담당 PM 역할을 먼저 등록한다. 비서는 각 목표를 register_chat_goal로 고정하고 assign_role로 배정한다. 등록된 PM의 검증된 회신에서 실제 파일명과 바이트를 받아 submit으로 목표·판본·필수 시험과 함께 제출한다. 텍스트와 첨부는 모두 표준 Base64 바이트다. 같은 요청은 같은 goalId와 revision을 사용한다. 요구 변경은 새 revision, 같은 요구의 수정본은 직전 후보 해시와 replace_candidate를 쓴다.
2. 비서는 실제 확인한 각 필수 시험을 evidence로 제출하고 candidate를 독립 OT 비서에 전달한다. OT 비서는 inspect로 NAS 판본을 직접 읽어 검사하고 별도 evidence와 ot를 제출한다. OT 증거의 testId는 ot:로 시작한다. 각 도구의 구체적인 인자는 Orca 도구 스키마에서 확인할 수 있다.
3. 비서는 확인한 미해결 결함 수와 candidate로 finish를 호출한다. 수락된 후보에 report.chatReply가 반환되면 원래 대화에서 그 본문 전체를 한 번 답한다. 같은 후보의 실제 응답을 확인하면 report.delivery가 verified로 바뀐다. 이미 확인한 본문은 다시 보내지 않는다.
4. 권한 회수 시 `"$LAUNCHERS/revoke" "$GOAL_ID" "$REVISION"`을 사용한다. 다음 열람에서 해당 판본을 차단한다.

업그레이드 전에 이미 접수했거나 운영자가 확인한 비정식 Item은 운영자가 실제 완료 근거를 확인한 뒤 비공개 `config.json`의 `legacyItemCompletions` 배열에 등록한다. 각 항목에 `itemUid`, `itemNumber`, `version`, `botId`, `chatId`를 Orca 조회 결과와 같게 적는다. 비서는 원래 대화에서 해당 버전으로 `complete_existing_item`을 호출한다. 버전이 바뀌면 운영자가 다시 확인한다. 소유자가 Item에서 직접 "닫기"라고 답했고 그것이 소유자의 마지막 행동이면, 설정 등록 없이 같은 승인으로 본다. 비서가 완료 기준을 실제 근거로 확인했으면 소유자에게 묻지 않고 그 근거를 `basis`에 적어 닫는다. 이 Item에 끝난 담당 작업이나 NAS 배포가 있으면 그 결과 ID를 `evidence`에 적어야 하고, Agent-One이 실제로 끝났는지 대조한다. 근거는 Item에 기록되고 소유자는 필요하면 다시 연다. 소유자가 열어 두라고 답했거나, 소유자에게 올린 질문이 열려 있거나, 아직 읽지 않은 회신이 있으면 닫지 않는다. 회신 없이 남은 배정 기록은 닫기를 막지 않고 닫은 기록에 남는다. 원본 비서 대화를 쓸 수 없게 되면(예: 구독 종료, 모델·한도 문제로 인한 연속 실패 `chat_turn_failed`) 같은 봇의 후속 비서 대화에서 `transfer_item_chat`을 먼저 호출한다. 연속 실패로 막힌 Item은 `list_stuck_item_chats`로 찾는다. 이 도구는 읽기만 한다. 소유자가 그 Item에서 닫기로 답했거나, 비서가 같은 `basis`를 넘겼거나, Agent-One이 그 대화의 연속 실패를 이 Item의 지금 판본에 기록했고, 원본 대화가 작업 중이 아니며, 진행 중인 작업자와 정식 결속이 없을 때만 이 후속 대화로 옮기고 이전 사실을 Item에 기록한다. 그다음 `item_progress`와 `complete_existing_item`을 새 Item 판본으로 호출한다. 정식 업무로 묶인 Item은 `complete_formal_item`의 PM·독립 OT·원본 보관·보고 검증을 거친다. 업데이트를 설치하기 전에 열린 비서 대화는 시작할 때의 도구 목록을 계속 쓰므로, 새로 생긴 도구(예: `transfer_item_chat`)가 목록에 보이지 않으면 그 대화의 MCP 연결을 다시 하거나 새 비서 대화를 열어야 한다.

## 중지와 복구

포그라운드 Serve와 viewer는 각 프로세스에서 종료한다. 지속 등록했다면 해당 viewer 서비스만 내린다. 전용 봇의 해당 도구만 Orca의 bot tools rm으로 해제한다. 새 판본 선택에는 관리 명령의 stage 및 select를 쓰며, 이전 판본으로 복귀할 때는 검증된 이전 매니페스트를 select한다. 뷰어와 MCP 프로세스는 선택된 판본을 시작 시 고정하므로 전환 후 재시작한다. 비공개 config 및 SQLite 디렉터리는 판본 간 보존한다.

## 라이브러리 검색

파일 검색이 필요할 때 비서의 `search` 도구에 현재 `libraryId`와 검색어를 전달합니다. 검색은 보관 영수증이 확인된 현재 프로젝트의 파일 이름과 원본 ID를 찾습니다. 색인을 갖춘 64 KiB 이하의 TXT, Markdown, CSV, JSON은 본문도 검색합니다. 기존 판본에 본문 색인이 없으면 파일 이름과 원본 ID를 검색할 수 있습니다. 해당 판본의 기존 제출값과 원본을 동일하게 재제출하면 NAS 영수증을 대조한 후 로컬 본문 색인을 채웁니다. 도구가 반환하는 링크는 같은 원문의 정확한 판본을 가리키며 철회한 판본은 검색에서도 빠집니다. `complete: false`이면 일부 원문을 확인하지 못했거나 요청 범위를 확인하지 못한 상태입니다.

검색 응답의 `archiveVerificationFailures`는 일치한 보관 자료의 검증 상태를 전합니다. `unknown`은 확인 불가, `denied`는 검증 거부, `pending`은 검증 대기, `conflict`는 보관 요청 불일치, `receipt_mismatch`는 보관 영수증 불일치입니다. 봇은 불완전한 검색 결과와 함께 반환된 코드를 전달합니다.

## 목표 접수와 역할 배정

PM이 보조 작업을 분리할 필요가 있을 때 새 Orca 워커는 설치 준비에서 생성된 named-worker로 시작합니다. 프로젝트·업무·역할을 문자열 세 개로 주고 -- 뒤에 기존 worker-start 인자를 전달합니다. 새 작업 공간(`new-child`, `new-top-level`)을 요청했을 때 같은 업무의 공간이 있으면 `existing_workspace`, 목록을 확인하지 못하면 `workspace_unverified`, 같은 업무의 시작이 진행 중이면 `workspace_start_in_progress`로 거절합니다. 독립 검수·다른 후보·동시 편집에 별도 공간이 필요하면 worker-start 인자에 `--separate <이유>`를 줍니다. `--workspaces [--repo <selector>]`는 아무것도 바꾸지 않고 작업트리별 정리 후보와 남겨 둘 이유를 보여줍니다.

같은 업무의 수정이나 재확인은 원래 배정 ID를 후속에 연결합니다. 같은 역할과 기존 채팅을 사용할 수 있으면 그곳에서 이어지며 후속 배정에는 별도의 메시지 영수증이 남습니다. 권한이나 작업트리를 분리해야 할 때는 별도 채팅을 지정합니다. 독립 검토는 후보가 바뀌면 새 채팅에서 진행합니다. 새 채팅에는 프로젝트, 업무, 역할이 표시됩니다.

앞선 대화가 닫혔거나 봇의 공급자가 바뀌었으면 후속 배정은 새 채팅을 열고 앞선 배정의 지시, 처리 결과와 인계 카드를 함께 보냅니다. 전달되지 않은 배정과 회신 없이 끝난 배정은 `reassign_role`의 `supersedes`로 교체합니다. 보내는 도중 끊긴 배정은 1분 뒤 같은 배정 ID로 `assign_role`을 다시 부릅니다. Orca 메일과 담당 대화에 전달된 기록이 없을 때만 다시 보냅니다. `goal_status`의 `unfinished`는 남은 배정의 이유와 다음 조치를 보여줍니다. 뒤에 끝난 배정이 앞선 일을 이미 마쳤으면 `link_followup`으로 연결합니다.

비서와 PM의 하위 에이전트 파일은 설치판의 `packages/profile-binding/team-agents.mts`로 만듭니다. 봇마다 작업 폴더의 절대 경로와 역할 ID(`secretary`, `software_pm`, `ui_ux_pm`, `quant_pm`)를 지정합니다. 비서 봇의 등급표를 쓰려면 `--tiers=<guides/providers.json의 절대 경로>`를 앞에 넣습니다. 직접 고친 파일은 유지하고 `preserved`로 표시합니다. macOS에서는 아직 실제로 실행하지 않았습니다.

```sh
node "$INSTALL/releases/$TRUSTED_MANIFEST_SHA256/packages/profile-binding/team-agents.mts" "$SECRETARY_WORKSPACE" secretary
```

개인 config.json의 `roleProfiles`는 소유자가 승인한 native 봇 ID와 역할의 배열이다. 각 항목에 ownerId, roleId, botId, displayName, provider, model, effort, memoryRef, projectRevision, permissionRef와 skills를 둔다. skills는 스킬 이름을 키로 하고 승인된 원전의 로컬 절대 경로 path와 SHA-256 sha256을 값으로 둔다. 모델·effort 필드는 요청 설정이다. 실제 적용값은 native 증거에서 확인한다. 개인 원전과 바인딩은 로컬에 보관한다. 기존 제출·검색만 쓰는 설치는 roleProfiles 없이 동작한다.

사용자 대화를 시작한 비서는 register_chat_goal에 자신의 원래 대화 ID를 전달한다. 정식 업무가 아닌 Item은 `itemNumber`를 함께 넘기면 그 목표를 이 Item에 묶어 PM이 일하는 동안 비서를 다시 깨우지 않는다. 목표의 원래 대화가 이 대화일 때만 묶이고, 등록이 실패하면 묶이지 않는다. 운영 Run 수신함을 쓰는 작업은 register_goal을 사용한다. goal_status에서 기준선, 후보, 배정, 실패 증거, 보고 영수증을 재조회한다. assign_role은 같은 배정 ID로 재시도한다. unknown이면 collect_role로 원래 Task와 대화를 대조한다. 확인할 수 없는 배정은 보류한다. 연구 봇의 요청·결과는 수동으로 전달한다.

인증된 Orca 비서 채팅에서 실행하면 그 채팅의 Run으로 배정합니다. 채팅에서 등록한 목표의 공식 보고는 원래 비서 대화로 연결합니다. `finish`가 `report.chatReply`를 반환하면 비서가 그 문구를 그대로 답합니다. 기존 뷰어가 읽기 전용으로 완전한 비서 응답 한 건을 확인하면 영수증을 기록합니다. 같은 후보로 `finish`를 다시 호출해도 영수증을 확인할 수 있습니다.

Mac의 Codex 실행 승인 요청은 Orca에서 해당 봇의 대화에 표시됩니다. 현재 요청, 권한 모드, 사용자가 응답한 카드는 같은 세션에서 확인합니다. Agent-One의 독립 OT 판정과 목표 수락은 실행 승인과 별도로 원장에 남습니다. [Orca 봇 권한](https://orca.dev/docs/bots/security) · [Orca 채팅](https://orca.dev/docs/agents/native-chat)

FAIL 증거의 ID와 이를 낸 후보, 원래 배정 ID를 assign_rework에 지정한다. 수정 후보를 replace_candidate로 제출하고 원래 시험을 다시 수행한다. 독립 검수는 재시험한 ot: 증거를 인용한다. 권한 철회는 그 목표 판본의 과거 후보 링크까지 차단한다. 운영 전에는 격리 설치에서 첫 접수·반려·재검수·보고를 확인한다. 복귀 시 모든 writer를 정지하고 전환 직전 일관된 DB 백업과 검증된 설치판을 한 쌍으로 복원한다. 이후에 들어온 업무는 별도로 보존해 재조정한다.

### 비서가 막힌 배정을 이어가는 방법

비서는 사용자 대화를 목표에 먼저 연결한다. 터미널 코디네이터의 전용 Run은 기존 뷰어 호스트가 정식 회신을 읽기 전용으로 대조하고 원래 대화에 Orca handoff를 전달한다. 호스트를 다시 시작하면 미결 회신을 재확인한다. 비서가 자기 대화의 Run을 소유한 경우에는 Orca가 원래 회신을 그 대화로 전달한다. 비서는 `goal_status`와 `collect_role`로 원래 배정의 결과를 읽고 다음 조치를 결정한다. 채팅의 마지막 `NO_REPLY`와 수락 전의 작업 접수 알림은 납품 증거로 쓰지 않는다.

대기 전환 검증이 포함된 설치판에서 비서는 원래 Item 대화의 `item_progress`와 `advance_item`을 사용한다. 대기는 동일 Item에 연결되고 해당 비서 대화로 실행되는 Orca 일회성 사건 또는 검증된 보호 요청 회신을 사용한다. 목표·범위 변경, 새 비용, 되돌리기 어려운 일처럼 소유자의 결정이 필요하면 원래 Item에 Needs you 질문을 올리고, 사용자가 답변하면 같은 대화가 재개된다. 현재 실행과 검증된 회신, 열린 질문을 찾지 못해도 막힘으로 판정하지 않는다. Item은 진행 중으로 두고 다시 볼 시각을 원장에 적으며, 그때까지 일하는 담당이나 살아 있는 깨움이 보이지 않으면 뷰어 호스트가 비서 대화를 깨운다. 간격은 30분에서 시작해 깨워도 그대로면 두 배씩 늘고 4시간을 넘지 않는다. "Agent-One 막힘" 메모를 단 대기는 소유자가 확인한 외부 문제와 대화 실행 연속 실패에만 쓰고, 예전 판이 짐작으로 붙인 표시는 비서가 Item을 읽거나 차례를 끝낼 때 지운다. Item 닫기는 지금 일하는 것이 확인된 담당(`active_worker`)과 읽지 않은 회신(`reply_uncollected`)이 있을 때만 막고, 보내지 못했거나 회신 없이 끝난 배정 기록은 닫은 기록에 남긴다. 비서는 진행할지 계속 기다릴지 스스로 정해 Item에 남기고, 로그인·자료 제공·결제처럼 소유자만 할 수 있는 조치가 필요할 때만 묻는다. 예정은 아직 시작하지 않은 일에만 쓴다. 등록 사건이 도착하면 원래 대화에서 `resume_item_wait`를 호출한다. `item_changed`가 반환되면 최신 Item과 회신을 읽고 다시 판정한다.

Orca는 봇 대화 안에서 보낸 Item 변경만 받는다. 그래서 뷰어 호스트의 확인은 Item을 바꾸지 않고 비서 대화를 깨운다. 기다리던 Item이 끝났거나 배포됐거나 소유자의 답만 남았거나 막혔던 담당이 다시 일하면, 비서가 `item_progress`로 Item을 읽거나 차례를 끝낼 때 진행 중으로 바뀐다. 한 대화의 복구 실행이 연속 4번 실패하면 호스트는 원장에만 기록하고, 같은 봇의 다른 비서 대화가 차례를 끝낼 때 Item에 막힘(`chat_turn_failed`)을 남긴다. 그 전에도 `list_stuck_item_chats`에 보이며 `transfer_item_chat`으로 옮길 수 있다. 원래 대화가 다시 차례를 끝내면 그 Item을 읽지 않았어도 기록과 막힘을 지우고, 시작하지 않은 Item은 예정으로 되돌려 비서에게 한 번 더 보여 준다. 자동 복구는 실질 변화 없이 정상 종료한 차례가 3번이거나 실패가 5번 쌓이면 새 요청을 만들지 않고 `recovery_exhausted`로 남기며, 같은 봇의 비서 대화가 차례를 끝낼 때 진행 중 Item에 이유를 한 번 적는다. 소유자에게 묻거나 막힘으로 바꾸지 않는다. 담당 작업·작업 결과·등록 회신·배정 회신이 달라지거나 소유자 행동·예약 깨움 기록이 생기면 다시 세고, 봇의 일반 댓글은 세던 횟수를 지우지 않는다. 횟수는 Item 단위로 세므로 새 요청 ID로 진행을 다시 요청해도 이어지고, 기다리던 Item의 배포처럼 새 사건이 깨운 요청은 처음부터 센다. 오래 조용한 Item을 30분에서 4시간 간격으로 확인하는 것은 실패 상한 전까지 계속한다. 도착한 지 10분이 지난 미수집 회신은 비서에게 한 번 알린다. 배정이 `not_sent`(`orca_timeout`)로 끝나면 아무것도 보내지 않은 것이므로 같은 배정 ID로 다시 보낸다.

비서·검수·위키·조사 봇의 워커 실행 제한을 등록하려면 확인된 설치판의 `packages/runtime/orca-wait-command-hook.mjs`에 `--install`과 각 봇 작업 폴더의 절대 경로를 전달해 Node로 실행한다. 비서의 턴 종료 검사도 등록하려면 비서 작업 폴더 인수 뒤에 검증한 판본 해시, 배포본의 관리 명령, 설치 루트, 개인 설정 파일을 차례로 지정한다. 예를 들어 배포 디렉터리에서 다음 명령을 실행한다.

```sh
node "$INSTALL/releases/$TRUSTED_MANIFEST_SHA256/packages/runtime/orca-wait-command-hook.mjs" --install --provider=all "$SECRETARY_WORKSPACE" "$TRUSTED_MANIFEST_SHA256" "$PWD/platform/macos/manage.mjs" "$INSTALL" "$CONFIG"
```

`--install` 바로 뒤에 `--provider=all`을 넣으면 Codex, Claude, Antigravity용 훅을 함께 등록하므로 나중에 봇의 에이전트를 바꿔도 다시 등록하지 않는다. 한 공급자만 쓰려면 `--provider=claude`처럼 지정하고, 생략하면 Codex용만 등록한다. `roleProfiles`의 `provider`는 요청값이며 배정에는 Orca에서 확인한 실제 에이전트를 따로 기록한다. macOS에서 Claude와 Antigravity 훅은 아직 실제로 실행하지 않았다. 확인 범위는 [공급자 호환표](../compat/providers.md)에 있다.

한 공급자의 기존 설정과 충돌하면 나머지 공급자의 훅은 설치하고 결과의 `state`에 `conflict`, 해당 공급자의 `reason`에 이유를 표시하며 종료 코드 1을 반환한다. 손으로 등록한 Agent-One 훅이 있으면 그 항목을 제거한 뒤 다시 실행한다.

처음 설치와 업그레이드 모두 같은 준비 단계가 역할의 고정 스킬을 받아 봇의 `skills/`와 `.agents/skills`·`.claude/skills` 연결에 넣고, 개인 설정의 그 봇 역할 항목을 맞춘다([`skill-sync.mts`](../../packages/profile-binding/skill-sync.mts)). 앞선 판이 넣은 파일은 새 고정 판본으로 바꾼다. `SKILL.md`뿐 아니라 `references/` 같은 받은 모든 파일의 해시를 파일마다 비교하므로, 소유자가 한 파일이라도 고친 스킬과 Agent-One이 넣지 않은 스킬 폴더는 그대로 두고 `kept_owner_edit`·`kept_unrecorded`로 알린다. 소유자가 추가한 파일은 지우지 않는다. 어떤 판본과 파일 해시를 넣었는지는 개인 설정 폴더의 `skill-sync.json`에 적는다. 이 기록이 없는 앞선 판의 설치는 `SKILL.md`만 넣은 것으로 보고, 같은 이름의 다른 지원 파일은 소유자의 것으로 남긴다. 같은 단계가 비서·검수·위키·조사 봇에 아래 대기·명령 검사 훅과 비서의 차례 종료 검사를 등록하고 결과를 `hooks`에 남긴다. 아래 명령은 손으로 다시 등록할 때 쓴다. Codex 봇의 `.agents/skills`에 이미 배치한 스킬을 Claude에서도 쓰려면 각 봇 작업 폴더에 같은 이름의 링크를 만든다. 이미 있는 항목은 그대로 둔다.

```sh
cd "$BOT_WORKSPACE" && mkdir -p .claude/skills
for skill in .agents/skills/*/; do
  [ -d "$skill" ] || continue
  name=$(basename "$skill")
  [ -e ".claude/skills/$name" ] || [ -L ".claude/skills/$name" ] || ln -s "../../.agents/skills/$name" ".claude/skills/$name"
done
```

Claude 봇의 기본 모델과 추론 강도를 고정하려면 봇 작업 폴더의 `.claude/settings.json`에 `"model": "sonnet"`과 `"effortLevel": "medium"`을 추가한다. 이미 있는 훅과 다른 설정은 유지한다. 응답 언어 `"language": "korean"`은 설치와 업데이트 때 Agent-One이 모든 역할 봇에 넣는다. 소유자가 다른 언어를 적어 두었으면 그대로 둔다.

한 턴에 최대 8개를 확인하고 다음 턴에는 이전 페이지에 이어서 처리한다. 판본 전환 시 비서 훅을 새 해시로 다시 등록한다. Codex에서 해당 훅의 신뢰 상태를 확인하고 비서 대화에서 직접 대기 명령이 거부되는지 확인한다. GitHub 검토 댓글이 macOS 비서가 소유한 Item을 깨우는 구성에서는 [검토 수신 도구와 등록 절차](github-review-receipt.md)를 사용하고, 원래 대화가 있는 호스트의 영수증을 확인한다.

등록된 외부 회신과 Item에 결속된 해결 배정 결과는 실행 중인 뷰어를 통해 기존 대화로 돌아옵니다. [등록 회신과 해결 배정](registered-item-replies.md)을 참고합니다.

Item 도구가 `recovery_queued`를 반환하면 운영 뷰어가 기존 대화에 복구 작업을 전달합니다. 비서는 문제의 원인을 확인하고 승인 범위에서 가능한 해결을 실행합니다. 뷰어를 다시 시작해도 실행 기록을 이어서 확인합니다. 같은 Item의 새 전문 작업 결과도 확인하여 차단된 기존 대화를 다시 시작합니다.

Orca CLI가 `--wake-id`를 지원하면 Agent-One이 검증한 사건 ID를 함께 보낸다. 직접 명령의 차단 수용은 설치한 Orca 호스트에서 사건 없는 전환 거부와 동일 Item의 등록 사건 수락으로 확인한다.

- PM은 작은 파일을 자기 임시 작업공간에서 작성·시험하고, 회신의 `files`에 파일명과 실제 Base64 바이트를 전달할 수 있다. 실제 프로젝트에 써야 하면 허가된 작업 경로가 필요하다.
- 차단 사유를 해소할 수 있으면 비서는 `reassign_role`에 이전 배정, 새 배정 ID, 담당과 보완한 지시를 전달한다. 현재 후보에서 확인된 시험 실패는 실패 증거를 참조하는 `assign_rework`로 처리한다. 승인·권한·목표 변경이 필요하면 비서는 원래 대화에 필요한 결정과 영향을 보고하고 목표를 열어 둔다.
- 비서는 PM 회신에서 확인한 바이트를 제출한다. 도서관봇에는 배정 시점의 목표·작업 기록을 함께 전달하며, 원본 보관 후 해당 후보에서 출처를 재조회시킨다. 사전 조회에서 결과가 없으면 이후 보관 성공으로 간주할 수 없다.
- 독립 OT는 후보 원본을 검사한다. 비서는 근거가 충족된 후보에서만 공식 완료를 보고한다. 이전 판본의 지연 회신은 현재 후보에 승계하지 않는다.

공동 정식판 후보 접수는 [Agent-One 후보 접수](publication-intake.md)를 참고합니다.

## 선택 설치 · 웹 대시보드

브라우저에서 Orca 대화와 Agent-One 업무를 함께 열려면 별도 대시보드 패키지를 설치합니다. [대시보드 설치 안내](../optional/dashboard.md)

### 프로젝트 인수인계

비서는 목표 등록 후 `record_project_progress`로 마지막 결정, 다음 행동과 근거를 남깁니다. 새 PM 배정은 이 기록을 작업 지시보다 먼저 전달받습니다. 개인 설정 폴더의 브리프를 다른 프로젝트와 공유하지 마세요. [파일 위치와 대시보드에서 찾는 방법](../optional/dashboard.md#프로젝트-진행현황과-pm-세션)

여러 프로젝트를 한 답변으로 보고하려면 각 `finish`가 돌려준 `report.chatReplyBlock`을 같은 원래 대화에 한 번씩 그대로 싣는다. 프로젝트별 PM 회신과 필요한 독립 판정, 공식 보고 도착이 모두 확인되어야 전체 Item을 완료할 수 있다. 원래 비서 대화를 자동으로 다시 깨우려면 본체 뷰어 서비스가 실행 중이어야 한다. 선택 설치 대시보드만 실행하면 공식 회신의 자동 확인과 후속 호출이 진행되지 않는다.

프로젝트 NAS 직접 배포의 연결 확인과 원래 요청 조회는 [등록 배포 경로](registered-item-replies.md#프로젝트의-nas-직접-배포-등록)를 따릅니다.
