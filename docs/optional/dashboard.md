# Agent-One 대시보드 · macOS 선택 설치

**서버 설치와 운영은 Mac에서만 검증했습니다.** 검증 환경은 Apple Silicon, Node.js 26, Orca 1.4.287입니다. Windows 서버 설치와 Windows Orca 연동은 미검증입니다. 웹 접속 기기는 서버 설치 OS와 별개이며, 스마트폰과 DeX 화면은 브라우저의 화면 폭으로 시험했습니다.

대시보드는 Agent-One 운영 원장과 Orca 대화에 연결합니다. 대시보드 패키지는 본체 설치 파일과 별개로 내려받습니다. 웹 대화와 전송 기록, 업무 상태, 공식 보고, NAS 원본, 모델·Effort와 Codex의 마지막 잔여량 기록을 표시합니다. 모델·시간·잔여량은 Orca 로컬 기록 형식에 의존하며 확인 가능한 기록이 없으면 비워 둡니다. 승인 카드는 Orca에서 처리합니다.

## 화면 크기와 첨부

오른쪽 위 `Aa`에서 화면 전체 글자 크기를 약 88%, 기본 100%, 125%, 약 156%, 200% 중에서 고릅니다. 넓은 화면에서는 양쪽 패널 경계를 끌거나, 경계에 포커스를 두고 방향 키로 너비를 조절합니다. 글자 크기와 패널 너비는 브라우저에 저장합니다. 상단에는 현재 Orca 버전, 선택된 Agent-One 설치판의 빌드, 대시보드 버전과 패키지 빌드를 표시합니다.

화면 설정의 레이아웃에서 기존 화면 · DeX, 휴대폰, 자동 전환 중에서 선택합니다. 기존 화면이 기본이며 DeX에서 패널을 나란히 놓고 사용할 수 있습니다. 휴대폰 레이아웃은 한 번에 한 화면을 표시합니다. 하단 탐색으로 봇·대화 목록, 대화, 업무를 전환합니다. 자동 전환은 화면 폭에 맞춰 레이아웃과 해당 레이아웃의 저장된 설정을 적용합니다. 글자 크기, 색상, 테마와 메시지 간격은 기존 화면 · DeX와 휴대폰에 따로 저장합니다. 기본값 복원은 현재 레이아웃의 설정에 적용됩니다. 대화의 모델, Effort와 마지막 Codex 잔여량은 휴대폰 입력창에서도 확인할 수 있습니다.

입력창의 `＋`에서 이미지나 파일을 고릅니다. 한 번에 최대 4개, 합계 8MB를 보낼 수 있습니다. 파일은 대시보드 개인 설정 폴더 아래 `web-attachments`에 저장되며, 보낸 메시지는 같은 Orca 대화에 Mac 파일 경로를 전달합니다. Orca의 네이티브 첨부 카드 대신 파일을 여는 경로가 표시됩니다. 이전 대화에서도 파일을 읽을 수 있도록 보관 폴더를 유지합니다.

## 다운로드와 준비

1. 비공개 GitHub 저장소에 로그인하고 [대시보드 릴리스](https://github.com/YoonWoo87/Agent-One/releases/tag/dashboard-v0.1.4)에서 macOS `tar.gz`와 `SHA256SUMS`를 받습니다. 같은 폴더에서 아래 명령으로 대조한 뒤 압축을 풉니다.
   ```sh
   shasum -a 256 -c SHA256SUMS
   tar -xzf agent-one-dashboard-v0.1.4-macos-arm64.tar.gz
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

이 저장소의 검증한 커밋에서 `node release/bundle-dashboard-macos.mjs <commit SHA> <새 tar.gz 경로>`를 실행합니다. 커밋에 있는 명시적 파일 목록만 묶으며, 명령이 출력한 SHA-256을 다운로드 파일과 대조할 수 있습니다.
