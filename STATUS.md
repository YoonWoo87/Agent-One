# Agent-One 프로젝트 상태

2026년 12월 14일 확인. 본체 최신 정식판은 **v1.1.34**(소스 `945d2b0`)다. Windows x64판(`agent-one-windows-x64-v1.1.34`)과 macOS arm64판(`agent-one-macos-arm64-v1.1.34`)이 같은 커밋에서 각자의 키로 서명돼 따로 게시됐다. 두 판 모두 체크섬 서명이 `release/allowed_signers`의 해당 키로 검증되고, 패키지에 든 소스 파일이 그 커밋과 같으며, 그 커밋의 양 OS CI가 통과했다. 출시는 [GitHub 자동 처리](docs/operations/github-autopilot.md)가 하루 한 번 또는 `release:now` 라벨로 낸다. v1.1.34 뒤 main에는 한국어 Windows의 업데이트 뒤 설치 맞춤 실패 수정(#179)이 병합돼 다음 버전을 기다린다. 대시보드 최신 게시판은 v0.1.9다.

계획 대비 실제 구현의 차이와 남은 확인 조건은 [구현 계획과 작업 목록](docs/plan/TASKS.md)에 있다. 공급자별 실제 CLI 검증 범위와 미검증 항목은 [공급자 호환표](docs/compat/providers.md)에 있다. 열린 문제: [#98](https://github.com/YoonWoo87/Agent-One/issues/98) Orca 일반 MCP 연결에서 원래 대화 인증 정보 누락, [#136](https://github.com/YoonWoo87/Agent-One/issues/136) 저장소 소유자 승인 기반 GitHub 커밋·병합 권한 요청.

## 이전 확인 기록

2026년 12월 12일 확인. 공동 정식판(macOS arm64·Windows x64)의 최신 본체는 **v1.1.16**(소스 `4a339a7`)이며, Mac 서명·업데이트는 [#109](https://github.com/YoonWoo87/Agent-One/issues/109)에서 기다렸다(이후 닫힘). Windows 전용 키로 게시한 Windows x64 본체는 **v1.1.22**가 최신이며, v1.1.21(소스 `c6eab61`) 이후 병합분(#124 Mac 자동 업데이트, #126 GitHub 자동 처리)을 묶었다. 소스는 이 출시 기록을 병합한 main 커밋이다. 다음 Windows 출시부터는 [GitHub 자동 처리](docs/operations/github-autopilot.md)가 하루 한 번 또는 `release:now` 라벨로 낸다. 대시보드 최신 게시판은 v0.1.9다.

2026년 12월 5일 확인. 공동 정식 설치판은 **v1.1.3**이며, 릴리스 소스와 확인 당시 GitHub main은 `9fb0aef`다. macOS arm64와 Windows x64 설치물이 제공된다. PR #44의 두 운영체제 합성 검사가 통과했고, 릴리스에는 비서의 진행·차단 보고 지침과 Windows 운영서 변경이 들어갔다. 각 사용자의 활성 설치와 운영 확인은 해당 PC의 설치 매니페스트와 진단으로 판단한다. [v1.1.3 릴리스](https://github.com/YoonWoo87/Agent-One/releases/tag/agent-one-v1.1.3) · [PR #44](https://github.com/YoonWoo87/Agent-One/pull/44)

| 확인 수준 | 결과 |
| --- | --- |
| 양 OS 공통 기능과 합성 수용 | Orca 보고, NAS 보관, 독립 OT, 원문 열람, 복귀의 시험 범위와 환경을 기록했다. Mac 재부팅 시험은 당시 미실행이었다. [I02 인계](docs/handoff/I02.md) |
| 운영 업무와 보고 복구 | Mac 운영 E2E에서 차단 회신, 재배정, NAS 원본, 독립 OT와 원 대화 보고를 확인했다. Windows에서는 수정 후보 `b4fba30`과 실제 Orca로 여행 원장의 격리 복사본을 시험했다. 원래 대화에 이미 도착한 공식 응답의 해시를 대조해 영수증을 재발송 없이 `unknown`에서 `verified`로 복구했다. 실제 운영 원장은 변경하지 않았다. [Mac E2E 인계](docs/handoff/goal-flow.md) · [Windows 격리 파일럿 기록](https://github.com/YoonWoo87/Agent-One/pull/39#issuecomment-7371869569) |
| 후속 변경과 선택 설치 | 공유 main 반영을 기다리는 항목과 별도 대시보드 프리릴리스의 상태를 작업 계획에서 추적한다. [구현 계획과 작업 목록](docs/plan/TASKS.md) |
