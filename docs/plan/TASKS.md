# 작업 목록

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
