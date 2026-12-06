# Agent-One

Agent-One은 **Orca에서 AI에게 일을 맡기고, 결과가 맞는지 확인하고, 나중에 다시 찾도록 도와주는 도구**입니다. Orca가 채팅과 작업을 담당하고, Agent-One이 일의 진행 상황, 검사 결과, 보관된 파일을 연결합니다.

## 일 하나가 끝나는 과정

1. **부탁해요.** Orca에서 비서 봇인 BISEO에게 말을 걸어요. “여행 준비물 목록을 만들어 줘. 여권과 충전기가 들어 있는지 확인하고, 끝나면 파일 링크를 보내 줘.”
2. **만들어요.** 비서가 무엇을 만들고 무엇을 검사할지 적어요. 필요하면 등록된 전문 봇에게 일을 맡기고 답을 받아요.
3. **따로 검사해요.** 비서가 파일을 개인 NAS에 보관하면, 다른 봇이 그 파일을 직접 열어 약속한 조건을 확인해요. 이 검사를 **독립 운영시험(OT)**이라고 불러요. 빠진 항목이 있으면 비서가 수정을 맡기고 고친 파일을 다시 검사해요.
4. **처음 채팅으로 알려 줘요.** 검사와 파일 보관이 확인되면 비서가 처음 부탁받은 채팅에 결과를 남겨요. 사용자 승인이나 자료가 필요해 멈추면, 같은 채팅에서 어디가 막혔고 무엇이 필요한지 알려 줘요.
5. **다시 찾아요.** 나중에 “여행 준비물 목록을 찾아 줘”라고 프로젝트 이름과 함께 말해요. 결과의 링크를 열면 당시 저장한 파일을 볼 수 있어요.

NAS는 네트워크로 연결하는 개인 파일 보관함입니다. Agent-One은 개인 NAS에 파일을, 실행 컴퓨터의 로컬 기록장(SQLite)에 진행 상태와 검색 정보를 저장합니다. 공동 정식판 v1.1.3에서 휴대폰으로 원문을 보려면 Tailscale에 로그인한 뒤 비서가 준 사설 링크를 열고 뷰어 비밀번호를 입력합니다. 링크를 보려면 뷰어가 실행 중이어야 합니다.

전문 봇은 같은 업무의 후속 배정을 기존 대화에서 이어갑니다. Orca 관리 워커 대화 제목에는 프로젝트, 업무, 역할이 표시됩니다.

Windows 뷰어 인증 변경 후보는 사설 원문 인증을 Tailscale Serve의 소유자 확인 한 단계로 줄입니다. 설정에는 소유자의 Tailscale 로그인을 지정합니다. [PR #46](https://github.com/YoonWoo87/Agent-One/pull/46) · [Windows 뷰어 설정](docs/operations/windows.md#개인-설정과-실행)

## 처음 설치하는 순서

1. **준비합니다.** Orca와 사용할 AI 에이전트(예: Codex), 본인의 NAS 공유 폴더와 Tailscale 연결을 준비합니다. 지원되는 도구 버전은 운영서와 함께 확인합니다. [호환 기록](release/compatibility.json)
2. **운영체제에 맞는 파일을 받습니다.** 현재 공동 정식판은 **v1.1.3**입니다. Windows x64는 ZIP, Apple Silicon Mac(arm64)은 `.tar.gz`를 받습니다. 같은 페이지의 안내에 따라 서명과 파일 해시를 확인한 뒤 압축을 풉니다. [v1.1.3 정식판](https://github.com/YoonWoo87/Agent-One/releases/tag/agent-one-v1.1.3)
3. **내 PC에 연결합니다.** Windows는 압축 안의 `platform/windows/setup.ps1` 절차를 따라 봇, 보고 수신함, NAS, 뷰어를 설정합니다. Orca에 새 봇 생성 카드가 뜨면 내용을 보고 승인합니다. Mac은 동봉된 운영서의 준비 명령과 `doctor`로 연결을 확인한 뒤, 비서와 검사 봇에 각자의 도구를 등록합니다. [Windows v1.1.3 운영서](https://github.com/YoonWoo87/Agent-One/blob/agent-one-v1.1.3/docs/operations/windows.md) · [macOS v1.1.3 운영서](https://github.com/YoonWoo87/Agent-One/blob/agent-one-v1.1.3/docs/operations/macos.md)
4. **작은 일부터 맡겨 봅니다.** 위의 준비물 목록처럼 확인할 조건이 분명한 요청을 비서에게 보냅니다. Orca 채팅에 결과가 돌아오는지 보고, 파일 링크까지 직접 열어 봅니다.

## 봇이 하는 일

| 봇 | 역할 |
| --- | --- |
| 비서(BISEO) · `agent-one` | 부탁을 받고 필요한 봇에 일을 맡깁니다. 파일을 보관하고 검사·보고 상태를 확인합니다. 간단한 파일 검색도 할 수 있습니다. |
| 전문 봇 | 개발, 화면 설계, 감수, 모델 분석 등 각자 맡은 분야의 일을 합니다. 비서는 소유자가 연결한 역할을 사용합니다. 기술조사 봇에는 정해진 절차에 따라 수동으로 요청합니다. |
| 독립 OT · `agent-one-ot` | 보관한 파일을 직접 열어 조건에 맞는지 따로 검사하고 결과를 남깁니다. |
| 도서관 · `agent-one-library` | 설정이 켜져 있으면 승인된 프로젝트에서 파일을 찾고 판본을 비교합니다. 읽기 전용 도구를 사용합니다. |

봇의 연결은 Orca의 **봇 설정 → 도구**에서 확인합니다. MCP는 AI 봇이 이런 도구를 사용하게 해 주는 연결 방식입니다. Codex 등 봇에 연결된 에이전트가 권한을 요청하면 Orca에서 해당 봇의 채팅을 확인합니다.

## Item 진행과 대기

대기 전환 검증을 포함한 설치판에서 비서는 실행 가능한 작업을 먼저 진행합니다. 기다려야 할 때는 원래 Orca Item에 연결된 활성 사건을 확인합니다. 재개 경로가 없으면 Item 활동에 시도한 일, 부족한 근거, 필요한 조건을 남깁니다. 등록된 NAS 응답은 [원래 Item 대화](docs/operations/registered-item-replies.md)로 전달할 수 있습니다.

Codex 비서를 쓰는 Agent-One은 비서 작업 폴더의 명령 검사로 직접 대기 설정을 차단할 수 있습니다. 정식 검토와 연결된 GitHub 댓글은 등록한 검토 수신 도구에서 원래 Item 대화로 전달할 수 있습니다. 연결과 검증 방법은 [Windows 운영 가이드](docs/operations/windows.md)와 [macOS 운영 가이드](docs/operations/macos.md)에 있습니다.

## 보관과 찾기

- **파일 검색.** 비서에게 프로젝트와 파일 이름 또는 검색어를 알려 주세요. 보관이 확인된 파일의 이름과 원본 ID를 찾을 수 있고, 색인이 준비된 작은 텍스트 파일은 본문도 검색합니다. 도서관 역할을 설정했다면 여러 판본이나 근거의 비교를 맡길 수 있습니다.
- **중간 보관.** 프로젝트에서 켜면 비서가 승인된 결정이나 중간 파일을 보관할 수 있고, Agent-One에 기록한 관리 시험의 통과·실패 요약도 남습니다. Windows 설정에는 `-EnableLibraryCheckpoints`, macOS 개인 설정에는 `checkpointCapture`를 사용합니다. [Windows 운영서](docs/operations/windows.md) · [macOS 운영서](docs/operations/macos.md)
- **파일 위치.** 사용자가 설정한 NAS 폴더 아래의 `.agent-one-archive-v1`에 원본·첨부·보관 기록이 저장됩니다. Windows 파일 탐색기에서는 개인 설정의 `nas.uncRoot`를 열고, Mac에서는 연결해 둔 SMB 공유 폴더를 엽니다.

## 버전과 문서

v1.1.1에서는 목표 접수부터 전문 역할의 수정 작업, 재검사, 처음 채팅으로 돌아오는 보고 흐름을 연결했습니다. v1.1.2에서는 이미 도착한 보고를 다시 보내지 않고 도착 확인을 복구할 수 있게 했습니다. v1.1.3에서는 비서가 담당·회신·막힌 이유와 다시 시작할 조건을 알리는 지침과 Windows 운영서를 보강했습니다. [정식판 변경 내역](https://github.com/YoonWoo87/Agent-One/releases)

Agent-One Dashboard는 별도 선택 설치입니다. Mac 프리릴리스와 Windows의 소스 설치 방법을 제공합니다. Windows에서 자동 업데이트를 켜면 main에서 게시된 서명 정식 Windows 패키지를 적용합니다. [대시보드 v0.1.4](https://github.com/YoonWoo87/Agent-One/releases/tag/dashboard-v0.1.4) · [설치 안내](docs/optional/dashboard.md)

개발 및 운영 담당자는 [현재 상태](STATUS.md), [구현 계획과 작업 목록](docs/plan/TASKS.md), [업데이트마다 문서를 확인하는 절차](AGENTS.md)를 참고하세요.
