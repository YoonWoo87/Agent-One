# 도서관 위키 층 설계

2026년 12월 12일 작성. 소유자 결정: 위키는 NAS 도서관 안에 두고, Agent-One 프로젝트별로 저장한다. 이 문서는 Agent-One 도서관봇이 쓰는 위키 층만 다룬다. 개인·회사 업무까지 담는 도서관 전체 구조는 이 저장소가 아닌 별도 프로젝트에서 설계한다. 구조를 바꾸면 이 문서를 같은 PR에서 고친다.

## 배경

지금 도서관은 LLM Wiki의 세 층(원본 raw, 가공 wiki, 운영 규약 schema) 가운데 원본 보관층만 있다. 원본은 `.agent-one-archive-v1/` 아래 해시 이름 폴더에 영수증과 함께 덮어쓰기 없이 보관되고, 도서관봇은 `search`와 `read_original`로 읽기만 한다. 최초 계획(최종 계획서 §15.1 "정리된 지식", §6 "실제 보유 LLM Wiki 확인 + obsidian-markdown")에 있던 가공 지식층은 선택 기능으로 남아 구현되지 않았다.

소유자가 이미 쓰고 있는 LLM Wiki 규약(개인 Claude Code의 `obsidian-save` 스킬과 Obsidian vault의 `CLAUDE.md`)을 위키 층의 규약으로 쓴다. 설치된 `llm-wiki` 플러그인은 구조 점검 방식만 참고하고, 영어 임베딩 검색은 넣지 않는다.

두 원본을 합친 절차는 저장소의 `skills/library-wiki/SKILL.md`에 있고, 도서관봇의 기본 스킬(`library-wiki`)로 판본을 고정해 연결한다. `obsidian-save`의 Save Filter·분류·index·log·QUERY·LINT 절차와 llm-wiki의 쪽 크기 제한, 목차 먼저 읽기, 실패 유형을 가져오고, 파일 쓰기만 `wiki_write`로 바꾼다. 정리 배정은 이 스킬이 연결되어 있으면 이 스킬을 쓴다.

## 원칙

1. 원본 보관소는 raw 층이다. 위키는 보관소를 복사하거나 고치지 않고, 보관 판본을 가리키기만 한다.
2. 위키 노트는 근거가 아니다. 모든 주장은 frontmatter의 `sources`로 보관 판본에 연결되고, 조회 답변은 원문을 다시 확인한 뒤 원문 링크를 붙인다(계획서 §16.2 자기인용 금지, 인수시험 H-15).
3. 접근 범위의 단위는 **컬렉션**이다. Agent-One 프로젝트 하나가 컬렉션 하나이고, 도서관봇은 자기 프로젝트 컬렉션에만 쓴다.
4. 사람이 Obsidian으로 바로 열 수 있어야 한다. `<도서관 루트>/wiki`를 vault로 열면 된다.
5. 쓰기는 버전 확인 후 원자적으로 교체한다. 두 PC나 두 봇이 같은 파일을 동시에 고쳐도 한쪽 내용을 조용히 덮어쓰지 않는다.

## 폴더 구조

```text
<도서관 루트>/                         NAS 공유 폴더 또는 설치 때 고른 로컬 폴더
├── .agent-one-archive-v1/            원본 보관소(raw). 지금과 같고 위키가 건드리지 않는다
└── wiki/                              Obsidian vault로 열 수 있는 위키 층
    ├── SCHEMA.md                     운영 규약(아래 "규약" 절)
    ├── index.md                      최상위 지도: 컬렉션 목록만 둔다
    ├── log.md                        컬렉션 생성·폐지 같은 위키 전체 사건만 기록
    ├── projects/                     Agent-One 프로젝트 컬렉션 묶음
    │   ├── index.md                  프로젝트 목록
    │   └── <project-slug>/           프로젝트 하나 = 컬렉션 하나
    │       ├── collection.md         컬렉션 정의(아래)
    │       ├── index.md              이 컬렉션의 지도
    │       ├── log.md                이 컬렉션의 작업 기록(append-only)
    │       ├── overview.md           현재 상태·마지막 결정·다음 행동
    │       ├── decisions/            YYYY-MM-DD-<slug>.md
    │       ├── errors/               실패한 방식과 다시 하면 안 되는 위험
    │       ├── concepts/             반복해서 쓰는 개념·용어
    │       ├── sources/              보관 판본별 요약과 출처 색인
    │       ├── design/               디자인 원칙·화면 설계
    │       ├── dev-tasks/            구현 작업 단위·의존성
    │       └── conversations/        인수인계(YYYY-MM-DD-<topic>-handoff.md)
    └── (그 밖의 폴더)                  Agent-One이 만들거나 고치지 않는다
```

컬렉션 안의 분류 폴더는 `obsidian-save` 규약의 8개 분류와 같다. 새 분류가 필요하면 `SCHEMA.md`와 이 문서를 같이 고친다.

Agent-One 런타임은 `SCHEMA.md`, 최상위 `index.md`·`log.md`, `projects/` 아래 자기 프로젝트 컬렉션에만 쓴다. `wiki/` 아래 다른 폴더는 읽지도 고치지도 않는다.

## 컬렉션 정의 `collection.md`

```markdown
---
type: collection
collection: projects/travel          # wiki/ 아래 상대 경로이자 고유 ID
title: 여행 앱
domain: projects
owner: owner:local                   # 도서관 소유자 ID
library: library:projects            # 원본 보관소 library ID
project: project:travel              # Agent-One 프로젝트 ID (projects 컬렉션만)
audience: owner                      # 지금은 owner만. 공유는 미래 계약
writers: [agent-one:wiki]            # 이 컬렉션에 쓸 수 있는 주체
status: active                       # active | archived
created: 2026-12-12
---
```

- 런타임은 자기 설정의 `ownerId`, `libraryId`, `projectId`와 이 파일이 맞을 때만 그 컬렉션에 쓴다. 맞지 않으면 쓰기를 거부한다.
- 프로젝트 slug는 프로젝트 ID에서 만든다(`project:travel` → `travel`). 같은 slug가 다른 프로젝트 ID로 이미 있으면 새 컬렉션을 만들지 않고 거부한다.
- 컬렉션을 닫을 때는 지우지 않고 `status: archived`로 바꾼다.

## 노트 형식

`obsidian-save` 규약의 문서 형식에 보관 판본 출처를 더한다.

```markdown
---
type: decision          # decision | source | concept | error | project | design | dev-task | handoff
date: 2026-12-12
status: active          # draft | active | superseded | contested
collection: projects/travel
owner: Seo
tags: [login, google]
sources:
  - sourceId: goal-travel-login
    revision: 3
    manifestSha256: 4f1c…
    file: report.md
    locator: "## 결정"  # 선택. 원문 안 위치
supersedes: []          # 이 노트가 대체한 노트 경로
---

# 제목

## Summary
## Context
## Details
## Links
- [[projects/travel/overview]]
```

- `sources`가 비어 있는 노트는 `type: concept`, `handoff`만 허용한다. 결정·오류·출처 노트는 보관 판본 출처가 하나 이상 있어야 한다.
- 원문 보기 주소는 저장하지 않는다. 사설 주소가 노트에 남지 않도록 조회할 때 런타임이 판본 정보로 주소를 만든다.
- 링크는 `wiki/` 기준 전체 경로로 쓴다(`[[projects/travel/decisions/2026-12-12-login]]`). 컬렉션이 늘어도 이름이 겹치지 않는다.
- 다른 컬렉션으로의 링크는 같은 `audience`일 때만 허용한다. 지금은 모두 `owner`라서 허용되지만, 공유 컬렉션이 생기면 점검(LINT)이 범위를 넘는 링크를 보고한다.
- 쪽 하나는 개념 하나만 다룬다. 400줄을 넘으면 나눈다.

## 규약 `SCHEMA.md`

`wiki/SCHEMA.md`는 소유자의 Obsidian vault `CLAUDE.md`에서 다음을 옮겨 온다. raw 큐레이션 기준 3개, Save Filter 5개, 분류, 파일 이름 규칙, 상호 링크, index·log 규칙, 민감정보 금지. 다른 점은 위의 컬렉션·출처·링크 규칙과 "raw는 Agent-One 보관소"라는 한 가지다. 런타임은 `SCHEMA.md`가 없을 때만 기본본을 만든다. 소유자가 고친 `SCHEMA.md`는 덮어쓰지 않는다.

## 도서관봇 동작

| 모드 | 언제 | 하는 일 | 쓰기 범위 |
| --- | --- | --- | --- |
| QUERY | 비서가 조회를 맡길 때 | 컬렉션 `index.md`부터 읽고 후보 노트를 찾는다. 노트의 `sources` 원문을 다시 읽어 주장을 확인하고, 답·근거·원문 링크·한계를 돌려준다. 위키에 없으면 원본 검색으로 넘어간다. | 없음 |
| PROMOTE | 목표가 공식 수락된 뒤 한 번 | 새로 보관된 판본을 읽고 Save Filter를 적용한다. 통과한 내용으로 노트를 만들거나 기존 노트를 고치고, 컬렉션 `index.md`를 갱신한다. 통과하지 못한 판본은 이유만 `log.md`에 남긴다. | 자기 프로젝트 컬렉션 |
| LINT | PROMOTE 때, 컬렉션 log에 7일 안의 점검 기록이 없으면 | 끊긴 링크, 고아 노트, 출처 없는 결정, 철회되거나 바뀐 판본을 인용한 노트, 400줄 초과, 범위를 넘는 링크를 찾아 비서에게 보고한다. 고칠 것은 다음 PROMOTE에 넘긴다. | 없음 |

- 목표가 수락되면 `finish` 결과에 `libraryPromotion`(도서관봇 배정 내용)이 붙고, 비서가 공식 보고 뒤에 그대로 한 번 배정한다. 수락된 목표에는 도서관봇 배정만 새로 열 수 있고, 이 배정은 수락이나 Item 닫기를 막지 않는다. 그동안 쌓인 체크포인트도 이 배정에서 함께 정리한다.
- 공식 수락은 드물어서 닫힌 Item 기록과 체크포인트 대부분이 이 경로로는 위키에 들어가지 않는다. 그래서 런타임이 하루 한 번, 아직 맡기지 않은 보관본(영수증을 받았고 이미 보낸 보관 ID 기록에 없는 것, 최대 30개)을 도서관봇의 `도서관 위키 정리` 전용 대화에 PROMOTE로 보낸다(2026-12-13). 전용 대화가 없으면 도서관봇 Home Chat에 하루 한 번 열어 달라고 부탁한다. 새 판본이 없으면 Orca를 부르지 않고, 영수증이 늦게 도착한 보관본도 다음 정리에 들어간다. 응답을 잃은 전송은 같은 목록과 같은 요청 ID로 다시 보낸다. 중간 보관을 끄거나 도서관봇에 `library-wiki` 스킬이 없으면 보내지 않는다.
- 쓰기는 런타임 도구만 거친다. 도구는 경로가 자기 컬렉션 안인지, frontmatter와 `sources`의 판본이 이 프로젝트에서 영수증이 확인된 현재 판본인지, 요청한 `expectedSha256`이 지금 파일과 같은지 확인한 뒤 원자적으로 교체한다. 모든 쓰기는 컬렉션 `log.md`에 `YYYY-MM-DD HH:mm | promote | 요약 | 파일`로 한 줄씩 자동 기록된다.
- 도구는 `.agent-one-archive-v1/`과 다른 컬렉션에 쓸 수 없다. 노트 삭제 도구는 두지 않고 `status: superseded`로 대체한다.
- 판본이 철회되면 그 판본을 인용한 노트는 조회 결과에서 빠지고 LINT가 보고한다.

## 이후

컬렉션이 150쪽을 넘으면 컬렉션 `index.md`를 분류별 `indexes/<category>.md`로 나눈다. 원문 검색은 질의를 낱말로 나눠 모든 낱말이 있는 자료를 찾고 흔한 조사를 떼어 비교한다(2026-12-13). 의미 검색(임베딩)과 GraphRAG는 다음 중 하나가 확인되면 비교한다. 실제 질문 20건 이상에서 정답이 도서관에 있는데 낱말 검색과 위키 목차로 못 찾은 비율이 10%를 넘을 때, 또는 한 프로젝트의 원문이 1,000판을 넘어 목차를 읽는 비용이 커질 때다. 그때도 임베딩 계산은 PC에서 하고 NAS에는 결과만 둔다. 위키의 `[[링크]]`와 목차가 이미 작은 지식 그래프 역할을 하므로 별도 그래프 저장소는 만들지 않는다.

## 구현 순서

| 단계 | 내용 | 확인 |
| --- | --- | --- |
| 1 | 위키 저장 모듈(경로 검증, 버전 확인 원자 쓰기, 컬렉션 생성, 기본 `SCHEMA.md`), 도서관봇 `wiki_list`·`wiki_read`·`wiki_write` 도구 | 합성 자료로 노트 생성·갱신, 충돌 거부, 범위 밖 쓰기 거부, 철회 판본 인용 거부, 보관소 불변 |
| 2 | 목표 수락 뒤 PROMOTE 배정, PROMOTE에 붙는 주 1회 LINT | 합성 흐름에서 수락 뒤 도서관봇 배정 1회, 다른 역할 배정 거부. 실제 설치판에서 노트와 `index.md`·`log.md` 생성 확인 |
| 3 | 비서 조회 지침을 위키 우선·원문 재확인 순서로 변경 | 같은 질문에 위키 노트와 원문 링크가 함께 오는지 확인 |

2단계와 3단계는 지침과 배정 연결만 바뀌어 한 PR로 묶는다.

각 단계는 PR 하나로 내고, [작업 계획](TASKS.md)의 "개인 도서관과 모바일" 행을 같은 PR에서 고친다.
