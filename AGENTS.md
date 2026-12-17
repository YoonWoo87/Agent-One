# Agent-One 작업 규칙

- 승인된 v1.1의 작업 순서와 담당 범위는 `docs/plan/TASKS.md`를 확인한다. 기준선과 개인 증거는 각 PC의 `.local-spec/`, `.evidence/`에 둔다. 공유할 파일은 경로를 지정해서 stage하고 diff를 확인한다.
- Orca의 설치판 도움말과 공식 기능을 우선한다. 개발·검증에는 별도 합성 자료를 사용한다. 기존 봇, 메모리, 설정과 업무를 보존한다. 파일 이동·삭제, 영향이 큰 수정·통합, 권한·비용·운영 적용은 해당 사용자 승인 후에 진행한다.
- 공통 확장은 목표 판본, 현재 후보, 증거, 독립 OT, 필수 NAS 영수증과 보고 상태를 연결한다. Orca의 작업 종료와 목표 수락을 각각 기록한다.
- Mac은 공통 Core·Orca 연동·통합과 macOS를 맡는다. Windows는 공통 Library·Viewer·프로필과 Windows를 맡는다. M02 동결에는 양 OS P0 증거와 교차 검토가 필요하다.
- 작업별 브랜치와 PR을 사용한다. 작업에 참여하지 않았고 변경을 검증할 역량이 있는 사람 또는 별도 독립 검수 에이전트가 정확한 후보를 검수한다. 필수 macOS·Windows CI가 모두 통과하면 일반 병합을 진행할 수 있다. 두 담당자와 Windows 참여자 `rsk0305`의 PR은 [GitHub 자동 처리](docs/operations/github-autopilot.md)가 같은 head 커밋의 독립 검수 승인과 양 OS CI를 확인한 뒤 `--match-head-commit`으로 일반 병합하고, 출시 PR의 병합 커밋으로 Windows와 Mac이 각자 자기 OS 전용 정식판을 서명해 게시한다. 한 OS가 다른 OS에 서명이나 게시를 요청하지 않는다. 강제 푸시와 GitHub의 auto-merge 기능은 금지한다.
- 소유자는 Windows 프로젝트 담당자 `snetdori`와 Mac 프로젝트 담당자 `YoonWoo87`에게 이 저장소의 `main` 대상 PR 일반 병합과 macOS arm64·Windows x64 Agent-One 본체 정식판의 서명 게시를 위임했다. 두 담당자는 독립 검수와 양 OS CI 결과를 확인해 각자 병합과 게시를 승인할 수 있다. `snetdori`는 Mac 담당자가 부재해도 자격을 갖춘 독립 검수 결과로 소유자의 검토나 재승인 없이 진행한다. 각 담당자는 자기 키로 서명한 자기 OS 전용판(`snetdori`는 Windows x64, `YoonWoo87`은 macOS arm64)을 상대의 확인이나 게시를 기다리지 않고 직접 대조해 게시한다. 서명한 사람이 게시까지 끝내며, 상대에게는 게시 결과만 알린다. [후보 접수 및 게시 절차](docs/operations/publication-intake.md)를 따른다.
- 소유자는 `snetdori`에게 독립 검수와 양 OS CI를 통과한 Dashboard 공동 정식판의 승인과 게시도 위임했다. `snetdori`는 같은 조건에서 등록 이슈로 정확한 `main` 산출물의 서명을 요청하고, 기존 서명 담당자가 제공한 서명 초안을 검증해 기존 GitHub 권한으로 게시한다. [Dashboard 서명 요청과 게시 절차](docs/operations/publication-intake.md#dashboard-서명-요청과-게시)를 따른다.
- 버전을 준비하거나 사용자 동작을 바꾸는 PR에서는 루트 README의 설치·사용 절차, 영향받는 OS 운영서, 작업 계획과 프로젝트 상태를 점검한다. 바뀐 내용은 같은 PR에 반영하고, PR 검증란에 갱신한 문서와 변경 사항을 기록한다. 갱신할 항목이 없으면 대조한 범위와 이유를 기록한다. 릴리스 검토에서는 정확한 태그의 문서와 패키지에 동봉된 안내를 대조하고, 정식판·선택 설치·후속 후보의 상태 표기를 확인한다.
- 사용자가 느낄 수 있는 변경을 담은 PR은 [CHANGELOG.md](CHANGELOG.md)의 `다음 버전`에 `**새 기능**`, `**바뀜**`, `**고침**` 중 하나로 시작하는 쉬운 말 한 줄을 추가한다. 없으면 PR 설명에 "변경 기록 없음"만 있는 줄을 넣는다. 설명만 고치면 검사가 다시 읽지 않으므로 새 커밋을 올리거나 PR을 다시 연다. 출시 때는 `release/changelog.mjs`로 변경 기록, README의 최근 업데이트, 출시 노트를 함께 만든다. [변경 기록과 출시 노트](docs/operations/publication-intake.md#변경-기록과-출시-노트)
- 작업 인계에는 기준 커밋, 요구/시험 ID, 실제 명령과 증거, PASS/FAIL/UNPROVEN/NOT_RUN, 남은 조건, 다음 담당 및 복구 절차를 기록한다. 개인 경로·계정·키·로그·운영 DB는 공유하지 않는다.
