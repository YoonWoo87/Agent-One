# 역할별 AI 공급자 호환표

Agent-One의 각 역할은 연결된 Orca 봇의 에이전트로 실행됩니다. 공급자는 Orca의 봇 설정에서 정하며, Windows 설치 프로그램은 세 공급자의 스킬과 명령 검사 훅을 모두 배치합니다. macOS에서는 훅을 `--provider=all`로 등록하고 스킬은 [macOS 운영 가이드](../operations/macos.md)에 따라 직접 배치합니다. 새 봇의 기본값은 Codex입니다.

| 역할 공급자 | Orca 에이전트 ID | 스킬 위치 | 명령 검사 훅 |
| --- | --- | --- | --- |
| GPT | `codex` | `.agents/skills` | `.codex/hooks.json` |
| Claude | `claude` | `.claude/skills` | `.claude/settings.json` |
| Gemini | `antigravity` | `.agents/skills` | `.agents/hooks.json`의 `agent-one-role-policy` |

`gemini` ID는 거부합니다. Orca 1.4.301이 Gemini CLI의 모델 지정을 지원하지 않으며(`capability_unsupported`), Google이 개인 사용자용 서비스를 Antigravity CLI로 옮겼습니다.

## 검증 상태

2026-12-11, Windows 11 x64, Node.js 26.13.0, Orca 1.4.301 기준입니다. CLI는 Codex 0.172.0, Claude Code 2.1.341, Antigravity CLI 1.5.25입니다. `PASS`는 직접 실행한 결과이고 `UNPROVEN`은 시도했으나 확인하지 못한 항목, `NOT_RUN`은 실행하지 않은 항목입니다.

| 확인 항목 | Codex | Claude | Gemini(Antigravity) |
| --- | --- | --- | --- |
| 설치기의 역할 선택, 불일치·미설치 거부(가짜 Orca) | PASS | PASS | PASS |
| 훅 설치의 기존 설정 보존과 재실행(합성 폴더) | PASS | PASS | PASS |
| 배정 시 실제 에이전트 기록(가짜 Orca) | PASS | PASS | PASS |
| 실제 CLI의 합성 스킬 발견 | PASS | PASS | PASS |
| 실제 CLI의 금지 명령 차단 | PASS, 훅 신뢰 필요 | PASS | PASS |
| 실제 CLI의 허용 명령 실행(훅 설치 상태) | NOT_RUN | NOT_RUN | PASS |
| 실제 CLI의 턴 종료(Stop) 훅 실행 | NOT_RUN | NOT_RUN | NOT_RUN |
| 실제 Orca 봇의 배정·회신·실패·재개 | NOT_RUN | NOT_RUN | NOT_RUN |
| 실제 Orca 봇의 독립 OT | NOT_RUN | NOT_RUN | NOT_RUN |
| macOS 실제 실행 | NOT_RUN | NOT_RUN | NOT_RUN |

2026-12-11 추가 확인 시도: Linux 클라우드 컨테이너에는 Claude Code 2.1.345만 있고 인증 정보가 없어 실제 모델 턴을 실행할 수 없습니다. Antigravity CLI와 Gemini CLI는 설치돼 있지 않습니다. 따라서 위 표의 `NOT_RUN` 칸은 하나도 바꾸지 않았고, 특히 Claude와 Gemini(Antigravity)의 턴 종료(Stop) 훅 실제 동작은 여전히 미검증입니다. 이 칸은 인증된 Windows 또는 Mac 환경에서 직접 실행해야 채울 수 있습니다.

## 모델과 effort

모델과 effort는 Orca의 봇 설정을 따릅니다. 배정 원장의 `profile.lock`은 요청한 값이고 `profile.observed`는 배정 직전에 Orca가 알려준 값입니다. Orca의 봇 목록은 에이전트만 제공하므로 `observed.model`과 `observed.effort`는 `null`로 남습니다. 이 값이 `null`인 배정을 특정 모델로 실행했다고 기록하지 않습니다.

## 난이도별 팀원

등록된 봇은 작업마다 모델을 바꾸지 않습니다. 대신 비서와 개발·UI/UX·퀀트 PM이 등급별 모델을 지정한 하위 에이전트를 씁니다. 배정의 `tier`는 시작 등급이며 원장에 남습니다.

| 등급 | 쓰는 경우 | Claude 기본값 | Codex 기본값 |
| --- | --- | --- | --- |
| `light` | 위치 찾기, 로그 판독, 짧은 요약 | haiku, medium | gpt-6.2-sol, low |
| `standard` | 일반 구현, 시험, 검토 | sonnet, medium | gpt-6.2-sol, medium |
| `deep` | `standard`로 풀지 못한 질문 하나 | opus, medium | gpt-6.2-astra, high |

2026-12-12에 Windows 11의 합성 폴더에서 확인한 범위입니다.

| 확인 항목 | Codex | Claude | Gemini(Antigravity) |
| --- | --- | --- | --- |
| 하위 에이전트 파일의 모델·effort 적용 | UNPROVEN, 시험 계정이 지정 모델을 지원하지 않음 | PASS | 파일을 만들지 않음 |
| 비서 본 대화의 직접 편집 거부와 하위 에이전트 허용 | 적용하지 않음 | PASS | 적용하지 않음 |
| Orca가 시작한 봇 대화의 하위 에이전트 사용 | NOT_RUN | NOT_RUN | NOT_RUN |

Codex와 Antigravity 비서의 하위 에이전트 호출은 계속 거부합니다.

## 공급자를 바꾸는 순서

1. 해당 봇의 진행 중인 배정이 끝났는지 확인합니다.
2. Orca의 봇 설정에서 에이전트를 바꿉니다. Agent-One은 이 설정을 대신 바꾸지 않습니다.
3. 새 대화에서 스킬 인식과 금지 명령 거부를 확인합니다. 이미 만든 대화는 만들 때의 에이전트를 유지합니다. 다음 배정은 공급자가 달라진 것을 확인하고 새 대화에서 앞선 배정의 인계 내용을 받아 이어갑니다.

세 공급자의 스킬과 훅이 한 번 배치된 뒤에는 에이전트를 바꿀 때 설치를 다시 실행하지 않습니다. 사용 중이 아닌 공급자의 개인 파일과 충돌하면 그 파일을 유지하고 Windows 설치 결과의 `roles[].unpreparedProviders`에 표시합니다. 개인 설정의 `roleProfiles`에 적힌 공급자는 요청값이며, Windows에서는 다음 설치 실행 때 Orca의 값으로 갱신됩니다. 두 값이 달라도 배정은 진행되고 원장에는 실제 에이전트가 남습니다. 되돌릴 때는 Orca에서 이전 에이전트를 선택합니다.
