# 동시 작업, 확인 예약, NAS 배포 순서

2026-12-12 사용자가 승인한 운영 기준이다.

## 확인 예약

- PM 회신은 `assignments.reconcileWakes`가, NAS 배포 결과는 `watchRegisteredItemReplies`가 확인해 원래 비서 대화를 깨운다. 모델이 직접 거는 Orca 확인 예약은 이 알림이 오지 않을 때의 안전망이다.
- 비서 작업공간의 도구 훅은 `orca automations create|edit --by`가 지금부터 2시간을 넘으면 거부한다. PM 회신 확인은 30분, 1시간, 2시간 순으로 늘리고, NAS 배포 추적은 10분 간격으로 한다. 사용자 결정 대기에는 예약을 걸지 않는다.

## 동시 실행 상한

- 모든 Claude 봇이 Claude Max 계정 하나의 한도를 나눠 쓴다. `assign_role`, `reassign_role`, `assign_rework`는 Orca가 작업 중으로 보고한 배정 대화가 3개 이상이면 새 배정을 보내지 않고 `capacity_full`을 돌려준다. `tier: deep` 배정은 동시에 1개까지 보낸다. 비서 대화는 세지 않는다.
- 보류한 배정은 `runtime_capacity_wait`에 남고, 자리가 나면 요청 순서대로 비서 대화를 한 번 깨운다. 30분 안에 다시 보내지 않으면 한 번 더 깨우고, 24시간이 지나면 지운다.
- Orca 작업 목록을 읽지 못하면 상한을 확인할 수 없으므로 배정을 막지 않는다.
- 상한 값은 `packages/runtime/work-capacity.mjs`의 `capacityLimits`에 있다. 한도 응답이 잦으면 이 값을 낮춘다.

## NAS 배포 순서

- 같은 NAS에는 프로젝트와 Item에 관계없이 배포 요청을 하나씩만 접수한다. 다른 요청이 진행 중이면 `nas_busy`, 먼저 기다린 Item이 있으면 `nas_queued`를 돌려주고 `runtime_nas_queue`에 순서를 남긴다.
- 진행 중 판단은 각 요청의 원래 등록 경로에서 상태를 다시 읽어 확인한다. 상태를 읽지 못한 요청은 마지막으로 진행 중이 확인된 뒤 2시간, 접수 응답을 받지 못한 요청은 15분 동안만 NAS를 붙잡는다.
- NAS가 비면 기다린 첫 Item의 대화를 깨운다. 깨운 Item은 30분 동안 차례를 가진다.
- 프로젝트가 다른 NAS를 쓰면 `nas-deployment.json`의 해당 프로젝트에 `"nas": "<이름>"`을 넣는다. 없으면 모두 같은 NAS로 본다.

## 봇 분리 결정

- 배포 전용 봇은 두지 않는다. 배포 접수와 순서는 위 런타임 규칙이 맡는다.
- 릴리스 PM 봇은 Orca에 두지 않는다. PR, CI, 병합, 서명, 설치와 상대 OS 판 확인은 스크립트와 Agent-One 관리 프로젝트가 맡고, 사람의 판단이 필요한 리뷰·병합 승인·서명만 사용자 승인으로 진행한다.
