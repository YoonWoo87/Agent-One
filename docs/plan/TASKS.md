# 구현 계획과 작업 목록

2026년 12월 12일 확인. 최초 계획은 사용자가 승인한 v1.1 설계와 착수 계약(각 PC의 `.local-spec/KICKOFF.md`, 비공개)이며 기준선이므로 고치지 않는다. 이 문서는 그 계획과 실제 구현의 차이를 기록한다. 계획대로 되었는지 확인할 때는 아래 "계획 대비 실제" 표를 기준으로 본다.

현재 공동 정식판은 본체 [v1.1.16](https://github.com/YoonWoo87/Agent-One/releases/tag/agent-one-v1.1.16)(소스 `4a339a7`)이고, Windows 전용 키로 게시한 Windows x64 본체는 [v1.1.20](https://github.com/YoonWoo87/Agent-One/releases/tag/agent-one-windows-x64-v1.1.20)까지 나왔다. main은 [PR #116](https://github.com/YoonWoo87/Agent-One/pull/116)까지 병합된 `becd9fa`다. 배포판과 각 사용자의 실제 설치·운영 근거는 [프로젝트 상태](../../STATUS.md)에서 확인한다.

## 이 문서를 고치는 규칙

- 설계나 사용자 동작을 바꾸는 PR은 같은 PR에서 아래 표의 해당 행을 고친다. 새 결정이면 행을 추가하고 최초 계획, 현재 구현, 바꾼 이유, 근거 PR을 함께 적는다. [작업 규칙](../../AGENTS.md)의 문서 점검 항목에 포함된다.
- 병합되거나 끝난 후속 작업은 "후속 작업" 표에서 빼고, 남은 확인 조건만 둔다.
- 날짜와 기준 판본은 위 두 문단에서만 고친다.

## 계획 대비 실제

| 분야 · 작업 ID | 최초 계획 | 현재 구현 | 바꾼 이유 | 근거 |
| --- | --- | --- | --- | --- |
| 목표 조율과 복구 · M03, M04, M06, W06 | 목표 판본·증거·독립 OT로 수락하고 Orca 어댑터의 outbox와 대조로 복구한다. | 비서가 처음 Orca 대화에 목표와 확인 기준을 등록한다. 승인된 역할에 배정하고 기존 Task와 대화에서 회신을 찾는다. 차단 회신은 보완 배정이나 사용자 결정으로 이어간다. 시험 실패 뒤에는 수정 후보를 같은 요구 판본에 연결하고, 요구가 바뀌면 새 판본을 연다. | 실제 Orca 대화에서 회신이 흩어지고 차단이 이어져, 원래 대화를 기준으로 이어가야 했다. | [목표 흐름 인계](../handoff/goal-flow.md) · [PR #39](https://github.com/YoonWoo87/Agent-One/pull/39) |
| 수락과 보고 · M03, M04, M06 | 증거·독립 OT·NAS 영수증 없이는 공식 수락을 거부한다. | 같은 원칙을 유지한다. 원래 대화로 보낸 공식 응답을 다시 대조해 도착 영수증을 기록하고, 이미 도착한 응답은 기록을 복구한다. 담당·배정·회신·후속 조치와 재개 조건을 원래 대화에 공유한다. | 보고 도착을 확인할 수 없는 경우가 있었다. | [PR #41](https://github.com/YoonWoo87/Agent-One/pull/41) · [PR #44](https://github.com/YoonWoo87/Agent-One/pull/44) |
| 배정 구조 · M06, W06 | 비서가 8개 전문 역할 봇에 직접 배정한다. | 비서·PM·팀원 3층으로 나눴다. 비서는 배정과 조회만 하고, PM이 난이도(light·standard·deep)에 맞는 팀원을 쓴다. 배정에 등급을 기록하고, 대화가 닫히거나 공급자가 바뀌면 인계 카드와 함께 새 대화를 연다. 후보를 바꾼 뒤 남은 배정은 현재 후보의 같은 역할 결과로 정리한다. | 실제 원장 분석에서 회신 누락, 끝난 배정의 차단 누적, 같은 질문 반복, 난이도 미기록이 확인됐다. | [구조 개선 인계](../handoff/structure-and-routing.md) · [PR #113](https://github.com/YoonWoo87/Agent-One/pull/113) · [PR #114](https://github.com/YoonWoo87/Agent-One/pull/114) |
| AI 공급자 · W03, M07 | 설치된 Orca의 기존 에이전트(Codex)로 역할을 실행한다. | 역할마다 Codex, Claude, Gemini(Antigravity) 중 하나를 고른다. 공급자별 실제 확인 범위와 미검증 항목을 호환표에 둔다. | Codex 구독을 해지했고, 공급자가 바뀌어도 업무가 이어져야 한다. | [PR #104](https://github.com/YoonWoo87/Agent-One/pull/104) · [공급자 호환표](../compat/providers.md) |
| 개인 도서관과 모바일 · W02, W05 | 최종 제출 원본을 본인 NAS에 고정판으로 보관하고, 사설 링크로 같은 판본을 연다. | 같은 원칙을 유지한다. 중단된 보관은 같은 사건 ID로 이어가고, 동의한 프로젝트의 결정·파일 제출과 시험 결과를 중간 보관한다. 도서관 봇은 승인 범위에서 읽기 전용 조회를 맡는다. 설치할 때 보관 위치를 NAS 또는 이 PC 폴더 중에서 고른다. | NAS가 없는 사용자도 도서관을 써야 한다. | [W05 인계](../handoff/W05.md) · [I02 인계](../handoff/I02.md) · [PR #120](https://github.com/YoonWoo87/Agent-One/pull/120) |
| 설치와 업데이트 · M05, W04, M07, W07 | 공통 소스의 양 OS 공동 서명판을 함께 게시하고, 각 PC가 확인 후 적용한다. | 공동 서명판을 유지하면서 Windows 전용 키로 Windows x64 본체만 먼저 게시할 수 있다(v1.1.17부터). Windows는 작업 중인 봇이 없으면 Orca가 열린 채로 자동 설치한다. 업데이트 스크립트는 저장소와 서명판에 들어 있고, 판본이 바뀌면 팀원 파일과 SOUL 팀 운영 구간을 맞춘다. Orca CLI가 바뀌면 지원 옵션을 판별하고 확인할 수 없는 작업은 보류한다. | Mac 담당자 부재 때 Windows 수정이 늦어졌고, 설치된 PC에서만 고친 내용이 저장소와 Mac에 빠졌다. | [PR #110](https://github.com/YoonWoo87/Agent-One/pull/110) · [PR #115](https://github.com/YoonWoo87/Agent-One/pull/115) · [PR #116](https://github.com/YoonWoo87/Agent-One/pull/116) · [Windows 운영서](../operations/windows.md) · [macOS 운영서](../operations/macos.md) |
| 역할·권한·경험 · W03, M06, W06 | 8개 역할 템플릿과 프로젝트별 승인 바인딩, 검증 경험의 기록·승격·회수. | 같은 구조를 유지한다. 모델·effort는 요청값으로 기록하고 실제 적용은 Orca 실행 근거로 확인한다. | 계획과 같다. 여러 프로젝트에 걸친 장기 경험 재사용과 실제 실행 모델 비교는 근거가 더 필요하다. | [W03 인계](../handoff/W03.md) · [M06 인계](../handoff/M06.md) · [W06 인계](../handoff/W06.md) |
| 동시 실행 · M06 | 여러 목표를 동시에 다루되 같은 대상의 외부 효과는 직렬화한다. | 공유 구독의 동시 배정을 3개, 심층 배정을 1개로 제한하고 자리가 나면 비서를 깨운다. 프로젝트와 관계없이 같은 NAS로의 배포는 하나씩 접수한다. 비서의 확인 예약은 2시간 안으로 제한한다. | 확인 대기가 길어지고 같은 NAS 배포가 겹쳤다. | [PR #119](https://github.com/YoonWoo87/Agent-One/pull/119)(검토 중) · [동시 실행 운영서](../operations/work-concurrency.md) |

## 다음 출시에 묶을 작업

사용자는 아래 변경을 모아 한 번에 출시하기로 했다. 병합되면 이 표에서 빼고 위 표의 근거를 고친다.

| PR | 내용 |
| --- | --- |
| [#117](https://github.com/YoonWoo87/Agent-One/pull/117) | README 그림 설명과 출시 때 자동 갱신되는 변경 기록 |
| [#119](https://github.com/YoonWoo87/Agent-One/pull/119) | 확인 예약 상한, NAS 단위 배포 순서, 공유 구독 동시 실행 상한 |
| [#120](https://github.com/YoonWoo87/Agent-One/pull/120) | 도서관 저장 위치를 설치 때 NAS 또는 이 PC 폴더 중 선택 |

## 후속 작업과 확인 조건

| 작업 | 현재 근거 | 수용에 필요한 확인 |
| --- | --- | --- |
| Mac 적용 | v1.1.16 서명과 Mac 업데이트를 [#109](https://github.com/YoonWoo87/Agent-One/issues/109)에서 기다린다. v1.1.17~v1.1.20은 Windows 전용판이다. | 다음 공동판에 Windows 전용판의 변경을 포함하고 Mac 담당자가 설치·진단·팀원 동기화를 확인한다. |
| 3층 배정 실사용 | 실제 Claude CLI에서 팀원 모델·effort 적용을 확인했다. | 개발 PM 봇 한 곳의 실제 Orca 대화에서 팀원 사용과 인계 카드 작성을 확인한다. Codex 팀원은 미검증이다. |
| Orca 일반 MCP 인증 | [#98](https://github.com/YoonWoo87/Agent-One/issues/98)이 열려 있다. | 원래 대화 인증 정보가 일반 MCP 연결에 전달되는지 확인한다. |
| 별도 Dashboard | 양 OS 공동 서명판 v0.1.9가 게시됐다. | 각 OS 실제 설치판에서 자동 갱신의 정상 적용, 서명·해시 검증, 잘못된 서명 거부, 설정·영수증 보존, 실패 시 직전 판본 복귀를 확인한다. Mac에서는 스마트폰과 DeX 전환도 확인한다. [공동 게시 절차](../optional/dashboard.md#소스에서-패키지-만들기) |
| 업데이트 및 수용 · M07, W07, I02 | 양 OS 합성 검사와 과거 실기기 수용 근거가 있다. | 새 패키지의 공동 소스·서명, 각 운영자의 설치·진단과 변경 범위의 실기기 시험, 영향을 받은 사용 문서를 같은 릴리스 기록에 연결한다. |

## 최초 작업 분담

| ID | 담당 | 작업 및 주요 산출물 | 선행 |
| --- | --- | --- | --- |
| M00 | Mac | 초기 main, 공유 규칙과 작업 목록 | 비공개·쓰기 권한 확인 |
| M01 | Mac | macOS Orca 설치판·합성 P0 실증 | 로컬 조사 가능 |
| W01 | Windows | Windows Orca 설치판·합성 P0 실증 | 로컬 조사 가능 |
| M02 | Mac + Windows 검토 | 공통 계약, 런타임 및 lockfile | M01, W01 |
| M03 | Mac | Goal, Evidence, OT, 수락·보고 | M02 |
| M04 | Mac | Orca Adapter, outbox, 대조 복구 | M02, M03 계약 |
| W02 | Windows | 고정판 NAS 보관·영수증 | M02 |
| W03 | Windows | 역할·스킬·native 메모리 연결 | M02, M04 계약 |
| M05 | Mac | macOS 설치·권한·개인 연동 | M02 |
| W04 | Windows | Windows 설치·권한·개인 연동 | M02 |
| I01 | Mac 통합, 양 OS 실증 | 동일 합성 목표, 독립 OT, 실제 NAS, 보고·기억 재사용 | M03~M05, W02~W04 |
| M06 | Mac | 복구·동시성·경험 원장 | I01 |
| W05 | Windows | 자동 보관·조회·모바일 원문 | I01 |
| W06 | Windows | 전문 역할 고도화 | I01, M06 경험 계약 |
| M07 | Mac | upstream 감지·호환표·CI·릴리스·롤백 | P0 기초, P5 확대 |
| W07 | Windows | Windows 릴리스 및 롤백 실증 | M07 계약 |
| I02 | 양쪽 | 동일 core 커밋, 사용자별 인수 | P2~P5 |

작업 브랜치는 `work/<작업-id>-<이름>`을 사용한다. 공통 소스의 경계는 `contracts/`, `packages/core/`, `packages/orca-adapter/`와 Windows 담당 라이브러리·프로필 모듈로 둔다. 플랫폼 코드는 각자 `platform/<os>/`에 둔다.

공유 fixture는 가상의 소유자·목표·자료만 사용한다. 작업별 인계에 기준 커밋·브랜치·PR, 요구·시험 ID, 후보 해시·환경, 검사 결과·증거, 차단 조건, 다음 담당, 복구 절차를 남긴다. 공유 기록에는 민감 정보를 제거한 요약만 넣는다.

M06 Item 대기 전환은 동일 Item에 등록된 활성 사건, 회신 없는 종료, 동시 변경, 사용자 결정 보존을 합성 데이터로 검증한다. 양쪽 운영 반영은 실제 Orca 대화와 서명 설치판에서 확인한다.

Item 129는 실제 턴·dispatch·보호 회신에 따라 진행과 대기를 표시한다. 유휴 차단은 예정과 활동 상세로 표시한다. 원래 Orca 대화의 종결 검사, 재시작, 늦은 상태 저장 및 오래된 작업 링크를 수용 항목으로 확인한다.

- 업무 흐름의 구조 결함 수정과 3층 배정은 [인계 기록](../handoff/structure-and-routing.md)에서 추적한다. 수용에는 양 OS 검사, 독립 검토, 개발 PM 한 봇의 실제 Orca 대화에서 팀원 사용과 인계 확인이 필요하다.
- M06 NAS 직접 배포 연결은 등록된 V2·V3·여행 기존 CLI를 원래 Orca Item에서 사용한다. 미등록 경로 확인, 정확 요청 중복 방지, 결과 회신과 서명된 운영판 대조를 공통 수용 기준으로 둔다.
