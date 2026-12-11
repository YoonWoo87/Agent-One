# Agent-One 프로젝트 상태

2026년 12월 11일 확인. 게시된 최신 본체는 **v1.1.14**(소스 `5229751`)다. main은 [PR #104](https://github.com/YoonWoo87/Agent-One/pull/104)(역할 봇을 Codex·Claude·Gemini 중 선택)까지 병합된 `3e74ccb`이며, 이를 담은 v1.1.15는 서명 대기 중이다([#105](https://github.com/YoonWoo87/Agent-One/issues/105)). 공급자별 실제 CLI 검증 범위와 미검증 항목은 [공급자 호환표](docs/compat/providers.md)에 있다. 열린 문제: [#98](https://github.com/YoonWoo87/Agent-One/issues/98) Orca 일반 MCP 연결에서 원래 대화 인증 정보 누락. 대시보드 최신 게시판은 v0.1.9다.

항목 70의 대시보드 v0.1.9 후보는 응답 중인 본체 원문 뷰어의 로컬 실행 증거를 확인한다. 본체와 대시보드는 각각 독립 검수와 양 OS 검사 뒤 기존 서명 경로로 게시한다. [대시보드 공동 게시 절차](docs/optional/dashboard.md#소스에서-패키지-만들기)

12월 7일 통합 후보 [PR #51](https://github.com/YoonWoo87/Agent-One/pull/51)은 Mac·Windows 대시보드, 프로젝트별 대화·현황 파일, 정식 PM 배정과 독립 검수 확인을 포함한다. 정식판 게시와 운영 Mac 적용은 상대 담당자 검토 후 검증된 병합 커밋으로 진행한다.


2026년 12월 5일 확인. 공동 정식 설치판은 **v1.1.3**이며, 릴리스 소스와 확인 당시 GitHub main은 `9fb0aef`다. macOS arm64와 Windows x64 설치물이 제공된다. PR #44의 두 운영체제 합성 검사가 통과했고, 릴리스에는 비서의 진행·차단 보고 지침과 Windows 운영서 변경이 들어갔다. 각 사용자의 활성 설치와 운영 확인은 해당 PC의 설치 매니페스트와 진단으로 판단한다. [v1.1.3 릴리스](https://github.com/YoonWoo87/Agent-One/releases/tag/agent-one-v1.1.3) · [PR #44](https://github.com/YoonWoo87/Agent-One/pull/44)

| 확인 수준 | 결과 |
| --- | --- |
| 양 OS 공통 기능과 합성 수용 | Orca 보고, NAS 보관, 독립 OT, 원문 열람, 복귀의 시험 범위와 환경을 기록했다. Mac 재부팅 시험은 당시 미실행이었다. [I02 인계](docs/handoff/I02.md) |
| 운영 업무와 보고 복구 | Mac 운영 E2E에서 차단 회신, 재배정, NAS 원본, 독립 OT와 원 대화 보고를 확인했다. Windows에서는 수정 후보 `b4fba30`과 실제 Orca로 여행 원장의 격리 복사본을 시험했다. 원래 대화에 이미 도착한 공식 응답의 해시를 대조해 영수증을 재발송 없이 `unknown`에서 `verified`로 복구했다. 실제 운영 원장은 변경하지 않았다. [Mac E2E 인계](docs/handoff/goal-flow.md) · [Windows 격리 파일럿 기록](https://github.com/YoonWoo87/Agent-One/pull/39#issuecomment-7371869569) |
| 후속 변경과 선택 설치 | 공유 main 반영을 기다리는 항목과 별도 대시보드 프리릴리스의 상태를 작업 계획에서 추적한다. [구현 계획과 작업 목록](docs/plan/TASKS.md) |
