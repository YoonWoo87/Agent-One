# M02 공통 계약 초안

M01·W01의 증거와 Windows의 M02 교차 검토를 반영한 후보이다. [보관 계약](ARCHIVE_V1.md)을 먼저 검토한다. `draft.mts`와 `integration-draft.mts`에 남은 경계의 타입과 예시가 있다. 보관 후보가 머지되거나 동결되기 전에도 양 OS에서 같은 합성 fixture를 실행할 수 있다.

- 목표, 시험 증거, 독립 운영시험(OT), 저장 영수증은 소유자·목표 판본·후보 SHA-256으로 연결한다. 영수증은 요청의 멱등 키와 보관 명세의 SHA-256도 보존한다.
- 작업 종료, 합격, 보관 확인, 보고 전달은 각각 증명한다. 합성 보관소 영수증은 개발 시나리오에 사용한다. 실제 수락에서 보관이 필수인 경우 대상 소유자의 NAS 영수증이 필요하다.
- `unknown`인 외부 결과는 원래 요청으로 대조한다. 현재 판본과 다른 증거와 영수증은 보존하며 새 수락 증거에는 포함하지 않는다.
- `integration-draft.mts`는 호출자의 owner·principal·project 문맥과 owner·role·native bot 식별자를 제공한다. 표시명과 구 별칭은 owner 안에서만 해석한다. 경험 읽기는 권한 확인 후 현재 프로젝트·봇·출처 owner·검증 상태를 검사한다. 역할 전체에 재사용하는 경험은 별도 허용이 필요하다.
- 실행 초안의 `start(caller, request)`와 `lookup(caller, request)`에 후보, 프로필 및 지속되는 작업 참조를 넘긴다. 성공 예시는 Run·Task·Dispatch와 관측된 model/effort이고, 불명 예시는 원래 작업 참조를 보존한 재조회 대기다. 실제 Orca 명령·권한 매핑은 M04의 대상이다.
- 동일 Node 26.13.0 후보를 Mac arm64와 Windows x64에서 관측했다. 내장 SQLite 패치 버전은 각각 3.54.1과 3.54.0이었다. 아래 보관 fixture의 동일 SHA-256과 새 반례를 양 OS에서 확인한 뒤 해당 범위를 동결한다. 런타임 및 의존성 lockfile, 설치·릴리스 교환 형식은 별도 리뷰에서 결정한다.

합성 확인은 현재 Mac의 Node에서 실행할 수 있다.

```sh
node --test contracts/fixtures/*.test.mts
```
