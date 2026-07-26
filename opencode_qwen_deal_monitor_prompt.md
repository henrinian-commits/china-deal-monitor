# OpenCode 구현 프롬프트

아래 요구사항을 바탕으로 커뮤니티의 AI·클라우드 무료 혜택, 할인, 크레딧, 가격 오류 정보를 찾아 Telegram으로 알려주는 시스템을 구현하라.

너는 OpenCode에서 동작하는 시니어 TypeScript/Cloudflare 엔지니어다. 현재 저장소를 직접 조사하고, 계획만 제시하지 말고 안전하게 구현·테스트·문서화까지 완료하라. 다만 실제 Cloudflare 리소스 생성, 배포, 외부 메시지 전송은 현재 세션에서 명시적으로 허용된 경우에만 수행한다.

## 0. 작업 원칙

1. 가장 먼저 `AGENTS.md`, `README`, 설계 문서, `package.json`, Wrangler 설정, 마이그레이션, 기존 소스와 테스트, `git status`를 확인하라.
2. 기존 프로젝트가 있으면 현재 구조·패키지 관리자·코딩 규칙을 우선한다. 빈 저장소라면 TypeScript 기반 Cloudflare Workers 프로젝트를 최소 구성으로 만든다.
3. 사용자의 기존 변경사항을 덮어쓰거나 되돌리지 않는다. 관련 없는 파일은 수정하지 않는다.
4. 공식 API, RSS, 공개 피드를 우선 사용한다. 로그인 우회, CAPTCHA/Cloudflare Challenge 우회, 프록시 회전, 브라우저 지문 위장, 과도한 크롤링은 구현하지 않는다.
5. 사이트 URL, 카테고리 ID, RSS 경로, API 응답 구조를 추측하지 않는다. 실제 Worker 환경에서 검증된 것만 활성화한다. 검증하지 못한 소스는 구현 가능한 어댑터 경계와 설정만 만들고 기본 비활성화 상태로 둔다.
6. OpenCode에서 코드를 작성하는 모델과 서비스 런타임의 분류·번역 모델은 별개다. 런타임 모델 이름은 `AI_MODEL` 설정으로 교체할 수 있게 하고 코드에 고정하지 않는다.
7. 현재 Cloudflare SDK와 플랫폼 규칙은 공식 문서를 확인해 사용한다. 기억에 의존해 패키지 버전, 모델 ID, 무료 한도, API 형식을 단정하지 않는다.
8. 먼저 짧은 실행 계획을 제시한 뒤 곧바로 작업하라. 자격증명이나 배포 권한이 없어도 로컬 구현·테스트·문서화는 계속 진행한다. 명백한 차단 사유가 아니면 중간 확인 질문으로 멈추지 않는다.

## 1. 목표와 범위

Cloudflare Workers를 중심으로 다음 파이프라인의 안정형 MVP를 만든다.

`20분 Cron → 기한이 된 게시판/노드 선택 → 공개 피드/API 수집 → D1 정확 중복 제거 → Queue → 규칙 기반 사전 필터 → 선택적 AI 분석 → JSON 검증 → 알림 Outbox → Telegram`

핵심 목표:

- 사이트 전체를 하나의 소스로 보지 않고 `사이트 → 게시판·노드·태그·피드` 계층으로 관리한다.
- 전용 할인 게시판은 넓게 수집하고, 관련 게시판은 조합 키워드가 맞을 때만 AI에 보낸다.
- 전체 최신 글은 놓침 방지용 안전망으로만 낮은 빈도와 높은 기준으로 검사한다.
- 같은 글은 재실행·재시도되어도 한 번만 저장하고 한 번만 알린다.
- 커뮤니티 글의 주장은 사실로 확정하지 않는다.
- 한 사이트 장애가 다른 사이트의 수집·분석·알림을 막지 않게 한다.

이번 MVP에 포함:

- Cloudflare Workers + TypeScript
- D1
- Cloudflare Queues
- Workers AI 또는 호환 가능한 추상화 계층
- Telegram Bot 알림
- 게시판 단위 소스 설정
- Phase 0 접근성 진단 기능
- 정확 중복 제거와 게시물 버전 보존
- 규칙 필터와 AI JSON 검증
- 알림 Outbox, 재시도, 오류·사용량 지표
- 테스트, 마이그레이션, 배포·운영 문서

이번 MVP에서 제외하고 백로그에 기록:

- 쓰기 가능한 관리 화면
- 댓글 수집
- 로그인 필요 페이지
- 차단 우회
- 임베딩 기반 의미 중복 제거
- 여러 글을 하나의 사건으로 묶는 자동 군집화
- 임의 웹 전체를 대상으로 한 사실 검증
- 가격·마감의 장기 변경 추적
- 외부 서버/브라우저 수집기

읽기 전용 상태 화면도 핵심 파이프라인과 테스트가 끝난 뒤에만 추가한다. 기존 저장소에 이미 관리 화면이 있다면 사이트 단위가 아닌 게시판 단위 모델로 맞추되, MVP 완료를 방해할 정도로 확장하지 않는다.

## 2. 수집 주기

5분 수집은 사용하지 않는다. 하나의 Cloudflare Cron을 `*/20 * * * *`로 실행하고, 각 채널의 `next_poll_at`을 보고 기한이 된 채널만 처리한다.

- 우선순위 1, 전용 할인 게시판: 20분
- 우선순위 2, AI·클라우드 관련 게시판: 40분
- 우선순위 3, 홍보성·잡음이 많은 게시판: 60분
- 전체 최신 글 안전망: 60분

모든 주기는 데이터 또는 환경 설정으로 변경 가능해야 한다. 중복 실행을 막기 위해 채널별 lease 또는 원자적 상태 갱신을 사용하고, 실패 시 무한 재시도 대신 지수 백오프와 최대 지연을 둔다. `ETag`와 `Last-Modified`를 제공하는 소스에는 조건부 요청을 사용한다.

초기 채널 후보는 아래와 같다. 정확한 slug, ID, URL은 Phase 0에서 확인하기 전까지 추측하지 말라.

| 사이트   | 채널                                           |  우선순위 |    주기 | 필터 성격                 | 초기 상태                   |
| -------- | ---------------------------------------------- | --------: | ------: | ------------------------- | --------------------------- |
| V2EX     | 优惠信息                                       |         1 |    20분 | 낮은 기준                 | Phase 0 통과 시 최초 활성화 |
| V2EX     | OpenAI, Claude, Local LLM, Cursor, API, 云计算 |         2 |    40분 | AI/클라우드+혜택 조합     | 검증 후 개별 활성화         |
| V2EX     | 推广                                           |         3 |    60분 | 매우 높은 기준, 홍보 표시 | 검증 후 활성화              |
| V2EX     | 전체 최신 글                                   |    안전망 |    60분 | 제목만, 높은 기준         | 검증 후 활성화              |
| LINUX DO | 福利羊毛                                       |         1 |    20분 | 낮은 기준                 | Worker 접근성 검증 후       |
| LINUX DO | 前沿快讯, 资源荟萃                             |         2 |    40분 | 조합 키워드               | 검증 후                     |
| LINUX DO | 开发调优                                       |         3 |    60분 | AI+무료/할인 조합         | 검증 후                     |
| LINUX DO | 전체 최신 글                                   |    안전망 |    60분 | 제목만, 높은 기준         | 검증 후                     |
| NodeSeek | 情报                                           |         1 |    20분 | 낮은 기준                 | 기본 비활성, 검증 필요      |
| NodeSeek | 技术, Dev                                      |         2 |    40분 | 조합 키워드               | 기본 비활성                 |
| NodeSeek | 推广, 日常                                     |         3 |    60분 | 매우 높은 기준            | 기본 비활성                 |
| NodeSeek | 공식 공개 Telegram 동기화 피드                 | 대체 경로 | 20~60분 | 중복 제거 후 동일 규칙    | 합법적·안정적 접근 확인 후  |
| HostLoc  | Offers专区                                     |         1 |    20분 | 낮은 기준                 | 기본 비활성, 검증 필요      |
| HostLoc  | 美国VPS综合讨论                                |         2 |    40분 | 조합 키워드               | 기본 비활성                 |
| HostLoc  | 전체 최신 글                                   |    안전망 |    60분 | 제목만, 높은 기준         | 기본 비활성                 |

V2EX를 첫 번째 수직 MVP 후보로 사용하되, 실제 Worker 접근성 검증 결과가 더 나쁜 경우 가장 안정적인 한 소스로 교체할 수 있게 한다. NodeSeek와 HostLoc은 성공적인 Phase 0 결과 없이는 활성화하지 않는다.

## 3. 권장 구조

저장소의 기존 구조가 없다면 다음 책임 경계를 참고하되, 파일명 자체보다 의존성 분리와 테스트 가능성을 우선한다.

- Worker 진입점: HTTP, scheduled, queue handler
- scheduler: `next_poll_at`이 지난 채널 선택 및 fetch job 발행
- source adapters: 사이트별 probe/fetch/normalize
- rules: 다국어 키워드 정규화, 조합 규칙, 점수 계산
- persistence: D1 repository와 트랜잭션
- analysis: 런타임 AI 호출, 사용량 예산, JSON 검증·1회 복구
- notifications: Telegram 렌더링, Outbox 전송
- observability: source run, latency, HTTP status, parser result, AI/알림 사용량

사이트별 조건문을 핵심 로직에 퍼뜨리지 말고 아래와 비슷한 계약을 둔다.

```ts
type ProbeResult = {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  contentType: string | null;
  responseBytes: number | null;
  parserOk: boolean;
  etag: string | null;
  lastModified: string | null;
  errorCode: string | null;
};

interface SourceAdapter {
  probe(channel: SourceChannel, ctx: FetchContext): Promise<ProbeResult>;
  fetch(channel: SourceChannel, cursor: SourceCursor | null, ctx: FetchContext): Promise<FetchResult>;
}
```

각 네트워크 요청에는 명시적 timeout, 최대 응답 크기, 정직한 User-Agent, 상태 코드 처리, 파서 오류 격리를 적용한다. 한 번의 큐 메시지는 가능한 한 하나의 채널 또는 작은 작업 하나만 담당하게 한다.

## 4. Phase 0: 실제 Worker 접근성 검증

구현의 첫 단계로 진단 모드와 문서를 만든다. 로컬 `curl` 성공만으로 소스를 활성화하지 않는다. 배포된 Worker에서 후보 공개 API/RSS/피드를 확인할 수 있어야 한다.

각 소스·채널마다 다음을 기록한다.

- HTTP 상태와 redirect
- 응답 시간
- Content-Type과 응답 크기
- 403, 429, 5xx
- 파싱 성공 여부와 항목 수
- `ETag`, `Last-Modified`
- 오류 코드와 연속 실패 횟수
- 마지막 성공·실패 시각

`source_channels.verification_status`는 최소 `unverified`, `probing`, `verified`, `blocked`, `unstable`, `disabled`를 지원한다. 미검증·차단·불안정 채널은 scheduler가 자동 수집하지 않는다.

진단 엔드포인트는 무단 공개하지 않는다. 기존 인증 구조가 없으면 운영 환경에서는 비활성화하거나 별도 secret을 요구한다. 진단이 사이트에 부하를 주지 않도록 한 번에 제한된 요청만 수행한다.

문서에 권장 판정 기준을 제시하되 하드코딩된 절대 진리로 만들지 않는다.

- 일정 기간 수집 성공률 약 98% 이상
- 파싱 성공률 약 99% 이상
- 지속적인 403/429 없음
- 응답 크기와 CPU 사용량이 운영 한도 내

실제 배포 검증을 수행할 권한이나 자격증명이 없다면, 코드와 실행 절차를 완성하고 결과를 `미검증`으로 명확히 남긴다. 검증한 척하지 않는다.

## 5. 데이터 모델

D1 마이그레이션을 작성하라. 정확한 명칭은 저장소 규칙에 맞출 수 있지만 다음 의미는 보존한다.

### `sites`

- 사이트 식별자, 표시 이름
- base URL
- 활성화 여부
- 정책/메모

### `source_channels`

- `site_id`
- 채널명, 외부 slug/ID, 검증된 feed/API URL
- `channel_type`: category, node, tag, feed, latest, telegram 등
- `priority`
- `poll_interval_minutes`
- `prefilter_threshold`
- `send_to_ai`
- `is_promotional`
- `is_safety_net`
- `enabled`
- `verification_status`
- `last_polled_at`, `next_poll_at`
- cursor, `etag`, `last_modified`
- 연속 실패 수, 마지막 오류
- lease 관련 필드

### `source_runs`

- 채널과 실행 ID
- 시작·종료 시각
- HTTP 상태, latency, bytes, item count
- parser 성공 여부
- enqueue/store 수
- 오류 코드와 안전하게 정리한 오류 메시지

### `items`

- 내부 ID
- `source_channel_id`
- `external_id`
- `canonical_url`
- `identity_key TEXT NOT NULL UNIQUE`
- 원문 제목, 작성자, 게시 시각, 최초/최근 발견 시각
- 현재 content hash
- `ingest_status`, `analysis_status`, `lifecycle_status`를 분리

`identity_key`는 external ID가 있으면 안정적인 `site/channel/external_id`, 없으면 정규화 canonical URL의 hash로 만든다. SQL의 NULL unique 동작에 기대지 않는다.

### `item_versions`

- item ID
- version 번호 또는 고유 ID
- title/body/excerpt 원문
- content hash
- fetched_at

본문이 바뀐 경우에만 새 버전을 저장한다. 원문 전체 저장이 불필요하거나 정책상 부적절한 소스는 제목·짧은 excerpt·hash만 보존할 수 있게 한다.

### `analyses`

- 분석 고유 ID
- item/version ID
- model ID
- prompt/schema version
- raw model output
- validated JSON
- rule score
- 입력/출력 토큰 또는 사용량 추정치
- 생성 시각, 오류 상태

`item_id`를 primary key로 삼지 말고 재분석 이력을 남긴다.

### 주장과 검증

커뮤니티 글에서 추출한 내용은 `post_claims`로 저장한다. 별도의 공식 페이지를 실제로 가져와 근거를 확인한 경우에만 `verified_facts` 또는 동등한 구조를 사용한다. MVP에서는 임의의 공식 페이지 검증을 자동화하지 않아도 되며, 검증하지 않은 값을 `confirmed` 또는 `verified`라고 표시하지 않는다.

기한은 다음을 함께 보존한다.

- `deadline_text`
- `deadline_at`
- `deadline_timezone`
- `deadline_precision`

“오늘까지”, “月底”처럼 모호하거나 상대적인 문구는 원문을 보존하고 확실할 때만 절대 시각으로 정규화한다.

### `notification_outbox`

- 알림 고유 키
- item/analysis ID
- 목적지
- payload
- 상태, attempt 수
- `next_attempt_at`
- sent_at, 마지막 오류

동일 item/version/채널에 대한 성공 알림은 unique key로 한 번만 전송한다. DB 저장과 Outbox 생성을 가능한 한 같은 트랜잭션 경계에서 처리한다.

### `usage_daily`

- 날짜
- AI 호출 수
- 입력/출력 토큰 또는 추정 사용량
- Telegram 전송 수
- source fetch 수

## 6. 규칙 기반 사전 필터

모든 글을 AI로 보내지 않는다. Unicode 정규화, 대소문자 정리, 중국어·영어·한국어 키워드 사전을 적용한다.

긍정 신호 예:

- 무료/증정: 免费, 白嫖, 羊毛, 赠送, 送, free, giveaway
- 할인/프로모션: 优惠, 折扣, 促销, coupon, discount, promo
- 크레딧/API: API, token, tokens, credits, 额度, key
- AI 제품: OpenAI, ChatGPT, Claude, Anthropic, Qwen, Gemini, Cursor, Local LLM
- 클라우드: VPS, server, cloud, AWS, Azure, GCP, Cloudflare
- 긴급성: 限时, 截止, today, ends, bug price

부정·위험 신호 예:

- 계정 거래, 공유 계정, 불법 키, 크랙, 우회 결제, 자격 요건 위반
- 단순 질문, 후기, 일반 뉴스인데 실질 혜택이 없는 글
- 추천인·대행·판매자 홍보만 있고 검증 가능한 혜택 조건이 없는 글

전용 할인 채널은 채널 자체에 가중치를 주어 낮은 threshold를 사용한다. 관련 채널은 `AI/클라우드 신호 + 무료/할인/크레딧 신호` 조합이 있어야 한다. 홍보 채널과 전체 최신 글 안전망은 더 높은 threshold를 적용한다.

규칙 결과에는 최소 `score`, `matched_positive`, `matched_negative`, `reason`, `should_analyze`를 남겨 디버깅 가능하게 한다.

## 7. AI 분석

규칙을 통과한 항목만 분석한다. 런타임 모델은 환경 설정으로 교체 가능해야 하며, 모델이 JSON mode를 완전히 보장한다고 가정하지 않는다.

필수 처리:

1. 명확한 JSON-only 프롬프트
2. Zod 또는 JSON Schema 검증
3. 코드로 가능한 fence 제거·공백 정리 같은 결정론적 복구
4. 실패 시 최대 1회만 JSON 복구 요청
5. 계속 실패하면 높은 규칙 점수의 긴급 항목만 제한된 원문 폴백, 나머지는 보류

분석 스키마는 대략 다음 의미를 포함한다.

```json
{
  "schema_version": "1",
  "relevant": true,
  "category": "free_credit|discount|free_trial|giveaway|price_bug|other",
  "title_ko": "string",
  "summary_ko": "string",
  "post_claims": [
    {
      "claim": "string",
      "value": "string|null",
      "evidence_text": "원문에서 확인 가능한 짧은 근거|null"
    }
  ],
  "eligibility": ["string"],
  "risks": ["string"],
  "is_promotional": false,
  "deadline": {
    "text": "string|null",
    "at": "ISO-8601|null",
    "timezone": "string|null",
    "precision": "exact|date|relative|unknown"
  },
  "official_url_candidates": ["https://..."],
  "classification_confidence": 0.0
}
```

`classification_confidence`는 모델의 분류 자기평가일 뿐 사실 확인 점수가 아니다. AI가 새 URL을 지어내지 못하게 하고, 원문에 실제로 있던 URL만 후보로 허용한다. 별도 공식 검증이 없으면 Telegram에서 “공식 확인 완료”라고 쓰지 않는다.

기본 예산 guard를 둔다.

- `MAX_AI_CALLS_PER_DAY=50`
- `MAX_AI_BUDGET_PER_DAY` 또는 모델별 추정 사용량 한도
- 본문 최대 길이
- 분석 timeout

실제 한도와 가격은 설정 및 문서에서 갱신 가능하게 하고, 코드에 오래된 가격표를 박아 넣지 않는다. 예산이 소진되면 높은 규칙 점수 항목의 제한적 원문 알림과 일일 요약으로 degrade한다.

## 8. Telegram 알림

알림은 한국어로 짧고 검증 상태가 명확해야 한다.

포함할 내용:

- 혜택 제목
- 사이트와 게시판/노드
- 혜택 유형
- 게시글이 주장하는 금액·수량·조건
- 기한 원문과 확실한 경우 정규화 시각
- 위험 신호
- 원문 링크
- 원문에 포함된 공식 링크 후보
- 홍보성 채널이면 눈에 띄는 `[홍보 가능성]` 표시
- 검증하지 않은 내용이면 `[커뮤니티 게시글 주장·미검증]` 표시

Telegram Markdown/HTML escaping과 메시지 길이 제한을 안전하게 처리한다. 테스트와 로컬 개발에서는 실제 Telegram 전송을 하지 않는 dry-run/mocked transport를 제공한다. 토큰과 chat ID는 secret으로만 주입하고 로그에 남기지 않는다.

AI 장애 시 후보 원문 전체를 무차별 전송하지 않는다. 높은 규칙 점수 또는 긴급성 조건을 만족하는 소수만 폴백 알림으로 보내고 나머지는 DB에 보류한다.

## 9. 신뢰성·보안·운영

- Queue message는 idempotent하게 처리한다.
- 네트워크 오류는 재시도 가능/불가능 오류로 구분한다.
- 403/429가 반복되면 해당 채널 circuit breaker를 열고 자동 비활성 또는 긴 backoff를 적용한다.
- 본문, URL, 모델 출력은 신뢰할 수 없는 입력이다. SQL parameter binding, URL scheme/host 검증, 출력 escaping을 적용한다.
- SSRF를 막기 위해 source URL은 검증된 설정에서만 가져오고, AI가 제시한 URL을 자동 fetch하지 않는다.
- secret, token, 개인 식별 정보, 전체 응답 body를 로그에 남기지 않는다.
- 오류 메시지는 운영에 필요한 범위로 정리하고 민감한 header를 제거한다.
- `/health`는 secret 없이도 민감한 내부 정보를 노출하지 않는 최소 상태만 반환한다.
- 관리·진단 endpoint는 인증 또는 환경별 비활성화를 적용한다.
- D1 보존 정책을 문서화하고 오래된 run/raw payload를 정리할 수 있는 cleanup job을 둔다.

## 10. 테스트

외부 사이트와 Telegram에 실제 요청하지 않는 결정론적 테스트를 작성한다.

필수 테스트:

- 20/40/60분 `next_poll_at` 계산과 due channel 선택
- concurrent scheduler에서 lease 중복 획득 방지
- V2EX 등 구현된 어댑터의 fixture 파싱
- 중국어·영어·한국어 키워드 정규화 및 조합 점수
- 전용/관련/홍보/안전망 채널별 threshold 차이
- external ID와 canonical URL 기반 `identity_key`
- 동일 글 재수집 시 중복 insert·중복 알림 방지
- 내용 변경 시 `item_versions` 추가
- AI의 정상 JSON, fenced JSON, 잘못된 JSON, 1회 복구, 최종 실패
- 모델이 원문에 없는 URL을 내놓았을 때 제거
- 모호한 기한 처리
- Outbox retry와 성공 후 재전송 방지
- Telegram escaping과 최대 길이
- 403/429 circuit breaker
- 일일 AI 예산 소진 시 degrade 동작

가능하면 unit test와 Worker 통합 test를 분리한다. 기존 도구가 없다면 현재 Cloudflare Workers와 호환되는 테스트 도구를 공식 문서에 맞춰 선택한다. `lint`, `typecheck`, `test`, `build` 명령을 제공하고 모두 실행한다.

## 11. 산출물

구현 후 최소 다음을 남긴다.

- 실행 가능한 Worker 소스
- D1 마이그레이션과 seed/config 예시
- Wrangler 설정 예시 또는 기존 설정 수정
- `.dev.vars.example` 또는 동등한 secret 목록
- 테스트와 작은 fixture
- `README.md`
- `docs/architecture.md`
- `docs/source-verification.md`
- `docs/operations.md`
- `docs/backlog.md`

문서에 포함할 내용:

- 로컬 실행과 테스트
- D1/Queue/AI binding 준비
- secret 설정
- Phase 0 probe 배포·실행 방법
- 검증된 채널을 활성화하는 방법
- Telegram dry-run 후 실제 전송 전환 방법
- 장애·재시도·회로 차단 상태 확인
- AI 예산 변경 방법
- 롤백 방법
- 아직 검증하지 못한 소스와 이유

## 12. 구현 순서와 통과 조건

다음 순서를 지키고, 앞 단계가 동작하지 않는데 뒤 기능을 먼저 크게 만들지 않는다.

### A. 저장소 조사와 설계 정합성

- 기존 구조와 변경사항 확인
- 구현 계획과 변경 파일 범위 제시
- 공식 문서로 SDK/바인딩 형식 확인

### B. Phase 0 기반

- 사이트·채널 데이터 모델
- adapter interface
- probe와 source run 기록
- 미검증 소스 기본 비활성

### C. 한 소스 수직 MVP

- 가능하면 V2EX의 검증된 공개 API/피드 한 채널
- 20분 scheduler
- fetch → normalize → D1 dedupe
- 규칙 필터
- dry-run Telegram

### D. 신뢰성 보강

- Queue
- lease, retry, backoff, circuit breaker
- item version
- Outbox idempotency
- 사용량·오류 지표

### E. AI 분석

- 설정 가능한 모델 adapter
- JSON schema 검증과 1회 복구
- 예산 guard
- 검증 상태가 분명한 Telegram 메시지

### F. 소스 확대 준비

- LINUX DO adapter를 Phase 0 검증 가능 상태로 추가
- NodeSeek/HostLoc은 검증 전 비활성
- 전체 최신 글 안전망은 60분·제목 중심·높은 threshold

### G. 검증과 문서화

- formatter/lint/typecheck/test/build 실행
- 가능한 범위에서 로컬 Worker smoke test
- 실패 항목 수정 후 재실행
- 배포하지 않았다면 정확한 배포 절차 제공

완료 조건:

- 동일 fixture를 여러 번 처리해도 item과 Telegram 알림이 중복되지 않는다.
- 한 채널이 403/429/파서 오류여도 다른 채널 작업은 계속된다.
- AI가 깨진 JSON 또는 환각 URL을 반환해도 안전하게 실패한다.
- 5분 주기 설정이 남아 있지 않고 기본 스케줄이 20/40/60분 정책을 따른다.
- NodeSeek/HostLoc이 검증 없이 활성화되어 있지 않다.
- 커뮤니티 주장과 공식 검증 사실이 UI·DB·알림에서 혼동되지 않는다.
- 테스트와 문서가 실제 코드와 일치한다.

## 13. 최종 보고 형식

작업을 마치면 다음 순서로 간결하게 보고하라.

1. 구현한 기능
2. 핵심 설계 결정
3. 변경한 주요 파일
4. 실행한 검증 명령과 결과
5. 실제 Worker에서 검증된 소스와 미검증 소스
6. 배포 전 사용자가 설정해야 할 secret/binding
7. 남은 위험과 다음 한 단계

성공하지 않은 테스트, 접근성 검증, 배포를 성공했다고 표현하지 않는다. 임시 stub이나 TODO가 있으면 정확히 밝힌다.
