# 역할별 AI 공급자 호환표

Agent-One의 각 역할은 연결된 Orca 봇의 에이전트로 실행됩니다. 공급자는 Orca의 봇 설정에서 정하며, 설치 프로그램은 그 선택을 확인해 스킬과 명령 검사 훅을 맞는 위치에 배치합니다. 기본값은 Codex입니다.

| 역할 공급자 | Orca 에이전트 ID | 스킬 위치 | 명령 검사 훅 |
| --- | --- | --- | --- |
| GPT | `codex` | `.agents/skills` | `.codex/hooks.json` |
| Claude | `claude` | `.claude/skills` | `.claude/settings.json` |
| Gemini | `antigravity` | `.agents/skills` | `.agents/hooks.json`의 `agent-one-role-policy` |

`gemini` ID는 거부합니다. Orca 1.4.301이 Gemini CLI의 모델 지정을 지원하지 않으며(`capability_unsupported`), Google이 개인 사용자용 서비스를 Antigravity CLI로 옮겼습니다.

## 검증 상태

2026-12-11, Windows 11 x64, Node.js 26.13.0, Orca 1.4.301 기준입니다. CLI는 Codex 0.172.0, Claude Code 2.1.177, Antigravity CLI 1.5.25입니다. `PASS`는 직접 실행한 결과이고 `UNPROVEN`은 시도했으나 확인하지 못한 항목, `NOT_RUN`은 실행하지 않은 항목입니다.

| 확인 항목 | Codex | Claude | Gemini(Antigravity) |
| --- | --- | --- | --- |
| 설치기의 역할 선택, 불일치·미설치 거부(가짜 Orca) | PASS | PASS | PASS |
| 훅 설치의 기존 설정 보존과 재실행(합성 폴더) | PASS | PASS | PASS |
| 배정 전 실제 에이전트 대조(가짜 Orca) | PASS | PASS | PASS |
| 실제 CLI의 합성 스킬 발견 | PASS | PASS | PASS |
| 실제 CLI의 금지 명령 차단 | PASS, 훅 신뢰 필요 | UNPROVEN, CLI 로그인 만료(401) | PASS |
| 실제 Orca 봇의 배정·회신·실패·재개 | NOT_RUN | NOT_RUN | NOT_RUN |
| 실제 Orca 봇의 독립 OT | NOT_RUN | NOT_RUN | NOT_RUN |
| macOS 실제 실행 | NOT_RUN | NOT_RUN | NOT_RUN |

## 모델과 effort

모델과 effort는 Orca의 봇 설정을 따릅니다. 배정 원장의 `profile.lock`은 요청한 값이고 `profile.observed`는 배정 직전에 Orca가 알려준 값입니다. Orca의 봇 목록은 에이전트만 제공하므로 `observed.model`과 `observed.effort`는 `null`로 남습니다. 이 값이 `null`인 배정을 특정 모델로 실행했다고 기록하지 않습니다.

## 공급자를 바꾸는 순서

1. 해당 봇의 진행 중인 배정이 끝났는지 확인합니다.
2. Orca의 봇 설정에서 에이전트를 바꿉니다. Agent-One은 이 설정을 대신 바꾸지 않습니다.
3. 설치 프로그램을 다시 실행합니다. 새 공급자의 스킬과 훅을 배치한 다음 개인 설정의 해당 역할 공급자를 갱신하고 모델과 effort를 `default`로 되돌립니다.
4. 새 대화에서 스킬 인식과 금지 명령 거부를 확인합니다. 이미 열려 있던 대화가 새 에이전트로 바뀌는지는 확인되지 않았습니다.

2번만 하고 3번을 하지 않으면 새 배정은 거부됩니다. 되돌릴 때는 Orca에서 이전 에이전트를 선택하고 설치 프로그램을 다시 실행합니다. 이전 공급자의 스킬과 훅 파일은 지우지 않습니다.
