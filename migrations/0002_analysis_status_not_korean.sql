-- 0002_analysis_status_not_korean.sql
--
-- analyses.status 에 'not_korean' 을 추가한다.
--
-- 배경: 스키마는 통과했지만 한국어 번역이 되지 않은 응답을 검증에서 막게 되었다.
--       (실제로 제목·요약이 통째로 중국어인 알림이 발행된 적이 있다)
--       이 실패를 JSON 형식 오류(invalid_json)와 구분해 기록해야
--       "모델이 형식을 못 지킨 것"과 "번역을 안 한 것"을 나중에 구분할 수 있다.
--
-- SQLite 는 CHECK 제약을 ALTER 로 바꿀 수 없어 테이블을 다시 만든다.
-- 기존 행은 그대로 옮긴다.

PRAGMA foreign_keys = OFF;

CREATE TABLE analyses_new (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  analysis_uid        TEXT    NOT NULL UNIQUE,
  item_id             INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  item_version_id     INTEGER REFERENCES item_versions(id) ON DELETE SET NULL,

  provider            TEXT    NOT NULL,
  model_id            TEXT    NOT NULL,
  prompt_version      TEXT    NOT NULL,
  schema_version      TEXT    NOT NULL,

  raw_output          TEXT,
  validated_json      TEXT,
  rule_score          REAL,

  input_tokens        INTEGER,
  output_tokens       INTEGER,
  usage_note          TEXT,

  status              TEXT    NOT NULL DEFAULT 'ok'
                        CHECK (status IN
                          ('ok','invalid_json','not_korean','repaired','failed','budget_exceeded','fallback')),
  error_code          TEXT,
  created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

INSERT INTO analyses_new
  (id, analysis_uid, item_id, item_version_id, provider, model_id, prompt_version, schema_version,
   raw_output, validated_json, rule_score, input_tokens, output_tokens, usage_note,
   status, error_code, created_at)
SELECT
   id, analysis_uid, item_id, item_version_id, provider, model_id, prompt_version, schema_version,
   raw_output, validated_json, rule_score, input_tokens, output_tokens, usage_note,
   status, error_code, created_at
  FROM analyses;

DROP TABLE analyses;
ALTER TABLE analyses_new RENAME TO analyses;

CREATE INDEX idx_analyses_item ON analyses (item_id, created_at DESC);

PRAGMA foreign_keys = ON;
