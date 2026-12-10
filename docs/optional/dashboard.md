# Agent-One 대시보드 · 선택 설치

v0.1.8은 macOS arm64와 Windows x64용 패키지를 제공합니다. Mac은 Node.js 26과 Orca를 사용합니다. Windows는 [대시보드 운영서](../operations/windows.md#선택-설치-대시보드)를 따릅니다. 스마트폰과 DeX 화면은 브라우저의 화면 폭으로 시험했습니다.

대시보드는 Agent-One 운영 원장과 Orca 대화에 연결합니다. 대시보드 패키지는 본체 설치 파일과 별개로 내려받습니다. 웹 대화와 전송 기록, 업무 상태, 공식 보고, NAS 원본, 대화의 모델·Effort와 Codex 계정의 잔여량을 표시합니다. 입력창의 퍼센트는 해당 기간에 남은 비율입니다. 대시보드는 선택한 대화의 계정으로 Codex에 조회하며, 같은 계정의 응답을 최대 30초간 재사용합니다. 계정이나 한도를 확인할 수 없으면 ‘잔여량 확인 불가’를 표시합니다. 승인 카드는 Orca에서 처리합니다.

## 화면 크기와 첨부

오른쪽 위 `글자 크기`에서 화면 전체 글자 크기를 약 88%, 기본 100%, 125%, 약 156%, 200% 중에서 고릅니다. 넓은 화면에서는 양쪽 패널 경계를 끌거나, 경계에 포커스를 두고 방향 키로 너비를 조절합니다. 글자 크기와 패널 너비는 브라우저에 저장합니다.

대시보드 상단에는 확인된 Orca·Agent-One·대시보드 버전을 표시합니다. v0.1.11 후보는 Agent-One v1.1.11의 Mac·Windows 공식 본체를 인식합니다. 확인할 수 없는 정식 버전은 ‘미확인’으로 표시합니다. 본체의 판본만 확인한 경우에는 ‘버전 미확인 (판본 확인)’으로 표시합니다. 실행판과 설치판 또는 선택 기록의 빌드가 다르면 차이를 안내합니다. **버전 확인**을 누르면 열린 대화와 초안을 유지하면서 정보를 다시 읽습니다. ‘최신 여부 미확인’은 이 화면에서 최신 정식판을 조회할 근거가 없다는 뜻입니다.

화면 설정의 레이아웃에서 기존 화면 · DeX, 휴대폰, 자동 전환 중에서 선택합니다. 기존 화면이 기본이며 DeX에서 패널을 나란히 놓고 사용할 수 있습니다. 휴대폰 레이아웃은 한 번에 한 화면을 표시합니다. 하단 탐색으로 봇·대화 목록, 대화, 업무를 전환합니다. 자동 전환은 화면 폭에 맞춰 레이아웃과 해당 레이아웃의 저장된 설정을 적용합니다. 글자 크기, 색상, 테마와 메시지 간격은 기존 화면 · DeX와 휴대폰에 따로 저장합니다. 기본값 복원은 현재 레이아웃의 설정에 적용됩니다. 대화의 모델, Effort와 Codex 계정 잔여량은 휴대폰 입력창에서도 확인할 수 있습니다.

입력창의 `＋`에서 이미지나 파일을 고릅니다. 한 번에 최대 4개, 합계 8MB를 보낼 수 있습니다. 파일은 대시보드 개인 설정 폴더 아래 `web-attachments`에 저장되며, 보낸 메시지는 같은 Orca 대화에 서버 파일 경로를 전달합니다. Orca의 네이티브 첨부 카드 대신 파일을 여는 경로가 표시됩니다. 이전 대화에서도 파일을 읽을 수 있도록 보관 폴더를 유지합니다.

## Mac 다운로드와 준비

1. 비공개 GitHub 저장소에 로그인하고 [대시보드 릴리스](https://github.com/YoonWoo87/Agent-One/releases/tag/dashboard-v0.1.8)에서 macOS `tar.gz`, `SHA256SUMS`, `SHA256SUMS.sig`를 받습니다. 기존에 신뢰한 Agent-One 공개키로 체크섬 서명을 검증한 뒤 macOS 파일을 대조하고 압축을 풉니다.
   ```sh
   grep '  agent-one-dashboard-v0.1.8-macos-arm64.tar.gz$' SHA256SUMS | shasum -a 256 -c -
   tar -xzf agent-one-dashboard-v0.1.8-macos-arm64.tar.gz
   ```
2. 같은 Mac에 Agent-One 운영 원장, Orca, 승인된 SMB 마운트, Tailscale을 준비합니다. 원장과 설정의 절대 경로는 심볼릭 링크를 제거한 경로를 사용합니다.
3. 접근 권한이 0700인 별도 개인 폴더에 대시보드 설정 파일을 0600으로 만듭니다. 기존 Agent-One 설정의 `ownerId`, `projectId`, `libraryId`, `producerId`, `nas`를 그대로 사용합니다. 아래 필드는 대시보드 전용 값으로 입력합니다. 예시의 주소 및 ID는 합성 자료입니다.

   ```json
   {
     "origin": "https://mac.example.ts.net:10444",
     "viewer": {"port": 18444, "login": "owner@example.invalid"},
     "orcaIntake": {
       "orcaExecutable": "/absolute/path/to/orca",
       "secretaryBot": "11111111-1111-4111-8111-111111111111",
       "runId": "run_example",
       "senderHandle": "term_example"
     }
   }
   ```

   `origin`은 대시보드에 전용으로 배정한 Tailscale HTTPS 주소입니다. `viewer.port`는 별도의 빈 루프백 포트입니다. `orcaIntake`의 Run과 발신 핸들은 해당 Mac의 승인된 보고 경로에서 가져옵니다. 운영비서 외의 봇을 허용하려면 같은 프로젝트에 이미 등록된 봇 ID만 `workspaceBots` 배열에 추가합니다. `orcaIntake`를 생략하면 업무와 원본을 읽는 화면을 실행합니다.

## 실행하기

압축을 푼 폴더에서 실행합니다. 프로세스를 시작하면 대시보드 설정 폴더에 별도 접수 기록 DB가 생성되고, Agent-One 운영 DB는 읽기 전용으로 열립니다.

본체 설치 루트가 원장 폴더 옆의 `install`이 아니면 대시보드 설정의 `coreInstall`에 사용자 전용 설치 루트의 절대 경로를 넣습니다. 본체 설정 파일 이름이 `config.json`과 다르면 `coreConfig`에 원장과 같은 폴더에 있는 본체 설정 파일의 절대 경로를 넣습니다. 이 경로로 실행판을 확인하려면 원장의 소유자·프로젝트에 해당하는 본체 설정을 사용합니다.

```sh
node platform/macos/work-viewer.mjs "/absolute/path/to/dashboard-config.json" "/absolute/path/to/runtime.sqlite"
```

Tailscale Serve 설정에서 별도 HTTPS 포트를 위 루프백으로 연결합니다. 현재 설정과 포트가 충돌하지 않는지 먼저 `tailscale serve status`로 확인합니다. 아래 예시는 터미널에서 별도로 실행하고, 명령이 출력한 HTTPS 주소와 설정의 `origin`이 같은지 확인합니다.

```sh
tailscale serve --https=10444 http://127.0.0.1:18444
```

Serve가 전달하는 소유자 로그인으로 인증합니다. 대시보드의 루프백 포트는 같은 Mac의 신뢰된 사용자·프로세스와 Tailscale Serve가 사용하는 포트입니다. 스마트폰 또는 DeX에서 Tailscale을 켠 뒤 HTTPS 주소를 열고, 브라우저 메뉴에서 앱 설치 또는 홈 화면에 추가를 선택합니다.

중지하려면 두 터미널의 대시보드와 전용 Serve 명령을 종료합니다. 새 버전 시험 후 복귀하려면 같은 설정과 접수 기록 폴더를 사용해 이전 버전의 대시보드를 시작합니다.

## 소스에서 패키지 만들기

Mac 대시보드 변경이 `main`에 병합되면 Windows 담당자가 같은 커밋의 Windows ZIP을 준비하고, Mac 담당자가 macOS arm64 압축 파일을 준비합니다. 공유 릴리스 검증에서 해당 커밋의 두 패키지를 이미 만들고 검증했다면 그 산출물과 해시를 확인해 사용합니다.

- macOS에서는 `node release/bundle-dashboard-macos.mjs <commit SHA> <새 tar.gz 경로>`를 실행합니다.
- Windows에서는 저장소 루트의 PowerShell에서 `./release/bundle-dashboard-windows.ps1 -Commit <commit SHA> -Output <새 ZIP의 절대 경로>`를 실행합니다.
- 양쪽에서 압축을 푼 뒤 `node release/verify-dashboard-bundle.mjs <경로> <commit SHA> <버전>`으로 버전과 빌드를 확인합니다.

새 Agent-One 본체 버전을 대시보드에서 표시하려면 공식 릴리스에 게시된 태그의 전체 커밋을 `platform/macos/work-core-version.mjs`의 목록에 추가한 뒤 대시보드를 다시 패키징합니다.

두 설치 파일은 하나의 `dashboard-vX.Y.Z` 정식 릴리스로 게시합니다. 태그는 두 파일을 만든 동일한 `main` 커밋을 가리킵니다. 자산은 `agent-one-dashboard-vX.Y.Z-macos-arm64.tar.gz`, `agent-one-dashboard-vX.Y.Z-windows-x64.zip`, 두 파일의 해시가 담긴 `SHA256SUMS`, 기존 Agent-One 릴리스 키로 서명한 `SHA256SUMS.sig`입니다. SSH 서명 영역은 `agent-one-release`입니다. Windows 담당자의 게시 위임과 기존 서명 담당자의 초안 전달은 [Dashboard 서명 요청과 게시 절차](../operations/publication-intake.md#dashboard-서명-요청과-게시)를 따릅니다. 게시 후 각 담당자는 해당 OS에서 빌드와 인증된 데이터 조회를 확인합니다. Windows에서 자동 업데이트를 켠 사용자는 다음 검사 때 호환되는 새 정식판을 받습니다.

## 프로젝트 진행현황과 PM 세션

운영비서가 확정한 목표를 등록하면 해당 소유자·프로젝트의 진행현황에 목표가 기록됩니다. 비서는 결정이나 인수인계 시 `record_project_progress`를 호출해 현재 목표의 판본, 진행 요약, 다음 행동과 근거 위치를 저장합니다. 비서와 독립 검수는 `read_project_progress`로 다시 읽을 수 있습니다. 프로젝트의 새 웹 대화, 소속이 확인된 대화에 보낸 후속 질문, 새 역할 배정에는 호스트가 파일을 읽어 실제 입력에 포함합니다. 같은 방문에서 이미 전달한 현황은 내용이 바뀔 때 다시 넣습니다. 대화 목록을 여는 것만으로 메시지를 보내지는 않습니다.

파일은 기본적으로 운영 DB 폴더의 `project-briefs/<소유자와 프로젝트의 해시>/PROJECT_STATUS.md`입니다. 첫 생성 시 같은 원장에서 기존 목표를 최대 8개 가져옵니다. 이는 목표 등록 기록이므로 완료 증거는 업무 원장에서 확인합니다. 갱신된 최근 목표를 최대 12개 유지하며, 인수인계 부분과 수동으로 기록한 다음 행동을 보존합니다. 현황은 짧게 유지하고 산출물은 원본 위치로 참조하세요. 별도 저장 경로를 쓸 때에는 런타임과 대시보드의 `projectBriefDirectory`를 동일한 사용자 전용 디렉터리로 설정합니다. 한 번 생성한 파일을 실수로 지우면 해당 프로젝트의 새 요청 전에 파일을 복원해야 합니다.

웹 설정의 역할 정보가 없으면 같은 소유자·프로젝트·도서관에 속한 운영 DB 옆의 사용자 전용 `config.json`에서 허용된 봇의 역할을 확인합니다. 미등록 역할에는 `[상담]`을 사용합니다. 대시보드에서 담당 PM을 선택하면 해당 봇의 채팅이 프로젝트별로 접힙니다. 소속이 입증되지 않은 기존 채팅은 ‘프로젝트 미분류’로 표시됩니다. 새 프로젝트 대화의 제목에는 역할·프로젝트·주제·짧은 ID가 들어갑니다. 복구와 회신은 Orca 대화 ID로 연결합니다. Orca가 생성 중 표시하는 임시 발신자 제목과 최종 이름 사이에 짧은 시간차가 있을 수 있습니다. 기존 대화를 일괄 개명하거나 이동하지 않습니다.

세션 분류를 위해 실제 Git 작업 복사본을 만들 필요는 없습니다. 같은 저장소의 코드를 동시에 수정해야 하는 배정에만 별도 worktree를 사용하고, 경로와 커밋을 해당 업무의 근거에 기록하면 됩니다. Orca 자체 화면에서 사용자가 직접 연 개인 대화는 Agent-One의 전송 경로 밖에 있습니다.

정식 업무에 프로젝트를 등록하면 새 대화 입력창에서 해당 프로젝트를 선택할 수 있습니다. 선택한 프로젝트의 현황 파일을 첫 메시지에 포함하고, 이후 같은 대화를 해당 프로젝트 아래에 표시합니다.
