-- 0001_init.sql
-- 커뮤니티 혜택 모니터 초기 스키마.
-- 설계 원칙:
--   * 사이트가 아니라 "게시판/노드" 단위로 수집을 제어한다.
--   * 커뮤니티 글의 "주장"(post_claims)과 실제로 공식 페이지를 확인한 "사실"(verified_facts)을 절대 섞지 않는다.
--   * 같은 글은 몇 번 재수집해도 한 번만 저장되고 한 번만 알림이 나간다.

-- ---------------------------------------------------------------------------
-- sites: 커뮤니티 사이트
-- ---------------------------------------------------------------------------
CREATE TABLE sites (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT    NOT NULL UNIQUE,          -- 'v2ex', 'linuxdo', ...
  display_name  TEXT    NOT NULL,
  base_url      TEXT    NOT NULL,
  adapter       TEXT    NOT NULL,                 -- 어떤 소스 어댑터를 쓰는지
  enabled       INTEGER NOT NULL DEFAULT 0,       -- 0/1
  policy_notes  TEXT,                             -- robots/이용약관/속도 제한 메모
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- ---------------------------------------------------------------------------
-- source_channels: 게시판/노드/태그/피드 단위 수집 채널
-- ---------------------------------------------------------------------------
CREATE TABLE source_channels (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id                INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  slug                   TEXT    NOT NULL,        -- 사이트 내 고유 키
  display_name           TEXT    NOT NULL,
  external_key           TEXT,                    -- 사이트가 쓰는 node name / category id
  feed_url               TEXT,                    -- Phase 0 에서 실제로 검증된 URL 만 채운다

  channel_type           TEXT    NOT NULL DEFAULT 'category'
                           CHECK (channel_type IN ('category','node','tag','feed','latest','telegram')),
  priority               INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  poll_interval_minutes  INTEGER NOT NULL DEFAULT 40,
  prefilter_threshold    REAL    NOT NULL DEFAULT 5.0,
  send_to_ai             INTEGER NOT NULL DEFAULT 1,
  is_promotional         INTEGER NOT NULL DEFAULT 0,
  is_safety_net          INTEGER NOT NULL DEFAULT 0,
  title_only             INTEGER NOT NULL DEFAULT 0,  -- 안전망 채널은 제목만 본다
  enabled                INTEGER NOT NULL DEFAULT 0,

  verification_status    TEXT    NOT NULL DEFAULT 'unverified'
                           CHECK (verification_status IN
                             ('unverified','probing','verified','blocked','unstable','disabled')),

  last_polled_at         TEXT,
  next_poll_at           TEXT,
  cursor                 TEXT,                    -- 어댑터가 정하는 마지막 위치
  etag                   TEXT,
  last_modified          TEXT,

  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  last_error_code        TEXT,
  last_error_at          TEXT,
  last_success_at        TEXT,
  circuit_open_until     TEXT,                    -- circuit breaker

  lease_owner            TEXT,                    -- 중복 실행 방지
  lease_expires_at       TEXT,

  created_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),

  UNIQUE (site_id, slug)
);

-- 스케줄러가 "기한이 된 채널"을 빠르게 고르기 위한 인덱스
CREATE INDEX idx_channels_due
  ON source_channels (enabled, verification_status, next_poll_at);

-- ---------------------------------------------------------------------------
-- source_runs: 수집 시도 1건의 기록 (Phase 0 진단 + 운영 지표)
-- ---------------------------------------------------------------------------
CREATE TABLE source_runs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id             TEXT    NOT NULL UNIQUE,     -- UUID
  source_channel_id  INTEGER NOT NULL REFERENCES source_channels(id) ON DELETE CASCADE,
  kind               TEXT    NOT NULL DEFAULT 'fetch' CHECK (kind IN ('fetch','probe')),
  started_at         TEXT    NOT NULL,
  finished_at        TEXT,
  http_status        INTEGER,
  latency_ms         INTEGER,
  response_bytes     INTEGER,
  content_type       TEXT,
  item_count         INTEGER NOT NULL DEFAULT 0,
  parser_ok          INTEGER,
  enqueued_count     INTEGER NOT NULL DEFAULT 0,
  stored_count       INTEGER NOT NULL DEFAULT 0,
  error_code         TEXT,
  error_message      TEXT                          -- 민감 정보 제거 후 짧게
);

CREATE INDEX idx_source_runs_channel_time ON source_runs (source_channel_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- items: 수집된 게시글 (정확 중복 제거의 단위)
-- ---------------------------------------------------------------------------
CREATE TABLE items (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  source_channel_id  INTEGER NOT NULL REFERENCES source_channels(id) ON DELETE CASCADE,
  external_id        TEXT,
  canonical_url      TEXT    NOT NULL,

  -- external_id 가 있으면 site/channel/external_id, 없으면 정규화 URL 의 해시.
  -- SQL 의 NULL unique 동작에 의존하지 않기 위해 항상 NOT NULL 이다.
  identity_key       TEXT    NOT NULL UNIQUE,

  title_raw          TEXT    NOT NULL,
  author             TEXT,
  posted_at          TEXT,
  first_seen_at      TEXT    NOT NULL,
  last_seen_at       TEXT    NOT NULL,
  content_hash       TEXT    NOT NULL,

  -- 세 가지 상태를 분리한다.
  ingest_status      TEXT    NOT NULL DEFAULT 'stored'
                       CHECK (ingest_status IN ('stored','updated','error')),
  analysis_status    TEXT    NOT NULL DEFAULT 'pending'
                       CHECK (analysis_status IN
                         ('pending','skipped_by_rules','queued','analyzing','analyzed',
                          'failed','deferred_budget','fallback')),
  lifecycle_status   TEXT    NOT NULL DEFAULT 'active'
                       CHECK (lifecycle_status IN ('active','expired','archived')),

  rule_score         REAL,
  rule_reason        TEXT,

  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_items_channel_seen  ON items (source_channel_id, last_seen_at DESC);
CREATE INDEX idx_items_analysis      ON items (analysis_status, created_at);

-- ---------------------------------------------------------------------------
-- item_versions: 본문이 실제로 바뀐 경우에만 새 버전을 남긴다
-- ---------------------------------------------------------------------------
CREATE TABLE item_versions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id        INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  version_no     INTEGER NOT NULL,
  title_raw      TEXT    NOT NULL,
  excerpt_raw    TEXT,
  body_raw       TEXT,                             -- 정책상 저장이 부적절하면 NULL 로 둔다
  content_hash   TEXT    NOT NULL,
  fetched_at     TEXT    NOT NULL,
  UNIQUE (item_id, version_no)
);

CREATE INDEX idx_item_versions_item ON item_versions (item_id, version_no DESC);

-- ---------------------------------------------------------------------------
-- analyses: AI 분석 이력 (item 당 여러 번 가능)
-- ---------------------------------------------------------------------------
CREATE TABLE analyses (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  analysis_uid        TEXT    NOT NULL UNIQUE,
  item_id             INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  item_version_id     INTEGER REFERENCES item_versions(id) ON DELETE SET NULL,

  provider            TEXT    NOT NULL,            -- workers_ai | openai_compatible | none
  model_id            TEXT    NOT NULL,
  prompt_version      TEXT    NOT NULL,
  schema_version      TEXT    NOT NULL,

  raw_output          TEXT,                        -- 모델 원문 출력 (디버깅용, 보존기간 후 정리)
  validated_json      TEXT,                        -- 스키마 검증을 통과한 JSON 만
  rule_score          REAL,

  input_tokens        INTEGER,
  output_tokens       INTEGER,
  usage_note          TEXT,

  status              TEXT    NOT NULL DEFAULT 'ok'
                        CHECK (status IN ('ok','invalid_json','repaired','failed','budget_exceeded','fallback')),
  error_code          TEXT,
  created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_analyses_item ON analyses (item_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- post_claims: 커뮤니티 글이 "주장"하는 내용. 사실로 확정된 것이 아니다.
-- ---------------------------------------------------------------------------
CREATE TABLE post_claims (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id        INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  analysis_id    INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  claim          TEXT    NOT NULL,
  value          TEXT,
  evidence_text  TEXT,                             -- 원문에서 확인 가능한 짧은 근거
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_post_claims_item ON post_claims (item_id);

-- ---------------------------------------------------------------------------
-- verified_facts: 별도의 공식 페이지를 실제로 가져와 근거를 확인한 경우에만 기록.
-- MVP 에서는 자동으로 채우지 않는다. (수동/후속 기능용)
-- ---------------------------------------------------------------------------
CREATE TABLE verified_facts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id           INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  fact              TEXT    NOT NULL,
  value             TEXT,
  official_url      TEXT    NOT NULL,
  verified_at       TEXT    NOT NULL,
  verification_method TEXT  NOT NULL,              -- 'manual' | 'official_fetch'
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_verified_facts_item ON verified_facts (item_id);

-- ---------------------------------------------------------------------------
-- deals: 분석 결과로 도출된 혜택 요약 (알림의 원본)
-- ---------------------------------------------------------------------------
CREATE TABLE deals (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id             INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  analysis_id         INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,

  category            TEXT    NOT NULL
                        CHECK (category IN ('free_credit','discount','free_trial','giveaway','price_bug','other')),
  title_ko            TEXT    NOT NULL,
  summary_ko          TEXT    NOT NULL,
  eligibility_json    TEXT    NOT NULL DEFAULT '[]',
  risks_json          TEXT    NOT NULL DEFAULT '[]',
  official_url_candidates_json TEXT NOT NULL DEFAULT '[]',
  is_promotional      INTEGER NOT NULL DEFAULT 0,

  -- 기한: 원문과 정규화 값을 함께 보존한다
  deadline_text       TEXT,
  deadline_at         TEXT,
  deadline_timezone   TEXT,
  deadline_precision  TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (deadline_precision IN ('exact','date','relative','unknown')),

  classification_confidence REAL NOT NULL DEFAULT 0,
  -- MVP 에서는 항상 'unverified'. 공식 확인을 했을 때만 바뀐다.
  verification_state  TEXT    NOT NULL DEFAULT 'unverified'
                        CHECK (verification_state IN ('unverified','partially_verified','verified')),

  created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_deals_item ON deals (item_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- notification_outbox: 알림은 반드시 여기를 거친다 (중복 전송 방지 + 재시도)
-- ---------------------------------------------------------------------------
CREATE TABLE notification_outbox (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- item + version + 목적지 조합당 정확히 하나. 재실행되어도 중복 삽입이 실패한다.
  dedupe_key        TEXT    NOT NULL UNIQUE,
  item_id           INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  analysis_id       INTEGER REFERENCES analyses(id) ON DELETE SET NULL,
  item_version_id   INTEGER REFERENCES item_versions(id) ON DELETE SET NULL,

  destination       TEXT    NOT NULL DEFAULT 'telegram',
  payload           TEXT    NOT NULL,              -- 렌더링된 메시지(JSON)
  kind              TEXT    NOT NULL DEFAULT 'deal'
                      CHECK (kind IN ('deal','fallback','daily_summary')),

  status            TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','sending','sent','failed','skipped_dry_run','abandoned')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   TEXT    NOT NULL,
  sent_at           TEXT,
  last_error        TEXT,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX idx_outbox_due ON notification_outbox (status, next_attempt_at);

-- ---------------------------------------------------------------------------
-- usage_daily: 일일 사용량/예산 guard
-- ---------------------------------------------------------------------------
CREATE TABLE usage_daily (
  day               TEXT    PRIMARY KEY,           -- 'YYYY-MM-DD' (UTC)
  ai_calls          INTEGER NOT NULL DEFAULT 0,
  ai_input_tokens   INTEGER NOT NULL DEFAULT 0,
  ai_output_tokens  INTEGER NOT NULL DEFAULT 0,
  telegram_sends    INTEGER NOT NULL DEFAULT 0,
  source_fetches    INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- ---------------------------------------------------------------------------
-- processed_jobs: 큐 메시지 idempotency (같은 작업을 두 번 처리하지 않는다)
-- ---------------------------------------------------------------------------
CREATE TABLE processed_jobs (
  job_key       TEXT PRIMARY KEY,
  processed_at  TEXT NOT NULL
);
