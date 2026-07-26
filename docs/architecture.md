# 구조와 설계 결정

## 1. 큰 그림

```
Cloudflare Cron (*/20 * * * *)
        │
        ▼
  scheduler          기한이 된 채널만 고르고 lease 를 잡는다
        │
        ▼
  Queue (china-deal-jobs)
        │
        ├── fetch_channel   → source adapter → 정규화 → D1 중복 제거 → 규칙 필터
        │                                                      │
        │                                                      ▼
        ├── analyze_item    → AI 분석 → JSON 스키마 검증 → deals/post_claims 저장
        │                                                      │
        │                                                      ▼
        └── deliver_outbox  ← notification_outbox ← 알림 렌더링
                    │
                    ▼
               Telegram
```

Cron 은 **하나만** 있고 `*/20` 로 돕니다. 채널별 20/40/60분 주기는 코드가 아니라
`source_channels.poll_interval_minutes` + `next_poll_at` 이 결정합니다.
따라서 주기를 바꾸는 데 재배포가 필요 없습니다.

## 2. 파일 구성

| 경로                           | 책임                                                     |
| ------------------------------ | -------------------------------------------------------- |
| `src/index.ts`                 | Worker 진입점 (fetch / scheduled / queue)                |
| `src/env.ts`                   | 바인딩 타입과 설정 파싱 (모델·예산·타임아웃의 단일 출처) |
| `src/types.ts`                 | 도메인 타입과 어댑터 계약                                |
| `src/pipeline/scheduler.ts`    | 기한 채널 선택, lease, 실패 시 백오프·회로 차단 계획     |
| `src/pipeline/ingest.ts`       | 한 채널 수집 → 정규화 → 저장 → 분석 작업 생성            |
| `src/pipeline/analyze-item.ts` | 한 글 분석 → 알림 대기열 등록                            |
| `src/pipeline/probe.ts`        | Phase 0 접근성 진단                                      |
| `src/sources/*`                | 사이트별 어댑터 (v2ex / discourse / generic_rss)         |
| `src/rules/*`                  | 다국어 키워드 사전과 사전 필터                           |
| `src/analysis/*`               | 교체 가능한 모델 어댑터, 프롬프트, 스키마 검증           |
| `src/notify/*`                 | Telegram 렌더링·전송·Outbox                              |
| `src/db/repo.ts`               | D1 접근 (모든 SQL 이 여기 모여 있음)                     |
| `src/lib/*`                    | HTTP·XML·해시·시간·로그 유틸                             |
| `src/admin/routes.ts`          | 관리·진단 엔드포인트                                     |

## 3. 핵심 설계 결정

### 3-1. 사이트가 아니라 "게시판" 단위

`sites` 아래 `source_channels` 를 두고 수집 주기·기준·AI 전송 여부를 **채널마다** 갖게 했습니다.
같은 V2EX 라도 `优惠信息`(전용 할인)과 `推广`(홍보)은 완전히 다른 기준으로 다뤄야 하기 때문입니다.

| 채널 성격               | 주기 | 기준 점수 | 특징                                     |
| ----------------------- | ---: | --------: | ---------------------------------------- |
| 전용 할인 게시판        | 20분 |         3 | 채널 자체에 +2 가중치, 조합 요구 없음    |
| AI·클라우드 관련 게시판 | 40분 |         6 | `AI/클라우드 신호 + 혜택 신호` 조합 필수 |
| 홍보성 게시판           | 60분 |         9 | -1.5 감점, 알림에 `[홍보 가능성]`        |
| 전체 최신 안전망        | 60분 |        10 | -2 감점, 제목만 확인                     |

점수 상한(혜택 5 + 제품 4 + 긴급성 1.5 ≈ 10.5)을 기준값들과 같은 눈금에 맞춰,
채널별 기준이 실제 구분력을 갖도록 했습니다.

### 3-2. 검증 없이는 수집하지 않는다

`findDueChannels` 의 SQL 자체가 `verification_status = 'verified'` 를 요구합니다.
또 `setChannelEnabled(true)` 는 `WHERE ... AND verification_status = 'verified'` 조건이라
**검증되지 않은 채널은 켜는 것 자체가 불가능**합니다. 설정 실수로 뚫리지 않게 코드 층에서 막았습니다.

NodeSeek·HostLoc 은 `feed_url` 이 비어 있고, 담당 어댑터(`generic_rss`)는
`feed_url` 없이는 probe 도 fetch 도 거부합니다. URL 을 추측하지 않습니다.

### 3-3. 같은 글은 한 번만 저장하고 한 번만 알린다

세 겹으로 막습니다.

1. **저장**: `items.identity_key` 가 `NOT NULL UNIQUE`.
   external ID 가 있으면 `site/channel/id:123`, 없으면 정규화 URL 의 SHA-256.
   SQL 의 "NULL 은 서로 다르다" 동작에 기대지 않습니다.
2. **분석**: 새 글이거나 `content_hash` 가 실제로 바뀐 경우에만 분석 작업을 만듭니다.
3. **알림**: `notification_outbox.dedupe_key` 가 UNIQUE 이고,
   전송 직전에 `status='sending'` 으로 원자적으로 잠급니다(`claimOutbox`).
   이미 `sent` 인 행은 잠금에 실패하므로 재전송되지 않습니다.

### 3-4. 주장과 사실을 절대 섞지 않는다

| 표               | 의미                                                                          |
| ---------------- | ----------------------------------------------------------------------------- |
| `post_claims`    | 커뮤니티 글이 **주장하는** 내용. AI 가 추출.                                  |
| `verified_facts` | 공식 페이지를 **실제로 가져와 확인한** 사실. MVP 에서는 자동으로 채우지 않음. |

`deals.verification_state` 는 MVP 에서 항상 `'unverified'` 이고,
Telegram 메시지에는 예외 없이 `[커뮤니티 게시글 주장·미검증]` 이 붙습니다.

### 3-5. AI 출력을 믿지 않는다

1. JSON-only 프롬프트로 요청
2. 코드로 결정론적 복구 (fence 제거, 앞뒤 잡문 제거, 후행 쉼표 정리, 괄호 균형 맞춰 잘라내기)
3. 실패하면 **딱 1회만** 재요청
4. 그래도 실패하면 Zod 검증에서 막고 알림을 보내지 않음
5. 통과한 결과에도 코드로 강제: **원문에 없는 URL 제거**, 모호한 기한의 절대 시각 제거

`classification_confidence` 는 모델의 분류 자기평가일 뿐이며 사실 확인 점수가 아니라고
스키마 주석과 프롬프트 양쪽에 명시했습니다.

### 3-6. 한 채널의 장애가 전체를 막지 않는다

- `ingestChannel` 은 예외를 밖으로 던지지 않고 결과 객체로 돌려줍니다.
- 글 하나의 파싱 실패는 `try/catch` 로 격리되어 나머지 글이 계속 저장됩니다.
- `probeChannels` 는 채널마다 예외를 잡아 다음 채널로 넘어갑니다.
- `drainOutbox` 는 한 건의 전송 실패가 나머지 알림을 막지 않습니다.
- 403/429 가 `CIRCUIT_BREAKER_THRESHOLD` 만큼 반복되면 회로를 열고(`circuit_open_until`)
  해당 채널만 스케줄에서 빠집니다.

### 3-7. 모델을 코드에 고정하지 않는다

`AI_PROVIDER` 설정으로 세 가지를 고릅니다.

| 값                  | 동작                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `workers_ai` (기본) | Cloudflare `env.AI` 바인딩 사용. `AI_MODEL` 로 모델 교체.                                |
| `openai_compatible` | `AI_BASE_URL` + `AI_API_KEY` 로 OpenAI 호환 `/chat/completions` 호출 (Qwen/DashScope 등) |
| `none`              | AI 를 쓰지 않음. 규칙 필터만 동작.                                                       |

필요한 바인딩이나 키가 없으면 `createModelClient` 가 `null` 을 돌려주고,
파이프라인은 "AI 없이" 경로(보류 또는 제한적 폴백)로 내려갑니다.

## 4. 신뢰성 장치 요약

| 문제                 | 대응                                                                       |
| -------------------- | -------------------------------------------------------------------------- |
| cron 이 겹쳐 실행    | 채널 lease (`lease_owner` + `lease_expires_at`, 조건부 UPDATE)             |
| 큐 메시지 중복 전달  | `processed_jobs.job_key` PRIMARY KEY 로 idempotency                        |
| 일시적 네트워크 오류 | 지수 백오프 (`base * 2^(n-1)`, 최대치 제한)                                |
| 차단(403/429) 반복   | circuit breaker + `verification_status='unstable'`                         |
| 변경 없는 응답       | `ETag` / `Last-Modified` 조건부 요청 → 304 는 성공으로 처리                |
| 응답이 너무 큼       | 스트리밍으로 읽으며 `FETCH_MAX_RESPONSE_BYTES` 초과 시 중단                |
| 응답이 안 옴         | `AbortController` 타임아웃                                                 |
| SSRF                 | https 강제 + 사설망 차단 + 사이트별 호스트 허용목록 (리다이렉트 후 재검사) |
| 비용 폭주            | `MAX_AI_CALLS_PER_DAY`, `MAX_TELEGRAM_SENDS_PER_DAY`, `usage_daily` 누적   |
| 로그에 비밀값 노출   | `log()` 의 민감 키 마스킹 + `sanitizeErrorMessage()`                       |

## 5. 데이터 모델

```
sites ──< source_channels ──< source_runs
                  │
                  └──< items ──< item_versions
                         │           │
                         │           └──< analyses ──< post_claims
                         │                     │
                         │                     └──< deals
                         ├──< verified_facts        │
                         └──< notification_outbox <─┘

usage_daily      (일별 사용량)
processed_jobs   (큐 idempotency)
```

`items` 는 세 가지 상태를 분리합니다.

| 컬럼               | 의미                                                                            |
| ------------------ | ------------------------------------------------------------------------------- |
| `ingest_status`    | 수집·저장이 어떻게 됐는지 (`stored` / `updated` / `error`)                      |
| `analysis_status`  | 분석 단계 (`pending` / `skipped_by_rules` / `analyzed` / `deferred_budget` / …) |
| `lifecycle_status` | 혜택 자체의 생명주기 (`active` / `expired` / `archived`)                        |

## 6. 테스트 구성

| 파일                     | 검증 대상                                                           |
| ------------------------ | ------------------------------------------------------------------- |
| `test/rules.test.ts`     | 다국어 정규화, 조합 규칙, 채널별 기준 차이, 폴백 자격               |
| `test/adapters.test.ts`  | XML/JSON 파싱, 어댑터 계약, HTTP 안전장치, SSRF 차단                |
| `test/dedupe.test.ts`    | URL 정규화, identity_key, 버전 관리, 알림 중복 방지, 큐 idempotency |
| `test/scheduler.test.ts` | 20/40/60분 계산, due 선택, lease 경쟁, 백오프, circuit breaker      |
| `test/analysis.test.ts`  | JSON 추출·복구, 스키마 검증, 환각 URL 제거, 기한 정규화, 1회 재시도 |
| `test/notify.test.ts`    | HTML escaping, 길이 제한, 태그 균형, Outbox 재시도·재전송 방지      |
| `test/pipeline.test.ts`  | Phase 0 판정, 예산 소진 degrade, 수집→알림 전체 흐름                |

외부 사이트와 Telegram 에 **실제 요청을 보내지 않습니다**. 모든 네트워크는 `stubFetch` 로 대체됩니다.
D1 은 `@cloudflare/vitest-pool-workers` 가 띄우는 실제 Workers 런타임 위에서 동작합니다.

테스트는 `wrangler.jsonc` 의 `env.test` 환경을 씁니다. Workers AI 바인딩(`ai`)은
로컬에서 흉내낼 수 없어 원격 연결을 요구하므로 이 환경에서 일부러 제외했고,
AI 경로는 가짜 모델 클라이언트를 주입해 검증합니다.
(그래서 테스트 실행 시 `"ai" exists at the top level, but not on "env.test"` 경고가 나오는 것은 정상입니다.)
