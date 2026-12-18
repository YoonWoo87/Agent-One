# Agent-One 후보 접수

검증 담당자는 승인된 Agent-One 수신 디렉터리의 절대 경로를 사용한다. 정확한 원격 main과 작업 브랜치의 SHA, 로컬 검증 명령과 결과를 적은 Markdown을 준비한다. 해당 근거에는 비공개 설정, 운영 원장, 사용자 자료와 키를 넣지 않는다.

```text
node release/submit-publication.mjs <checkout> <inbox> <refs/heads/work/branch> <main-sha> <candidate-sha> <verification.md>
```

접수기는 원격과 main, 작업 브랜치의 커밋을 조회한다. 같은 기준과 후보로 같은 근거를 접수하면 기존 요청 ID를 돌려준다. 완료된 요청 디렉터리에는 request.json, verification.md, candidate.bundle이 있다. 상태 pending_review는 이 수신함 기록을 가리킨다.

게시 담당자는 받은 request.json의 바이트 지문과 git bundle verify 결과를 대조한다. 기존 Agent-One 독립 검토와 게시 권한을 사용해 원격 기준, 필요한 검증 수용 여부, 양 OS 설치 파일과 기존 서명 신원을 확인한다. 각 단계의 원래 요청 ID와 원격 SHA, 서명된 릴리스, 대상 설치판의 결과를 기록한다. 실제 검토자가 접근할 수 있는 수신함과 게시 권한은 프로젝트 운영자가 연결한다.

## 독립 검수와 필수 CI

변경을 작성·구현하지 않았고 해당 변경의 요구사항과 시험 근거를 검증할 역량이 있는 사람 또는 별도 독립 검수 에이전트가 후보를 검수한다. 검수 결과에는 확인한 커밋 SHA, 검증한 항목과 결과, 남은 문제를 담고, 병합 또는 게시 담당자가 그 결과를 PR이나 등록 이슈에 연결한다. 정확한 PR 후보에 대해 macOS와 Windows의 필수 CI가 모두 통과해야 한다. 후보가 바뀌면 새 커밋의 검수와 CI 결과를 확인한다.

Windows 담당자 `snetdori`는 위 검수와 CI를 확인하고 병합 또는 게시를 막는 문제가 해결되면 결과를 수락한다. Mac 담당자가 부재해도 자격을 갖춘 독립 검수로 진행하며, 위임 범위에서 소유자의 검토나 재승인을 받지 않는다. 본체 정식판은 서명한 담당자가 대조와 게시까지 직접 끝낸다. 상대 담당자에게 게시를 요청하지 않고, 게시한 결과만 알린다.

## 병합과 본체 게시

게시를 맡은 프로젝트 담당자는 현재 `main`과 정확한 PR 후보를 대조하고, 위 독립 검수와 양 OS 필수 CI를 확인한 뒤 일반 병합한다. 병합된 정확한 커밋에서 macOS arm64와 Windows x64 본체 패키지를 생성하고, 기존에 등록된 Agent-One Ed25519 서명 신원으로 체크섬에 서명해 함께 정식판으로 게시한다. 게시한 릴리스의 태그, 대상 커밋, 두 패키지의 해시와 서명을 다시 확인해 원래 요청에 기록한다.

본체 기능이나 기본 설정을 바꾸는 릴리스는 Windows·macOS에서 신규 설치와 직전 정식판의 인플레이스 업데이트를 함께 검증한다. 새 설정은 기존 설치 경로에서 재실행 가능한 적용 단계에 연결한다. 개인 설정·저장 데이터·연결 식별자의 보존과 해당 기능의 실제 적용 결과를 확인한다. 장치에서 확인한 설치판 커밋과 새 기능의 결과를 원래 요청에 기록한다.

### 변경 기록과 출시 노트

출시할 변경이 모두 병합되면 출시 PR에서 `node release/changelog.mjs release X.Y.Z --notes <파일>`을 실행한다. 두 OS가 같은 번호로 각자 게시하므로 `--scope`는 붙이지 않는다. 이 명령은 [CHANGELOG.md](../../CHANGELOG.md)의 `다음 버전`과 `changes/`의 줄을 새 버전 절로 옮기고(`changes/` 파일은 지운다) README의 최근 업데이트를 다시 쓰며, 출시 노트의 `바뀐 점` 본문을 파일로 만든다. 출시 PR을 병합한 커밋에서 패키지를 만들고, 만든 본문 아래에 커밋, 검수, CI, 서명 확인을 붙여 릴리스 본문으로 쓴다. 이미 낸 버전의 본문은 `node release/changelog.mjs notes X.Y.Z`로 다시 만든다.

이 위임은 [저장소 작업 규칙](../../AGENTS.md)에 따른다. 각 PC의 설치 전환, 운영 설정 및 서명 권한 변경은 해당 작업의 승인 절차를 따른다. 서명은 기존에 허용된 키 또는 서명 서비스에서 수행한다.

## OS별 단독 게시

두 OS는 서로를 기다리지 않는다. 출시 PR이 병합되면 Windows는 Windows x64 전용판을, Mac은 같은 번호의 macOS arm64 전용판을 그 병합 커밋으로 각자 만들어 자기 키로 서명하고 직접 게시한다. 두 담당자의 일상 변경은 [GitHub 자동 처리](github-autopilot.md)가 이 절차를 그대로 실행한다. 독립 검수, 양 OS 필수 CI, 일반 병합은 위 절차와 같다. 신규 설치와 인플레이스 업데이트 검증은 각 OS가 자기 판에서 한다. `YoonWoo87`은 [#107](https://github.com/YoonWoo87/Agent-One/issues/107)에서 Windows 단독 게시를 승인했다. 공동 정식판(`agent-one-vX.Y.Z`)은 v1.1.23까지만 쓰고 새로 만들지 않는다.

| | Windows 전용판 | Mac 전용판 |
|---|---|---|
| 태그 | `agent-one-windows-x64-vX.Y.Z` | `agent-one-macos-arm64-vX.Y.Z` |
| 패키지 | Windows만 | Mac만 |
| 서명 신원과 영역 | `agent-one-windows-release` | `agent-one-release` |
| 비밀키 보관 | Windows 담당자 | Mac 담당자 |
| 자동 게시 | [`autopilot-publish-windows.ps1`](../../release/autopilot-publish-windows.ps1) | [`autopilot-publish-macos.mjs`](../../release/autopilot-publish-macos.mjs) |

허용된 공개키는 [`release/allowed_signers`](../../release/allowed_signers)에 있다. 각 키는 자기 영역에만 유효하므로 Windows 키로 만든 서명은 Mac 패키지의 검증을 통과하지 못한다. 같은 번호의 두 OS 전용판은 같은 출시 PR 병합 커밋과 같은 변경 기록을 쓴다. 새 번호는 앞선 모든 본체 정식판보다 높다.

아래는 Windows의 절차다. Mac도 같은 순서로 하되, 격리 설치 대신 패키지 매니페스트의 해시와 커밋을 대조하고 `agent-one-release`로 서명한다.

1. 병합된 정확한 커밋의 CI 산출물에서 Windows 패키지를 받아 매니페스트와 해시를 대조하고, 격리 폴더에서 직전 정식판의 업데이트와 되돌리기를 확인한다.
2. Windows 패키지 한 줄만 담은 `SHA256SUMS-<커밋 7자리>.txt`에 서명한다.
   ```text
   ssh-keygen -Y sign -f <Windows 공개키 파일> -n agent-one-windows-release SHA256SUMS-<커밋 7자리>.txt
   ```
3. 패키지, 체크섬, `.sig`를 초안에 올리고, 다시 내려받은 파일로 검증한 뒤 게시한다.
   ```powershell
   # Windows PowerShell에는 입력 리디렉션(<)이 없어 cmd를 거친다.
   cmd /c "ssh-keygen -Y verify -f release/allowed_signers -I agent-one-windows-release -n agent-one-windows-release -s SHA256SUMS-<커밋 7자리>.txt.sig < SHA256SUMS-<커밋 7자리>.txt"
   ```
4. 게시할 때 `--latest=false`를 사용한다. 태그, 대상 커밋, 해시와 서명 결과를 원래 요청에 기록한다.

비밀키와 암호는 저장소, 이슈, 채팅에 올리지 않는다. 키를 잃거나 노출이 의심되면 `release/allowed_signers`에서 해당 줄을 제거하는 PR을 먼저 병합하고 새 키를 등록한다.

## Dashboard 서명 요청과 게시

1. Windows 프로젝트 담당자 `snetdori`는 위 독립 검수와 양 OS 필수 CI를 확인한 뒤 공동 정식판의 게시를 승인한다. 두 Dashboard 패키지를 만든 정확한 `main` 커밋과 `dashboard-vX.Y.Z` 태그를 정한다.
2. 기존 접수 이슈에 공개 가능한 커밋·산출물 지문과 서명 요청을 기록한다. 관련 이슈가 없으면 같은 저장소에 이슈를 열어 기존에 권한이 있는 서명 담당자에게 전달한다. 태그, 커밋 SHA, 독립 검수와 필수 CI 링크, Mac·Windows CI 산출물 링크와 두 파일의 SHA-256을 담는다. 두 파일을 적은 `SHA256SUMS`와 그 파일의 SHA-256을 서명 대상으로 지정한다. 이미 병합된 커밋의 서명 요청은 이슈에서 처리한다.
3. 기존 서명 담당자는 이슈에 기록된 커밋과 두 파일을 직접 대조한 뒤 기존 신뢰 키로 `agent-one-release` 영역의 SSH 서명을 만든다. 두 패키지와 `SHA256SUMS`, `SHA256SUMS.sig`를 담은 GitHub 릴리스 초안 링크를 같은 이슈로 회신한다. 키와 서명 서비스의 접근 권한은 기존 서명 담당자가 보유한다.
4. `snetdori`는 초안의 태그 이름과 원본 커밋, 두 패키지의 해시, 신뢰된 공개키로 검증한 서명을 대조한다. 모두 일치하면 기존 GitHub 쓰기 권한으로 `gh release edit dashboard-vX.Y.Z --repo YoonWoo87/Agent-One --draft=false --latest=false`를 실행해 초안을 정식판으로 게시한다. 원격 태그가 같은 커밋을 가리키는지 확인하고 릴리스 URL과 검증 결과를 같은 이슈에 기록한다. 이 흐름에서 소유자의 추가 승인은 생략한다. 서명 담당자의 확인은 정확한 파일을 서명하기 위한 보호 절차다.

## 공개 저장소에서 후보 전달

`YoonWoo87/Agent-One`(저장소 ID `1479445429`)의 공개 접수는 원래 이슈에 검토할 PR과 전체 후보 SHA를 연결한다. 로컬 후보는 먼저 등록된 수신함에 접수한다. 게시 담당자가 해당 요청의 소스와 공개 범위를 확인한 뒤 프로젝트 게시 경로로 PR을 연결한다. 이슈에는 요청 ID, 기준 커밋, 후보 커밋과 검증 링크를 기록한다. 번들, 운영 DB, 개인 설정 및 로그 원본은 등록 수신함에 보관한다.

수신자는 PR의 대상 저장소와 기준 브랜치 main을 확인하고 원격 `refs/pull/<번호>/head`가 전달받은 SHA와 일치하는지 대조한다. 정확 후보의 독립 검수와 양 OS 필수 검사, 병합 커밋의 서명과 실기기 확인 결과는 원래 이슈에 연결한다. 로컬 수신함을 다른 장비에서 읽을 수 없는 경우 등록 게시 담당자가 후보를 회수하기 전까지 이슈의 커밋 지문만으로 전달 완료를 판정하지 않는다.

## 비공개 메일함 전용 전달기

분할 번들과 검증 원본은 승인된 비공개 수신함에서 전달한다. 기존 `release/forward-publication.mjs`는 등록된 저장소가 비공개일 때만 이슈를 전송한다. 현재 `YoonWoo87/Agent-One`은 공개 상태이므로 해당 스크립트로 이 저장소에 번들을 보내는 경로는 사용할 수 없다. 공개 PR에는 검토한 소스와 공개 가능한 증거만 연결한다.
