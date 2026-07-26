# Phase 0: 소스 접근성 검증

## 0. 실제 Phase 0 결과 (2026-07-26, 배포된 Worker 에서 실행)

Worker 주소: `https://china-deal-monitor.egtytb00.workers.dev`

| 사이트   | 채널 |        결과 | 활성 | 요약                                            |
| -------- | ---: | ----------: | ---- | ----------------------------------------------- |
| V2EX     |    9 | ✅ 5 / ❌ 4 | 1개  | 5개 통과. 4개는 403 (존재하지 않는 노드로 추정) |
| LINUX DO |    5 |        ❌ 5 | 0개  | **전부 403.** 데이터센터 IP 차단                |
| NodeSeek |    5 | ⬜ 5 미검증 | 0개  | `feed_url` 없음 → 네트워크 요청조차 하지 않음   |
| HostLoc  |    3 | ⬜ 3 미검증 | 0개  | `feed_url` 없음 → 네트워크 요청조차 하지 않음   |

### V2EX 상세

| 채널                  | 결과        | HTTP | 응답  | 파싱 | 비고                        |
| --------------------- | ----------- | ---- | ----- | ---- | --------------------------- |
| `promotions` 优惠信息 | ✅ verified | 200  | 177ms | 50건 | **현재 유일하게 켜져 있음** |
| `openai`              | ✅ verified | 200  | -     | 50건 | 켜지 않음                   |
| `claude`              | ✅ verified | 200  | 176ms | 50건 | 켜지 않음                   |
| `cloud` 云计算        | ✅ verified | 200  | -     | 50건 | 켜지 않음                   |
| `latest` 전체최신     | ✅ verified | 200  | -     | 50건 | 켜지 않음                   |
| `llm`                 | ❌ blocked  | 403  | -     | 0건  | 노드 이름이 틀렸을 가능성   |
| `cursor`              | ❌ blocked  | 403  | -     | 0건  | 〃                          |
| `api`                 | ❌ blocked  | 403  | -     | 0건  | 〃 (단독 재시도해도 403)    |
| `promotion` 推广      | ❌ blocked  | 403  | -     | 0건  | 〃                          |

`seeds/0001_channels.sql` 의 노드 이름 추측이 절반만 맞았다는 뜻입니다.
403 인 4개는 실제 V2EX 노드 이름을 확인해 `external_key` 를 고쳐야 합니다 (7장 참고).

### ⚠️ 가장 중요한 발견: V2EX 는 요청이 몰리면 차단한다

probe 를 처음 돌렸을 때 `promotions` 는 **HTTP 200, 50건**으로 깔끔하게 통과했습니다.
그런데 검증 작업을 하느라 **5분 동안 11번** 요청한 뒤부터는 같은 주소가 **403** 을 돌려줍니다.
5분을 더 기다린 뒤 재시도해도 여전히 403 이었습니다.

- 즉 V2EX 는 Cloudflare 출구 IP 에 대해 **버스트 요청을 감지해 차단**합니다.
- 이 프로젝트의 정상 운영 부하는 20분에 1회이므로 진단 때와는 전혀 다릅니다.
  그래도 **"장기적으로 안정적인가" 는 아직 답이 나오지 않았습니다.**
- **결론: 아직 "V2EX 수집이 실제로 된다" 고 말할 수 없습니다.**
  현재 상태는 "한 번은 됐고, 몰아치면 막힌다" 입니다.

이건 설계가 실패한 것이 아니라 **설계가 의도대로 동작한 것**입니다.
차단을 만나자 백오프가 걸리고, 실패가 누적되면 circuit breaker 가 열리도록 되어 있습니다.

### 그래서 지금 해야 할 일

며칠간 **아무것도 하지 말고** 20분 cron 이 자연스럽게 도는 것을 지켜본 뒤,
5장의 성공률 쿼리로 판정하세요. probe 를 반복해서 돌리면 오히려 차단을 부릅니다.

```bash
# 며칠 뒤 이 명령으로 실제 성공률을 확인
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT c.slug, COUNT(*) AS runs,
          SUM(CASE WHEN r.error_code IS NULL THEN 1 ELSE 0 END) AS ok
     FROM source_runs r JOIN source_channels c ON c.id=r.source_channel_id
    WHERE r.kind='fetch' GROUP BY c.slug"
```

성공률이 낮게 유지되면 V2EX 는 Cloudflare Workers 로는 어렵다는 뜻이고,
그때는 `docs/backlog.md` 의 대안(외부 수집기 등)을 고려해야 합니다.

## 1. 왜 이 단계가 필요한가

커뮤니티 사이트는 데이터센터 IP 를 차단하는 경우가 흔합니다.
"내 노트북에서는 됐는데 배포하니 403" 이 실제로 자주 일어납니다.

그래서 이 프로젝트는 **배포된 Worker 에서 직접 확인**하기 전에는
어떤 채널도 자동 수집되지 않도록 만들었습니다.

## 2. 검증 상태의 의미

| 상태         | 뜻                                | 스케줄러가 수집하나?           |
| ------------ | --------------------------------- | ------------------------------ |
| `unverified` | 아직 확인 안 함 (초기값)          | ❌                             |
| `probing`    | 확인 중                           | ❌                             |
| `verified`   | 확인 통과                         | ✅ (단, `enabled=1` 이어야 함) |
| `blocked`    | 403/429 로 차단당함               | ❌                             |
| `unstable`   | 응답은 오지만 파싱 실패 등 불안정 | ❌                             |
| `disabled`   | 사람이 직접 끔                    | ❌                             |

`verified` 가 되어도 **자동으로 켜지지 않습니다.** 활성화는 항상 별도의 명시적 동작입니다.

## 3. probe 실행 방법

배포와 `ADMIN_TOKEN` 설정이 끝난 뒤에 실행합니다.

### 3-1. 사이트 단위로 확인

```bash
curl -X POST https://<워커주소>/admin/probe \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"site":"v2ex","limit":3}'
```

`limit` 은 한 번에 확인할 채널 수입니다. **사이트에 부하를 주지 않도록 최대 20 으로 제한**되며,
3~5 정도로 나눠서 돌리는 것을 권합니다.

### 3-2. 특정 채널만 확인

```bash
# 먼저 채널 id 를 확인
curl https://<워커주소>/admin/channels -H "Authorization: Bearer <ADMIN_TOKEN>"

# 그중 몇 개만 진단
curl -X POST https://<워커주소>/admin/probe \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"channel_ids":[1,2,3]}'
```

### 3-3. 응답 예시

```json
{
  "probed": 1,
  "note": "verified 로 바뀐 채널도 자동으로 켜지지 않습니다. POST /admin/channels/enable 로 직접 켜야 합니다.",
  "reports": [
    {
      "channel_id": 1,
      "site": "v2ex",
      "channel": "优惠信息",
      "previous_status": "unverified",
      "new_status": "verified",
      "enabled": false,
      "http_status": 200,
      "latency_ms": 340,
      "content_type": "application/atom+xml; charset=utf-8",
      "response_bytes": 18234,
      "parser_ok": true,
      "item_count": 20,
      "etag": "W/\"abc123\"",
      "last_modified": null,
      "error_code": null,
      "resolved_url": "https://www.v2ex.com/feed/promotions.xml",
      "note": null
    }
  ]
}
```

각 실행은 `source_runs` 표에 `kind='probe'` 로 기록됩니다.

## 4. 결과 해석

| `error_code`                | 뜻                                | 할 일                                                                |
| --------------------------- | --------------------------------- | -------------------------------------------------------------------- |
| `null` + `parser_ok: true`  | 정상                              | 며칠 더 확인 후 활성화                                               |
| `http_403`                  | 차단됨                            | 활성화하지 마세요. 이 사이트는 포기하거나 다른 경로를 찾아야 합니다. |
| `http_429`                  | 요청이 너무 잦음                  | 주기를 늘리고 며칠 뒤 재시도                                         |
| `http_404`                  | 주소가 틀림                       | `external_key` 또는 `feed_url` 을 실제 값으로 고치세요               |
| `parser_empty`              | 응답은 왔지만 글을 못 읽음        | 응답 형식이 예상과 다릅니다. 어댑터 수정 필요                        |
| `category_not_found`        | Discourse 카테고리 이름이 안 맞음 | `external_key` 를 실제 카테고리 이름/slug 로 고치세요                |
| `feed_url_required`         | 피드 주소가 비어 있음             | 공개 피드 주소를 직접 확인해 `feed_url` 에 넣으세요                  |
| `timeout` / `network_error` | 응답이 느리거나 실패              | 몇 번 더 돌려 보고 계속되면 활성화 보류                              |
| `host_not_allowed`          | 허용목록 밖 호스트                | `sites.base_url` 과 `feed_url` 의 도메인이 일치하는지 확인           |

## 5. 활성화 판정 기준 (권장값)

이 값들은 **하드코딩된 규칙이 아니라 판단 기준**입니다. 최종 결정은 사람이 합니다.

| 항목        | 권장 기준                                  |
| ----------- | ------------------------------------------ |
| 수집 성공률 | 약 98% 이상 (최소 3일, 여러 시간대)        |
| 파싱 성공률 | 약 99% 이상                                |
| 403 / 429   | 지속적으로 발생하지 않을 것                |
| 응답 시간   | 대체로 5초 미만                            |
| 응답 크기   | `FETCH_MAX_RESPONSE_BYTES` 안쪽 (기본 2MB) |

성공률은 이렇게 확인합니다.

```bash
npx wrangler d1 execute china-deal-monitor --remote --command \
  "SELECT c.slug,
          COUNT(*) AS runs,
          SUM(CASE WHEN r.error_code IS NULL THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN r.parser_ok = 1 THEN 1 ELSE 0 END) AS parsed,
          ROUND(AVG(r.latency_ms)) AS avg_ms
     FROM source_runs r
     JOIN source_channels c ON c.id = r.source_channel_id
    WHERE r.started_at > datetime('now','-3 days')
    GROUP BY c.slug"
```

## 6. 활성화

기준을 만족했다고 판단되면 켭니다.

```bash
curl -X POST https://<워커주소>/admin/channels/enable \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"channel_ids":[1],"enabled":true}'
```

응답의 `changed` 가 `false` 이고 `verification_status 가 'verified' 가 아니라...` 라는 이유가 나오면,
아직 probe 를 통과하지 못한 것입니다. 강제로 켤 방법은 없습니다 — 의도된 동작입니다.

**권장 순서**: 전용 할인 게시판 1개 → 며칠 관찰 → 관련 게시판 → 안전망 순으로 하나씩 늘리세요.

### 끄기

```bash
curl -X POST https://<워커주소>/admin/channels/enable \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"channel_ids":[1],"enabled":false}'
```

## 7. 사이트별 메모

### V2EX (`v2ex` 어댑터)

- 공개 RSS/Atom 피드만 사용합니다.
- 후보 주소: 노드는 `https://www.v2ex.com/feed/{node}.xml`, 전체는 `https://www.v2ex.com/index.xml`
- **실측 결과**: `promotions` / `openai` / `claude` / `cloud` / `latest` 는 200,
  `llm` / `cursor` / `api` / `promotion` 은 **403** 이었습니다.
  V2EX 는 존재하지 않는 노드의 피드에 404 가 아니라 403 을 주는 것으로 보입니다.
  즉 이 4개는 "차단"이 아니라 **노드 이름이 틀렸을 가능성**이 높습니다.
  브라우저로 `https://www.v2ex.com/go/<노드이름>` 을 열어 실제 이름을 확인한 뒤 고치세요.
- **요청 빈도 주의**: 짧은 시간에 여러 번 요청하면 200 이던 주소도 403 으로 바뀝니다.
  노드 이름을 고친 뒤 probe 를 돌릴 때는 한 번에 1~2개씩, 몇 분 간격을 두세요.
- 노드 이름 수정:
  ```bash
  npx wrangler d1 execute china-deal-monitor --remote --command \
    "UPDATE source_channels SET external_key='실제이름', feed_url=NULL,
            verification_status='unverified'
      WHERE id=<채널id>"
  ```

### LINUX DO (`discourse` 어댑터)

- **실측 결과: 5개 채널 전부 403.** `/categories.json` 과 `/latest.json` 둘 다 막혔습니다.
  카테고리 이름 문제가 아니라 **Cloudflare 데이터센터 IP 자체가 차단**된 것으로 보입니다.
  (LINUX DO 는 자체 봇 차단을 쓰고 있으며, 노트북 브라우저로는 열려도 Worker 에서는 막힙니다)
- 따라서 **현재 구조로는 LINUX DO 를 쓸 수 없습니다.** 채널은 `blocked` 로 남아 있어
  실수로도 켜지지 않습니다. 우회는 시도하지 않습니다 (지침 4장).
- 나중에 다시 시도한다면 probe 를 한 번 돌려 보고, 여전히 403 이면 그대로 두세요.
- 어댑터 자체는 정상입니다. Discourse 표준 공개 JSON(`/categories.json`,
  `/c/{slug}/{id}.json`, `/latest.json`)을 쓰며, 카테고리 id 를 추측하지 않고
  `/categories.json` 에서 실제 값을 찾습니다. 접근만 가능해지면 바로 동작합니다.

### NodeSeek (`generic_rss`) / HostLoc (`discuz`→`generic_rss`)

- **지침에 따라 Phase 0 성공 없이는 활성화하지 않습니다.**
- 사이트 행 자체가 `enabled=0` 입니다.
- `feed_url` 이 비어 있고, 어댑터가 `feed_url` 없이는 아무것도 하지 않습니다.
- 쓰려면: ① 공개 RSS 주소를 사람이 직접 확인 → ② `feed_url` 에 입력 → ③ 사이트 활성화 →
  ④ probe → ⑤ 채널 활성화. 순서를 건너뛸 수 없습니다.

  ```bash
  npx wrangler d1 execute china-deal-monitor --remote --command \
    "UPDATE source_channels SET feed_url='https://실제/피드주소' WHERE id=<채널id>"
  npx wrangler d1 execute china-deal-monitor --remote --command \
    "UPDATE sites SET enabled=1 WHERE slug='nodeseek'"
  ```

### NodeSeek 공식 Telegram 동기화 피드

`channel_type='telegram'` 을 스키마에 넣어 두었지만 **구현하지 않았습니다.**
합법적이고 안정적인 공개 접근 경로를 확인하지 못했기 때문입니다. `docs/backlog.md` 참고.

## 8. 검증 결과 기록하기

probe 를 돌린 뒤 이 문서 0장의 표를 실제 결과로 갱신하세요. 예:

```
| 사이트 | 채널 | 검증일 | 상태 | 성공률 | 비고 |
|---|---|---|---|---|---|
| V2EX | 优惠信息 | 2026-08-01 | verified | 99.2% (3일) | 2026-08-01 활성화 |
| LINUX DO | 福利羊毛 | 2026-08-01 | blocked | - | 403 지속. 활성화 안 함. |
```
