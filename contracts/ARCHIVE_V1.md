# M02 보관 v1 후보

W02와 Mac Core가 공유할 호출 형태는 `archive-v1.mts`에 있다. 실제 보관 제품 구현과 개인 NAS 계약시험은 각각 W02와 I01의 작업이다.

## 요청과 원본

- `buildArchiveManifest`에 owner, 목표, 양의 정수 revision, 후보 SHA-256, 멱등 키, 원본·첨부 전체의 경로·바이트 크기·SHA-256을 전달한다. 해시는 소문자 64자리다. 이름은 슬래시 구분 상대 경로로 NFC 정규화한다.
- `manifestSha256`은 `JSON.stringify([version, ownerId, goalId, revision, candidateSha256, idempotencyKey, files])`의 UTF-8 바이트 SHA-256이다. BOM, 개행, 공백과 자체 해시 필드를 추가하지 않는다. 여기서 `files`는 `[path, size, sha256]` 배열이고, NFC 경로의 UTF-16 코드 단위 순서로 정렬한다. 입력 배열 순서는 영향을 주지 않는다.
- 파일은 LF·CRLF, 인코딩과 BOM을 포함한 원본 바이트 그대로 해시한다. 경로 이탈, 절대·드라이브 경로, 스트림 구분 콜론, 예약 이름, 끝점·공백, 정규화 후 중복, 대소문자와 파일/폴더 충돌을 거부한다. 선택한 저장소의 추가 별칭, 심볼릭 링크와 재분석 지점은 W02에서 경로 해석과 게시 시 검사한다.

## 호출 및 재조회

- Core는 첫 호출 전에 `{manifest, requestRef}`를 보존한다. 권한이 확인된 owner 및 구성된 개인 sink에 바인딩한 `ArchivePort`로 `capture(request, originals)`와 `lookup(request)`를 호출한다. `lookup`은 조회만 수행한다.
- 동일 owner에서 같은 키·명세·요청 참조 및 원본으로 호출하면 기존 결과를 반환한다. 키가 같고 요청 참조 또는 명세·원본이 다르면 `conflict`를 반환하고 기존 판본은 보존한다. 서로 다른 owner의 키는 별도 범위다.
- 수신 확인을 잃으면 새 키로 전송하기 전에 동일한 요청으로 `lookup`한다. `pending`과 `unknown`에는 원래 `requestRef`가 있다. 저장소 오류, 결과 부재, 타임아웃만으로 효과가 없었다고 판단할 수 없으면 `unknown`을 유지한다.
- W02는 의도한 위치에 확정된 원본·첨부를 각각 재조회해 바이트 크기와 SHA-256을 확인한 후 영수증을 발행한다. 파일 잠금이나 SMB 오류 한 건은 성공 또는 미실행의 증거가 아니다. 기존 최종 판본에 대한 덮어쓰기 없이 결과를 대조한다.
- `archiveReceiptMatches`는 필드 결합만 검사한다. 정식 수락에서 `confirmOwnerArchive`는 인증된 owner의 구성된 소유자 보관 포트(`owner-nas` 또는 설치 시 이 PC 폴더를 고른 `owner-local`)를 사용하고, 같은 요청 조회가 같은 영수증 참조를 뒷받침하는지 확인한다. 실제 인증과 destination 조회는 W02 구현의 책임이다.

## 공유 예시

`fixtures/archive.mts`에 CRLF 보고서, LF 첨부, 고정 요청, 메모리 합성 포트가 있다. `fixtures/draft.test.mts`는 정상 저장, 응답 유실 후 재조회, 같은 키의 다른 바이트, 첨부 추가, 경로 충돌, 소유자 불일치 및 위조 영수증을 검사한다. 합성 포트의 결과는 운영 증거에 사용할 수 없다.

```sh
node --test contracts/fixtures/*.test.mts
```
