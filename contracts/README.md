# M02 공통 계약 초안

W02에 적용할 [보관 v1 계약](ARCHIVE_V1.md)은 태그 `m02-archive-v1`과 커밋 `d74c13b4c871be552a24a801e2236f3cd8d649ca`에서 확정했다. 적용 범위는 `archive-v1.mts`의 보관 요청·검증·영수증·재조회와 연결된 보관 명세 및 합성 예시다. `draft.mts`와 `integration-draft.mts`는 나머지 M02 경계의 초안이다.

- 목표, 시험 증거, 독립 운영시험(OT), 저장 영수증은 소유자·목표 판본·후보 SHA-256으로 연결한다. 영수증은 요청의 멱등 키와 보관 명세의 SHA-256도 보존한다.
- 작업 종료, 합격, 보관 확인, 보고 전달은 각각 증명한다. 합성 보관소 영수증은 개발 시나리오에 사용한다. 실제 수락에서 보관이 필수인 경우 대상 소유자의 NAS 영수증이 필요하다.
- `unknown`인 외부 결과는 원래 요청으로 대조한다. 현재 판본과 다른 증거와 영수증은 보존하며 새 수락 증거에는 포함하지 않는다.
- `integration-draft.mts`는 호출자의 owner·principal·project 문맥과 owner·role·native bot 식별자를 제공한다. 표시명과 구 별칭은 owner 안에서만 해석한다. 경험 읽기는 권한 확인 후 기록의 owner·role·native bot, 출처 owner와 검증 상태를 대조한다. 프로젝트 범위에는 현재 프로젝트도 일치해야 한다. 명시적으로 허용된 역할 전체 재사용은 같은 owner·role·bot 안에서만 가능하다. 역할이 없는 기존 입력은 역할을 확인해 이관할 때까지 조회에서 제외한다.
- 실행 초안의 `start(caller, request)`와 `lookup(caller, request)`에 후보, 프로필 및 지속되는 작업 참조를 넘긴다. 성공 응답은 Run·Task·Dispatch 및 실효 모델·추론 수준의 관측 여부를 전달한다. `unknown`이면 같은 작업 참조로 조회한다. 워커 종료, 증거 판정, 독립 OT, 보관, 공식 수락 및 보고 전달은 별개 상태다. 실제 Orca 명령·권한 매핑은 M04의 대상이다.
- Node 26.13.0을 Mac arm64와 Windows x64에서 사용해 같은 커밋의 합성 시험 6건을 각각 통과했다. 명세 SHA-256은 양쪽에서 `929e42f645c04c5db485f40ceed6062a6f7689624787c5461bc88c5df59a4fbb`였다. 내장 SQLite 패치 버전은 각각 3.54.1과 3.54.0이었다. 전체 M02 런타임·lockfile과 설치·릴리스 교환 형식은 별도 리뷰에서 결정한다.

## 독립 구현과 I01

- **Mac**은 이미 확정된 `fixtures/archive.mts`의 합성 보관소로 Core의 연동을 검증한다. **Windows**는 `fixtures/i01.mts`의 Orca 대역 `fixtureExecution()`, `fixtureProfiles`와 `fixtureExperiences`로 공통 호출을 검증한다. 계약과 합성 예시를 동일 커밋에서 사용하며 실제 상대 서비스가 올라올 때까지 기다릴 필요가 없다.
- 공통 시험은 요청 응답 유실 후 같은 Dispatch 조회, 워커 성공과 시험 실패 구분, 별도 평가자의 OT 및 실제 보관 역할이 뒷받침되지 않은 수락 거부, 소유자·프로젝트 밖의 접근 거부를 포함한다. 보고서 생성은 수락 이후이며 전달 결과도 따로 확인한다.
- I01에서는 시험 대역을 실제 Orca·Core·Library로 교체해 양쪽의 개인 NAS 영수증과 독립 OT, 공식 보고 전달, 새 채팅 경험 재사용을 확인한다. `RuntimeHandoffDraft`는 양쪽이 교환할 동일 Core 커밋·계약 참조와 OS/arch·Node·Orca 버전만 담는다.

Node 26.13.0을 사용해 양 OS에서 같은 명령으로 검사한다.

```sh
node --test "contracts/fixtures/*.test.mts"
```
