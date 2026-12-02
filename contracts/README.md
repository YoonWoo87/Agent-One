# M02 공통 계약 초안

W02에 적용할 [보관 v1 계약](ARCHIVE_V1.md)은 태그 `m02-archive-v1`과 커밋 `d74c13b4c871be552a24a801e2236f3cd8d649ca`에서 확정했다. 적용 범위는 `archive-v1.mts`의 보관 요청·검증·영수증·재조회와 연결된 보관 명세 및 합성 예시다. `draft.mts`와 `integration-draft.mts`는 나머지 M02 경계의 초안이다.

- 목표, 시험 증거, 독립 운영시험(OT), 저장 영수증은 소유자·목표 판본·후보 SHA-256으로 연결한다. 영수증은 요청의 멱등 키와 보관 명세의 SHA-256도 보존한다.
- 작업 종료, 합격, 보관 확인, 보고 전달은 각각 증명한다. 합성 보관소 영수증은 개발 시나리오에 사용한다. 실제 수락에서 보관이 필수인 경우 대상 소유자의 NAS 영수증이 필요하다.
- `unknown`인 외부 결과는 원래 요청으로 대조한다. 현재 판본과 다른 증거와 영수증은 보존하며 새 수락 증거에는 포함하지 않는다.
- `integration-draft.mts`는 호출자의 owner·principal·project 문맥과 owner·role·native bot 식별자를 제공한다. 표시명과 구 별칭은 owner 안에서만 해석한다. 경험 읽기는 권한 확인 후 현재 프로젝트·봇·출처 owner·검증 상태를 검사한다. 역할 전체에 재사용하는 경험은 별도 허용이 필요하다.
- 실행 초안의 `start(caller, request)`와 `lookup(caller, request)`에 후보, 프로필 및 지속되는 작업 참조를 넘긴다. 성공 예시는 Run·Task·Dispatch와 관측된 model/effort이고, 불명 예시는 원래 작업 참조를 보존한 재조회 대기다. 실제 Orca 명령·권한 매핑은 M04의 대상이다.
- Node 26.13.0을 Mac arm64와 Windows x64에서 사용해 같은 커밋의 합성 시험 6건을 각각 통과했다. 명세 SHA-256은 양쪽에서 `929e42f645c04c5db485f40ceed6062a6f7689624787c5461bc88c5df59a4fbb`였다. 내장 SQLite 패치 버전은 각각 3.54.1과 3.54.0이었다. 전체 M02 런타임·lockfile과 설치·릴리스 교환 형식은 별도 리뷰에서 결정한다.

합성 확인은 현재 Mac의 Node에서 실행할 수 있다.

```sh
node --test contracts/fixtures/*.test.mts
```
