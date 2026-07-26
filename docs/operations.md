# 배포와 운영

비개발자도 그대로 따라할 수 있게 명령어와 화면 순서를 적었습니다.
`<...>` 부분만 본인 값으로 바꾸면 됩니다.

---

## 1. Telegram 봇 만들기

먼저 이것부터 하면 나머지가 편합니다. 5분이면 됩니다.

### 1-1. 봇 만들기

1. Telegram 앱에서 검색창에 **`@BotFather`** 를 입력하고, 이름 옆에 파란 체크가 있는 계정을 엽니다.
2. `/newbot` 이라고 보냅니다.
3. 봇의 표시 이름을 물어봅니다 → 아무거나 (예: `내 혜택 알리미`)
4. 봇의 아이디를 물어봅니다 → **반드시 `bot` 으로 끝나야 합니다** (예: `my_deal_alert_bot`)
5. 성공하면 이런 메시지가 옵니다:

   ```
   Use this token to access the HTTP API:
   123456789:AAExampleTokenStringHere
   ```

   이 **긴 문자열이 `TELEGRAM_BOT_TOKEN`** 입니다. 남에게 보여주지 마세요.
   이 토큰을 아는 사람은 누구나 봇을 조종할 수 있습니다.

### 1-2. 알림 받을 곳의 ID 알아내기

**개인 채팅으로 받고 싶다면:**

1. 방금 만든 봇을 검색해서 대화방을 엽니다.
2. 아무 메시지나 하나 보냅니다 (예: `안녕`). — **이걸 안 하면 봇이 나에게 말을 걸 수 없습니다.**
3. 웹 브라우저 주소창에 아래를 입력합니다 (`<토큰>` 자리에 1-1 의 토큰을 넣으세요):

   ```
   https://api.telegram.org/bot<토큰>/getUpdates
   ```

4. 나오는 글자 중 `"chat":{"id":123456789` 부분의 숫자가 **`TELEGRAM_CHAT_ID`** 입니다.

**채널로 받고 싶다면:**

1. Telegram 채널을 만들고, 봇을 **관리자로** 추가합니다.
2. 채널에 아무 글이나 하나 올립니다.
3. 위와 같은 `getUpdates` 주소를 엽니다.
4. `-100` 으로 시작하는 숫자가 채널 ID 입니다 (마이너스 기호까지 포함).

### 1-3. 잘 되는지 확인

```
https://api.telegram.org/bot<토큰>/sendMessage?chat_id=<CHAT_ID>&text=테스트
```

이 주소를 브라우저에서 열었을 때 Telegram 에 "테스트" 가 오면 성공입니다.

### 1-4. ⚠️ 봇을 만든 것만으로는 알림이 오지 않습니다

봇을 만들었다고 봇이 저절로 이 시스템과 연결되지는 않습니다.
**아래 3단계를 더 해야** 실제로 알림이 옵니다. 5분이면 끝납니다.

**① 토큰과 대화방 ID 를 Cloudflare 에 넣기** (터미널에서, `China_bot` 폴더 안에서)

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
# → 1-1 에서 받은 긴 문자열을 붙여넣고 Enter

npx wrangler secret put TELEGRAM_CHAT_ID
# → 1-2 에서 찾은 숫자를 붙여넣고 Enter
```

**② 실제 전송 켜기**

`wrangler.jsonc` 파일을 열고 이 줄을 찾아서

```jsonc
"TELEGRAM_MODE": "dry_run",
```

이렇게 바꿉니다.

```jsonc
"TELEGRAM_MODE": "live",
```

**③ 다시 배포**

```bash
npm run deploy
```

**확인**: 아래를 실행해서 `"telegram_mode": "live"` 가 나오면 성공입니다.

```bash
curl -s https://china-deal-monitor.egtytb00.workers.dev/health
```

아직 `dry_run` 이라고 나오면 ① 에서 토큰이나 대화방 ID 가 제대로 안 들어간 것입니다.
(둘 중 하나라도 없으면 시스템이 안전하게 dry-run 으로 되돌립니다)

이 3단계를 마치면 **그때부터는 정말로 기다리기만 하면 됩니다.**

---

## 2. Cloudflare 에 올리기 (이미 완료됨)

> 아래 2장 전체는 **이미 끝나 있습니다.** 다른 계정에 새로 올릴 때만 필요합니다.
> 지금은 건너뛰고 3장으로 가세요.

### 2-1. 로그인

```bash
cd China_bot
npx wrangler login
```

브라우저가 열립니다. Cloudflare 계정으로 로그인하고 권한을 허용하세요.
계정이 없으면 무료로 만들 수 있습니다 (신용카드 불필요).

확인:

```bash
npx wrangler whoami
```

### 2-2. 데이터베이스 만들기

```bash
npx wrangler d1 create china-deal-monitor
```

출력에 이런 내용이 나옵니다:

```
database_id = "abcd1234-5678-..."
```

이 **id 를 복사**해서 `wrangler.jsonc` 의 `d1_databases` → `database_id` 값을 바꾸세요.
설정은 파일 위쪽 한 곳에만 있습니다 (같은 값을 두 곳에 적는 구조가 아닙니다).

### 2-3. 작업 대기열 만들기

```bash
npx wrangler queues create china-deal-jobs
npx wrangler queues create china-deal-jobs-dlq
```

> Queues 는 무료 플랜에서 하루 1만 건까지 포함됩니다. 이 봇의 사용량은 그보다 훨씬 적습니다.

### 2-4. 표 만들고 게시판 목록 넣기

```bash
npm run db:migrate:remote   # 표(테이블) 생성
npm run db:seed:remote      # 게시판 목록 (전부 꺼진 상태로 들어감)
```

확인:

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT slug, enabled, verification_status FROM source_channels LIMIT 5"
```

전부 `enabled=0`, `verification_status='unverified'` 여야 정상입니다.

### 2-5. 비밀값 넣기

```bash
# 관리 기능을 쓰기 위한 비밀번호 (필수)
openssl rand -hex 32        # 이 결과를 복사해 두세요
npx wrangler secret put ADMIN_TOKEN
# → 붙여넣고 Enter

# Telegram (1장에서 만들었다면)
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID

# 외부 Qwen API 를 쓸 때만
npx wrangler secret put AI_API_KEY
```

비밀값은 코드나 git 에 절대 들어가지 않습니다.

### 2-6. 배포

```bash
npm run deploy
```

성공하면 주소가 나옵니다: `https://china-deal-monitor.<계정이름>.workers.dev`

확인:

```bash
curl https://<워커주소>/health
```

```json
{ "status": "ok", "environment": "development", "telegram_mode": "dry_run", "time": "..." }
```

---

## 3. 배포 후 첫 설정

### 3-1. 접속 진단 (필수)

```bash
export WORKER=https://<워커주소>
export TOKEN=<ADMIN_TOKEN>

curl -X POST $WORKER/admin/probe \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"site":"v2ex","limit":3}'
```

결과 해석은 **[source-verification.md](source-verification.md)** 를 보세요.

### 3-2. 통과한 게시판 켜기

```bash
curl $WORKER/admin/channels -H "Authorization: Bearer $TOKEN"   # id 확인

curl -X POST $WORKER/admin/channels/enable \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"channel_ids":[1],"enabled":true}'
```

한 번에 다 켜지 마세요. **전용 할인 게시판 하나부터** 시작하는 것을 권합니다.

### 3-3. 즉시 한 번 돌려 보기

20분을 기다릴 필요 없이:

```bash
curl -X POST $WORKER/admin/run -H "Authorization: Bearer $TOKEN"
curl $WORKER/admin/status -H "Authorization: Bearer $TOKEN"
```

### 3-4. dry-run 결과 확인

실제 전송은 아직 안 하지만, **보낼 뻔한 내용**은 DB 에 남습니다.

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT status, kind, substr(payload,1,300) FROM notification_outbox ORDER BY id DESC LIMIT 5"
```

이 내용이 마음에 들면 실제 전송으로 넘어갑니다.

### 3-5. 실제 전송 켜기

`wrangler.jsonc` 의 `vars` 에서 `"TELEGRAM_MODE": "dry_run"` 을 `"live"` 로 바꾸고 다시 배포:

```bash
npm run deploy
curl $WORKER/health   # telegram_mode 가 "live" 인지 확인
```

> `TELEGRAM_MODE=live` 로 바꿔도 **토큰이나 chat id 가 없으면 자동으로 dry-run 으로 내려갑니다.**
> `/health` 가 계속 `dry_run` 이면 secret 이 안 들어간 것입니다.

**되돌리려면** `"dry_run"` 으로 바꾸고 다시 배포하면 됩니다.

---

## 4. 평소 운영

### 상태 보기

```bash
curl $WORKER/admin/status -H "Authorization: Bearer $TOKEN"
```

```json
{
  "telegram_mode": "dry_run",
  "ai_provider": "workers_ai",
  "ai_model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "budgets": { "max_ai_calls_per_day": 50, "max_telegram_sends_per_day": 100 },
  "usage_today": { "ai_calls": 12, "telegram_sends": 3, "source_fetches": 40 },
  "channels": { "total": 22, "enabled": 1, "verified": 1, "blocked": 0, "circuit_open": [] },
  "outbox_pending": 0
}
```

### 실시간 로그

```bash
npx wrangler tail
```

### 자주 쓰는 조회

```bash
# 최근 수집 실패
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT c.slug, r.started_at, r.http_status, r.error_code, r.error_message
     FROM source_runs r JOIN source_channels c ON c.id=r.source_channel_id
    WHERE r.error_code IS NOT NULL ORDER BY r.started_at DESC LIMIT 10"

# 회로가 열린 채널
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT slug, consecutive_failures, last_error_code, circuit_open_until
     FROM source_channels WHERE circuit_open_until > datetime('now')"

# 밀린 알림
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT id, status, attempts, next_attempt_at, last_error
     FROM notification_outbox WHERE status IN ('pending','failed') ORDER BY next_attempt_at"

# 오늘 사용량
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT * FROM usage_daily ORDER BY day DESC LIMIT 7"
```

---

## 5. 문제가 생겼을 때

| 증상                | 원인                  | 해결                                                     |
| ------------------- | --------------------- | -------------------------------------------------------- |
| 알림이 하나도 안 옴 | 채널이 다 꺼져 있음   | `/admin/status` 의 `channels.enabled` 확인               |
| 〃                  | 아직 dry-run          | `/health` 의 `telegram_mode` 확인                        |
| 〃                  | 규칙 필터가 다 걸러냄 | 아래 "규칙이 너무 빡빡할 때" 참고                        |
| `/admin/*` 가 401   | 토큰 불일치           | `npx wrangler secret put ADMIN_TOKEN` 다시 실행          |
| `/admin/*` 가 503   | ADMIN_TOKEN 미설정    | 위와 동일                                                |
| 특정 채널만 멈춤    | circuit breaker 작동  | `circuit_open_until` 확인, 아래 "회로 초기화"            |
| AI 요약이 안 붙음   | 예산 소진             | `usage_daily.ai_calls` 확인. `MAX_AI_CALLS_PER_DAY` 조정 |
| 같은 글이 두 번 옴  | 원문이 실제로 수정됨  | 정상 동작입니다 (새 버전 = 새 알림)                      |

### 회로 초기화

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "UPDATE source_channels
      SET circuit_open_until=NULL, consecutive_failures=0, next_poll_at=NULL
    WHERE id=<채널id>"
```

`verification_status` 가 `unstable` 로 바뀌었다면 probe 를 다시 통과해야 합니다.

### 규칙이 너무 빡빡할 때 / 너무 헐거울 때

기준 점수를 조정합니다. 낮출수록 더 많은 글이 AI 로 갑니다 (= 알림이 늘고 비용도 늘어남).

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "UPDATE source_channels SET prefilter_threshold=2.5 WHERE id=<채널id>"
```

왜 걸러졌는지는 여기서 확인합니다:

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT title_raw, rule_score, rule_reason, analysis_status
     FROM items ORDER BY id DESC LIMIT 10"
```

---

## 6. 설정 바꾸기

`wrangler.jsonc` 의 `vars` 를 고치고 `npm run deploy` 하면 반영됩니다.
설정은 이 한 곳에만 있습니다. (`env.test` 는 자동 테스트 전용이라 배포와 무관합니다)

| 설정                              | 기본값                                     | 설명                                      |
| --------------------------------- | ------------------------------------------ | ----------------------------------------- |
| `TELEGRAM_MODE`                   | `dry_run`                                  | `live` 로 바꾸면 실제 전송                |
| `AI_PROVIDER`                     | `workers_ai`                               | `openai_compatible` / `none`              |
| `AI_MODEL`                        | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 쓸 모델 이름                              |
| `AI_BASE_URL`                     | (빈값)                                     | 외부 API 주소 (`openai_compatible` 일 때) |
| `MAX_AI_CALLS_PER_DAY`            | `50`                                       | 하루 AI 호출 상한                         |
| `MAX_TELEGRAM_SENDS_PER_DAY`      | `100`                                      | 하루 알림 상한                            |
| `SCHEDULER_MAX_CHANNELS_PER_TICK` | `8`                                        | 20분마다 처리할 최대 채널 수              |
| `CIRCUIT_BREAKER_THRESHOLD`       | `5`                                        | 연속 실패 몇 번에 회로를 열지             |
| `FETCH_TIMEOUT_MS`                | `10000`                                    | 요청 제한 시간                            |
| `FETCH_USER_AGENT`                | (기본 문자열)                              | **연락처를 넣어 두는 것을 권합니다**      |
| `DIAGNOSTICS_ENABLED`             | `true`                                     | `false` 면 `/admin/*` 전체 차단           |

### 모델을 바꾸고 품질을 비교하는 법

`AI_MODEL` 을 바꿔 배포한 뒤, **이미 저장된 글을 다시 분석해서** 결과를 비교할 수 있습니다.
새로 글이 올라오기를 기다릴 필요가 없습니다.

```bash
# 최근 저장된 글 id 확인
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT id, substr(title_raw,1,40) FROM items ORDER BY id DESC LIMIT 5"

# 그 글들을 현재 모델로 다시 분석 (알림은 안 나갑니다)
curl -X POST $WORKER/admin/reanalyze \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"item_ids":[4,6,8]}'
```

응답에 모델 이름과 한국어 제목·요약이 함께 나오므로 바로 비교됩니다.
분석 이력은 `analyses` 표에 계속 쌓이므로 나중에 다시 볼 수 있습니다.

> **주의**: `AI_MAX_OUTPUT_TOKENS` 가 너무 작으면 JSON 이 중간에 잘려 분석이 실패합니다.
> 실제로 1200 에서 잘리는 일이 있어 기본값을 2500 으로 올렸습니다.
> `analyses.status` 에 `invalid_json` 이 자주 보이면 이 값을 먼저 의심하세요.

### 외부 Qwen API 로 바꾸기

```jsonc
"AI_PROVIDER": "openai_compatible",
"AI_MODEL": "<쓸 모델 이름>",
"AI_BASE_URL": "<제공자가 알려준 OpenAI 호환 주소>",
```

```bash
npx wrangler secret put AI_API_KEY
npm run deploy
```

`AI_BASE_URL` 이나 `AI_API_KEY` 가 없으면 AI 를 쓰지 않는 경로로 안전하게 내려갑니다.

### AI 를 아예 끄기

```jsonc
"AI_PROVIDER": "none"
```

규칙 필터만 동작하며, 점수가 아주 높은 글만 요약 없이 알림이 갑니다.

---

## 7. 되돌리기 (롤백)

### 이전 버전으로

```bash
npx wrangler deployments list
npx wrangler rollback [deployment-id]
```

### 알림만 급히 멈추기

```jsonc
"TELEGRAM_MODE": "dry_run"
```

→ `npm run deploy`

### 수집만 급히 멈추기

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "UPDATE source_channels SET enabled=0"
```

### 완전히 멈추기

Cloudflare 대시보드 → Workers & Pages → `china-deal-monitor` → Settings → Triggers →
Cron Triggers 삭제. 또는 `wrangler.jsonc` 에서 `triggers.crons` 를 `[]` 로 두고 배포.

---

## 8. 데이터 보관

`source_runs` 와 AI 원문 출력은 자동으로 정리됩니다 (매일 UTC 03시대 cron).

| 대상                  | 기본 보관    | 설정                          |
| --------------------- | ------------ | ----------------------------- |
| `source_runs`         | 14일         | `RETENTION_DAYS_SOURCE_RUNS`  |
| `analyses.raw_output` | 30일 후 비움 | `RETENTION_DAYS_RAW_ANALYSIS` |
| `processed_jobs`      | 7일          | (고정)                        |

`items`, `deals`, `post_claims`, `notification_outbox` 는 자동 삭제하지 않습니다.
용량이 문제되면 직접 정리하세요.

---

## 9. 로컬에서 개발하기

```bash
npm run db:migrate:local
npm run db:seed:local
npm run dev
```

- 주소: http://localhost:8787
- 로컬 D1 은 `.wrangler/` 안에 저장되며 운영 데이터와 완전히 분리됩니다.
- `.dev.vars` 에 `ADMIN_TOKEN` 을 넣으면 로컬에서도 `/admin/*` 을 쓸 수 있습니다.
- 로컬에서는 Workers AI 바인딩이 동작하지 않을 수 있습니다. `AI_PROVIDER=none` 으로 두고 테스트하세요.

---

## 10. 비용

| 서비스       | 무료 한도             | 이 봇의 예상 사용량                 |
| ------------ | --------------------- | ----------------------------------- |
| Workers 요청 | 10만 건/일            | 매우 적음 (cron 72회/일 + 큐 처리)  |
| D1 읽기      | 500만 행/일           | 적음                                |
| D1 쓰기      | 10만 행/일            | 적음                                |
| Queues       | 1만 건/일             | 적음                                |
| Workers AI   | 계정별 무료 한도 있음 | `MAX_AI_CALLS_PER_DAY=50` 으로 제한 |

무료 한도 안에서 운영 가능한 규모로 설계했지만, **한도와 가격은 Cloudflare 정책에 따라 바뀝니다.**
이 문서의 숫자를 믿지 말고 [Cloudflare 요금 페이지](https://developers.cloudflare.com/workers/platform/pricing/)에서
직접 확인하세요. 걱정되면 `MAX_AI_CALLS_PER_DAY` 를 더 낮추면 됩니다.
