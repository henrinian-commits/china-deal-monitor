/**
 * D1 접근 계층.
 *
 * 규칙:
 *   - 모든 값은 파라미터 바인딩으로만 넣는다 (문자열 이어붙이기 금지).
 *   - 중복 삽입은 UNIQUE 제약과 `INSERT ... ON CONFLICT` 로 DB 가 막게 한다.
 *   - "저장했다"와 "이미 있었다"를 호출 측이 구분할 수 있게 돌려준다.
 */

import type {
  NormalizedItem,
  RuleResult,
  SiteRow,
  SourceChannel,
  SourceChannelRow,
  VerificationStatus,
} from "../types";
import { buildIdentityKey, contentHash, normalizeUrl } from "../lib/hash";
import { addMinutes, isoNow, toIso, utcDay } from "../lib/time";

export interface StoreItemResult {
  itemId: number;
  itemVersionId: number;
  isNew: boolean;
  isChanged: boolean;
  identityKey: string;
}

export class Repo {
  constructor(private readonly db: D1Database) {}

  // ---------------------------------------------------------------- channels

  async getChannel(channelId: number): Promise<SourceChannel | null> {
    const row = await this.db
      .prepare(
        `SELECT c.*, s.slug AS site_slug, s.display_name AS site_display_name,
                s.base_url AS site_base_url, s.adapter AS site_adapter,
                s.enabled AS site_enabled, s.policy_notes AS site_policy_notes
         FROM source_channels c
         JOIN sites s ON s.id = c.site_id
         WHERE c.id = ?1`,
      )
      .bind(channelId)
      .first<Record<string, unknown>>();

    return row ? hydrateChannel(row) : null;
  }

  async listChannels(filter: { siteSlug?: string; onlyEnabled?: boolean } = {}): Promise<SourceChannel[]> {
    const conditions: string[] = [];
    const binds: unknown[] = [];

    if (filter.siteSlug) {
      binds.push(filter.siteSlug);
      conditions.push(`s.slug = ?${binds.length}`);
    }
    if (filter.onlyEnabled) {
      conditions.push(`c.enabled = 1`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await this.db
      .prepare(
        `SELECT c.*, s.slug AS site_slug, s.display_name AS site_display_name,
                s.base_url AS site_base_url, s.adapter AS site_adapter,
                s.enabled AS site_enabled, s.policy_notes AS site_policy_notes
         FROM source_channels c
         JOIN sites s ON s.id = c.site_id
         ${where}
         ORDER BY s.slug, c.priority, c.slug`,
      )
      .bind(...binds)
      .all<Record<string, unknown>>();

    return results.map(hydrateChannel);
  }

  /**
   * 기한이 된 채널을 고른다.
   * 조건: 사이트와 채널이 모두 활성 + 검증 통과 + circuit breaker 가 닫혀 있음 + next_poll_at 도래.
   * 미검증/차단/불안정 채널은 여기서 절대 나오지 않는다.
   */
  async findDueChannels(now: Date, limit: number): Promise<SourceChannel[]> {
    const nowIso = toIso(now);
    const { results } = await this.db
      .prepare(
        `SELECT c.*, s.slug AS site_slug, s.display_name AS site_display_name,
                s.base_url AS site_base_url, s.adapter AS site_adapter,
                s.enabled AS site_enabled, s.policy_notes AS site_policy_notes
         FROM source_channels c
         JOIN sites s ON s.id = c.site_id
         WHERE c.enabled = 1
           AND s.enabled = 1
           AND c.verification_status = 'verified'
           AND (c.next_poll_at IS NULL OR c.next_poll_at <= ?1)
           AND (c.circuit_open_until IS NULL OR c.circuit_open_until <= ?1)
           AND (c.lease_expires_at IS NULL OR c.lease_expires_at <= ?1)
         ORDER BY c.priority ASC, COALESCE(c.next_poll_at, '1970-01-01T00:00:00Z') ASC
         LIMIT ?2`,
      )
      .bind(nowIso, limit)
      .all<Record<string, unknown>>();

    return results.map(hydrateChannel);
  }

  /**
   * 채널 lease 를 원자적으로 획득한다.
   * 같은 cron 이 겹쳐 돌아도 한 워커만 true 를 받는다.
   * WHERE 절에 "현재 lease 가 비었거나 만료됨"을 넣어 UPDATE 자체를 조건부로 만든다.
   */
  async acquireLease(channelId: number, owner: string, now: Date, leaseMinutes = 10): Promise<boolean> {
    const nowIso = toIso(now);
    const expiresIso = toIso(addMinutes(now, leaseMinutes));

    const result = await this.db
      .prepare(
        `UPDATE source_channels
            SET lease_owner = ?1, lease_expires_at = ?2, updated_at = ?3
          WHERE id = ?4
            AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?3)`,
      )
      .bind(owner, expiresIso, nowIso, channelId)
      .run();

    return (result.meta.changes ?? 0) > 0;
  }

  async releaseLease(channelId: number, owner: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE source_channels
            SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1
          WHERE id = ?2 AND lease_owner = ?3`,
      )
      .bind(isoNow(), channelId, owner)
      .run();
  }

  /** 수집 성공 후 상태 갱신. 다음 실행 시각을 채널 주기로 잡는다. */
  async markChannelSuccess(
    channelId: number,
    now: Date,
    intervalMinutes: number,
    meta: {
      etag: string | null;
      lastModified: string | null;
      cursor: string | null;
    },
  ): Promise<void> {
    const nowIso = toIso(now);
    await this.db
      .prepare(
        `UPDATE source_channels
            SET last_polled_at = ?1,
                last_success_at = ?1,
                next_poll_at = ?2,
                consecutive_failures = 0,
                last_error_code = NULL,
                circuit_open_until = NULL,
                etag = ?3,
                last_modified = ?4,
                cursor = COALESCE(?5, cursor),
                updated_at = ?1
          WHERE id = ?6`,
      )
      .bind(nowIso, toIso(addMinutes(now, intervalMinutes)), meta.etag, meta.lastModified, meta.cursor, channelId)
      .run();
  }

  /**
   * 수집 실패 후 상태 갱신.
   * 지수 백오프로 next_poll_at 을 미루고, 임계치를 넘으면 circuit breaker 를 연다.
   */
  async markChannelFailure(
    channelId: number,
    now: Date,
    errorCode: string,
    backoff: { delayMinutes: number; openCircuitMinutes: number | null; markUnstable: boolean },
  ): Promise<void> {
    const nowIso = toIso(now);
    const nextPoll = toIso(addMinutes(now, backoff.delayMinutes));
    const circuitUntil = backoff.openCircuitMinutes ? toIso(addMinutes(now, backoff.openCircuitMinutes)) : null;

    await this.db
      .prepare(
        `UPDATE source_channels
            SET last_polled_at = ?1,
                next_poll_at = ?2,
                consecutive_failures = consecutive_failures + 1,
                last_error_code = ?3,
                last_error_at = ?1,
                circuit_open_until = COALESCE(?4, circuit_open_until),
                verification_status = CASE WHEN ?5 = 1 THEN 'unstable' ELSE verification_status END,
                updated_at = ?1
          WHERE id = ?6`,
      )
      .bind(nowIso, nextPoll, errorCode, circuitUntil, backoff.markUnstable ? 1 : 0, channelId)
      .run();
  }

  async setVerificationStatus(channelId: number, status: VerificationStatus, feedUrl: string | null): Promise<void> {
    await this.db
      .prepare(
        `UPDATE source_channels
            SET verification_status = ?1,
                feed_url = COALESCE(?2, feed_url),
                updated_at = ?3
          WHERE id = ?4`,
      )
      .bind(status, feedUrl, isoNow(), channelId)
      .run();
  }

  /**
   * 채널을 켜거나 끈다. 켜는 것은 verification_status='verified' 인 채널만 가능하다.
   * (검증 없이 활성화되는 경로를 코드 차원에서 막는다)
   */
  async setChannelEnabled(channelId: number, enabled: boolean, now: Date): Promise<boolean> {
    if (!enabled) {
      const result = await this.db
        .prepare(`UPDATE source_channels SET enabled = 0, updated_at = ?1 WHERE id = ?2`)
        .bind(toIso(now), channelId)
        .run();
      return (result.meta.changes ?? 0) > 0;
    }

    const result = await this.db
      .prepare(
        `UPDATE source_channels
            SET enabled = 1,
                next_poll_at = COALESCE(next_poll_at, ?1),
                consecutive_failures = 0,
                circuit_open_until = NULL,
                updated_at = ?1
          WHERE id = ?2 AND verification_status = 'verified'`,
      )
      .bind(toIso(now), channelId)
      .run();

    return (result.meta.changes ?? 0) > 0;
  }

  // ------------------------------------------------------------- source_runs

  async startRun(runId: string, channelId: number, kind: "fetch" | "probe", now: Date): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO source_runs (run_id, source_channel_id, kind, started_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO NOTHING`,
      )
      .bind(runId, channelId, kind, toIso(now))
      .run();
  }

  async finishRun(
    runId: string,
    now: Date,
    data: {
      httpStatus: number | null;
      latencyMs: number | null;
      responseBytes: number | null;
      contentType: string | null;
      itemCount: number;
      parserOk: boolean | null;
      enqueuedCount: number;
      storedCount: number;
      errorCode: string | null;
      errorMessage: string | null;
    },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE source_runs
            SET finished_at = ?1, http_status = ?2, latency_ms = ?3, response_bytes = ?4,
                content_type = ?5, item_count = ?6, parser_ok = ?7, enqueued_count = ?8,
                stored_count = ?9, error_code = ?10, error_message = ?11
          WHERE run_id = ?12`,
      )
      .bind(
        toIso(now),
        data.httpStatus,
        data.latencyMs,
        data.responseBytes,
        data.contentType,
        data.itemCount,
        data.parserOk === null ? null : data.parserOk ? 1 : 0,
        data.enqueuedCount,
        data.storedCount,
        data.errorCode,
        data.errorMessage,
        runId,
      )
      .run();
  }

  async recentRuns(channelId: number, limit = 20): Promise<Record<string, unknown>[]> {
    const { results } = await this.db
      .prepare(
        `SELECT run_id, kind, started_at, finished_at, http_status, latency_ms, response_bytes,
                content_type, item_count, parser_ok, enqueued_count, stored_count, error_code, error_message
           FROM source_runs
          WHERE source_channel_id = ?1
          ORDER BY started_at DESC
          LIMIT ?2`,
      )
      .bind(channelId, limit)
      .all<Record<string, unknown>>();
    return results;
  }

  // ------------------------------------------------------------------- items

  /**
   * 게시글을 저장한다. 같은 글을 몇 번 넣어도 items 행은 하나다.
   *
   * 흐름:
   *   1) identity_key 로 UPSERT — 이미 있으면 last_seen_at 만 갱신
   *   2) content_hash 가 달라졌을 때만 item_versions 에 새 버전 추가
   */
  async storeItem(channel: SourceChannel, item: NormalizedItem, rule: RuleResult, now: Date): Promise<StoreItemResult> {
    const nowIso = toIso(now);
    const canonicalUrl = normalizeUrl(item.canonicalUrl);
    const identityKey = await buildIdentityKey({
      siteSlug: channel.site.slug,
      channelSlug: channel.slug,
      externalId: item.externalId,
      canonicalUrl,
    });
    const hash = await contentHash(item.title, item.body, item.excerpt);

    // 1) items UPSERT
    const upsert = await this.db
      .prepare(
        `INSERT INTO items
           (source_channel_id, external_id, canonical_url, identity_key, title_raw, author,
            posted_at, first_seen_at, last_seen_at, content_hash, ingest_status,
            analysis_status, rule_score, rule_reason, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, 'stored', ?10, ?11, ?12, ?8, ?8)
         ON CONFLICT(identity_key) DO UPDATE SET
           last_seen_at = ?8,
           title_raw    = ?5,
           rule_score   = ?11,
           rule_reason  = ?12,
           updated_at   = ?8
         RETURNING id, content_hash, first_seen_at`,
      )
      .bind(
        channel.id,
        item.externalId,
        canonicalUrl,
        identityKey,
        item.title,
        item.author,
        item.postedAt,
        nowIso,
        hash,
        rule.should_analyze ? "pending" : "skipped_by_rules",
        rule.score,
        rule.reason,
      )
      .first<{ id: number; content_hash: string; first_seen_at: string }>();

    if (!upsert) throw new Error("items UPSERT 가 행을 돌려주지 않았습니다.");

    const itemId = upsert.id;
    const isNew = upsert.first_seen_at === nowIso;
    // RETURNING 은 UPDATE 이후 값을 준다. 기존 해시는 아래에서 직접 비교한다.
    const previousVersion = await this.db
      .prepare(
        `SELECT id, version_no, content_hash FROM item_versions WHERE item_id = ?1 ORDER BY version_no DESC LIMIT 1`,
      )
      .bind(itemId)
      .first<{ id: number; version_no: number; content_hash: string }>();

    const isChanged = previousVersion !== null && previousVersion.content_hash !== hash;

    // 2) 내용이 처음이거나 실제로 바뀐 경우에만 새 버전
    if (!previousVersion || isChanged) {
      const nextVersionNo = (previousVersion?.version_no ?? 0) + 1;
      const inserted = await this.db
        .prepare(
          `INSERT INTO item_versions (item_id, version_no, title_raw, excerpt_raw, body_raw, content_hash, fetched_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(item_id, version_no) DO NOTHING
           RETURNING id`,
        )
        .bind(itemId, nextVersionNo, item.title, item.excerpt, item.body, hash, nowIso)
        .first<{ id: number }>();

      if (inserted) {
        if (isChanged) {
          await this.db
            .prepare(
              `UPDATE items SET content_hash = ?1, ingest_status = 'updated',
                      analysis_status = ?2, updated_at = ?3 WHERE id = ?4`,
            )
            .bind(hash, rule.should_analyze ? "pending" : "skipped_by_rules", nowIso, itemId)
            .run();
        }
        return { itemId, itemVersionId: inserted.id, isNew, isChanged, identityKey };
      }
    }

    return {
      itemId,
      itemVersionId: previousVersion?.id ?? 0,
      isNew,
      isChanged: false,
      identityKey,
    };
  }

  async getItem(itemId: number): Promise<Record<string, unknown> | null> {
    return this.db.prepare(`SELECT * FROM items WHERE id = ?1`).bind(itemId).first<Record<string, unknown>>();
  }

  async getItemVersion(versionId: number): Promise<Record<string, unknown> | null> {
    return this.db
      .prepare(`SELECT * FROM item_versions WHERE id = ?1`)
      .bind(versionId)
      .first<Record<string, unknown>>();
  }

  /** 가장 최근 버전을 돌려준다. (재분석 시 최신 본문을 쓰기 위해) */
  async getLatestItemVersion(itemId: number): Promise<Record<string, unknown> | null> {
    return this.db
      .prepare(`SELECT * FROM item_versions WHERE item_id = ?1 ORDER BY version_no DESC LIMIT 1`)
      .bind(itemId)
      .first<Record<string, unknown>>();
  }

  async countItemVersions(itemId: number): Promise<number> {
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM item_versions WHERE item_id = ?1`)
      .bind(itemId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async setAnalysisStatus(itemId: number, status: string): Promise<void> {
    await this.db
      .prepare(`UPDATE items SET analysis_status = ?1, updated_at = ?2 WHERE id = ?3`)
      .bind(status, isoNow(), itemId)
      .run();
  }

  // ---------------------------------------------------------------- analyses

  async insertAnalysis(data: {
    analysisUid: string;
    itemId: number;
    itemVersionId: number | null;
    provider: string;
    modelId: string;
    promptVersion: string;
    schemaVersion: string;
    rawOutput: string | null;
    validatedJson: string | null;
    ruleScore: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    status: string;
    errorCode: string | null;
  }): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO analyses
           (analysis_uid, item_id, item_version_id, provider, model_id, prompt_version, schema_version,
            raw_output, validated_json, rule_score, input_tokens, output_tokens, status, error_code)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
         ON CONFLICT(analysis_uid) DO UPDATE SET status = excluded.status
         RETURNING id`,
      )
      .bind(
        data.analysisUid,
        data.itemId,
        data.itemVersionId,
        data.provider,
        data.modelId,
        data.promptVersion,
        data.schemaVersion,
        data.rawOutput,
        data.validatedJson,
        data.ruleScore,
        data.inputTokens,
        data.outputTokens,
        data.status,
        data.errorCode,
      )
      .first<{ id: number }>();

    if (!row) throw new Error("analyses INSERT 가 행을 돌려주지 않았습니다.");
    return row.id;
  }

  async insertPostClaims(
    itemId: number,
    analysisId: number,
    claims: { claim: string; value: string | null; evidence_text: string | null }[],
  ): Promise<void> {
    if (claims.length === 0) return;
    const statements = claims.map((claim) =>
      this.db
        .prepare(
          `INSERT INTO post_claims (item_id, analysis_id, claim, value, evidence_text)
           VALUES (?1, ?2, ?3, ?4, ?5)`,
        )
        .bind(itemId, analysisId, claim.claim, claim.value, claim.evidence_text),
    );
    await this.db.batch(statements);
  }

  async insertDeal(data: {
    itemId: number;
    analysisId: number;
    category: string;
    titleKo: string;
    summaryKo: string;
    eligibility: string[];
    risks: string[];
    officialUrlCandidates: string[];
    isPromotional: boolean;
    deadlineText: string | null;
    deadlineAt: string | null;
    deadlineTimezone: string | null;
    deadlinePrecision: string;
    confidence: number;
  }): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO deals
           (item_id, analysis_id, category, title_ko, summary_ko, eligibility_json, risks_json,
            official_url_candidates_json, is_promotional, deadline_text, deadline_at,
            deadline_timezone, deadline_precision, classification_confidence, verification_state)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,'unverified')
         RETURNING id`,
      )
      .bind(
        data.itemId,
        data.analysisId,
        data.category,
        data.titleKo,
        data.summaryKo,
        JSON.stringify(data.eligibility),
        JSON.stringify(data.risks),
        JSON.stringify(data.officialUrlCandidates),
        data.isPromotional ? 1 : 0,
        data.deadlineText,
        data.deadlineAt,
        data.deadlineTimezone,
        data.deadlinePrecision,
        data.confidence,
      )
      .first<{ id: number }>();

    if (!row) throw new Error("deals INSERT 가 행을 돌려주지 않았습니다.");
    return row.id;
  }

  // ------------------------------------------------------------------ outbox

  /**
   * 알림을 Outbox 에 넣는다. dedupe_key 가 UNIQUE 이므로
   * 같은 item/version/목적지 조합은 몇 번 시도해도 한 행만 생긴다.
   * 이미 있으면 null 을 돌려준다 = "이번엔 새로 보낼 것이 없다".
   */
  async enqueueNotification(data: {
    dedupeKey: string;
    itemId: number;
    analysisId: number | null;
    itemVersionId: number | null;
    destination: string;
    payload: string;
    kind: "deal" | "fallback" | "daily_summary";
    now: Date;
  }): Promise<number | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO notification_outbox
           (dedupe_key, item_id, analysis_id, item_version_id, destination, payload, kind, status, next_attempt_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,'pending',?8)
         ON CONFLICT(dedupe_key) DO NOTHING
         RETURNING id`,
      )
      .bind(
        data.dedupeKey,
        data.itemId,
        data.analysisId,
        data.itemVersionId,
        data.destination,
        data.payload,
        data.kind,
        toIso(data.now),
      )
      .first<{ id: number }>();

    return row?.id ?? null;
  }

  async findDueOutbox(now: Date, limit = 20): Promise<Record<string, unknown>[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM notification_outbox
          WHERE status IN ('pending','failed') AND next_attempt_at <= ?1
          ORDER BY next_attempt_at ASC
          LIMIT ?2`,
      )
      .bind(toIso(now), limit)
      .all<Record<string, unknown>>();
    return results;
  }

  /** 전송 직전에 'sending' 으로 원자적으로 잠근다. false 면 다른 쪽이 이미 가져간 것이다. */
  async claimOutbox(outboxId: number, now: Date): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE notification_outbox
            SET status = 'sending', attempts = attempts + 1
          WHERE id = ?1 AND status IN ('pending','failed') AND next_attempt_at <= ?2`,
      )
      .bind(outboxId, toIso(now))
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async markOutboxSent(outboxId: number, now: Date, dryRun: boolean): Promise<void> {
    await this.db
      .prepare(
        `UPDATE notification_outbox
            SET status = ?1, sent_at = ?2, last_error = NULL
          WHERE id = ?3`,
      )
      .bind(dryRun ? "skipped_dry_run" : "sent", toIso(now), outboxId)
      .run();
  }

  async markOutboxFailed(
    outboxId: number,
    now: Date,
    error: string,
    retryDelayMinutes: number,
    abandon: boolean,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE notification_outbox
            SET status = ?1, next_attempt_at = ?2, last_error = ?3
          WHERE id = ?4`,
      )
      .bind(abandon ? "abandoned" : "failed", toIso(addMinutes(now, retryDelayMinutes)), error.slice(0, 300), outboxId)
      .run();
  }

  async getOutbox(outboxId: number): Promise<Record<string, unknown> | null> {
    return this.db
      .prepare(`SELECT * FROM notification_outbox WHERE id = ?1`)
      .bind(outboxId)
      .first<Record<string, unknown>>();
  }

  // ------------------------------------------------------------- usage/jobs

  async bumpUsage(
    now: Date,
    delta: Partial<{
      aiCalls: number;
      aiInputTokens: number;
      aiOutputTokens: number;
      telegramSends: number;
      sourceFetches: number;
    }>,
  ): Promise<void> {
    const day = utcDay(now);
    await this.db
      .prepare(
        `INSERT INTO usage_daily (day, ai_calls, ai_input_tokens, ai_output_tokens, telegram_sends, source_fetches, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(day) DO UPDATE SET
           ai_calls         = ai_calls + ?2,
           ai_input_tokens  = ai_input_tokens + ?3,
           ai_output_tokens = ai_output_tokens + ?4,
           telegram_sends   = telegram_sends + ?5,
           source_fetches   = source_fetches + ?6,
           updated_at       = ?7`,
      )
      .bind(
        day,
        delta.aiCalls ?? 0,
        delta.aiInputTokens ?? 0,
        delta.aiOutputTokens ?? 0,
        delta.telegramSends ?? 0,
        delta.sourceFetches ?? 0,
        toIso(now),
      )
      .run();
  }

  async getUsage(now: Date): Promise<{ ai_calls: number; telegram_sends: number; source_fetches: number }> {
    const row = await this.db
      .prepare(`SELECT ai_calls, telegram_sends, source_fetches FROM usage_daily WHERE day = ?1`)
      .bind(utcDay(now))
      .first<{ ai_calls: number; telegram_sends: number; source_fetches: number }>();
    return row ?? { ai_calls: 0, telegram_sends: 0, source_fetches: 0 };
  }

  /**
   * 큐 메시지 idempotency.
   * 이미 처리한 job_key 면 false 를 돌려준다 (= 다시 처리하지 않는다).
   */
  async claimJob(jobKey: string, now: Date): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO processed_jobs (job_key, processed_at) VALUES (?1, ?2)
         ON CONFLICT(job_key) DO NOTHING`,
      )
      .bind(jobKey, toIso(now))
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  /** 처리에 실패해 재시도를 원할 때 idempotency 기록을 되돌린다. */
  async releaseJob(jobKey: string): Promise<void> {
    await this.db.prepare(`DELETE FROM processed_jobs WHERE job_key = ?1`).bind(jobKey).run();
  }

  // ----------------------------------------------------------------- cleanup

  async cleanup(
    now: Date,
    retentionDaysRuns: number,
    retentionDaysRawAnalysis: number,
  ): Promise<{
    runsDeleted: number;
    rawCleared: number;
    jobsDeleted: number;
  }> {
    const runCutoff = toIso(new Date(now.getTime() - retentionDaysRuns * 86_400_000));
    const rawCutoff = toIso(new Date(now.getTime() - retentionDaysRawAnalysis * 86_400_000));
    const jobCutoff = toIso(new Date(now.getTime() - 7 * 86_400_000));

    const runs = await this.db.prepare(`DELETE FROM source_runs WHERE started_at < ?1`).bind(runCutoff).run();
    const raw = await this.db
      .prepare(`UPDATE analyses SET raw_output = NULL WHERE created_at < ?1 AND raw_output IS NOT NULL`)
      .bind(rawCutoff)
      .run();
    const jobs = await this.db.prepare(`DELETE FROM processed_jobs WHERE processed_at < ?1`).bind(jobCutoff).run();

    return {
      runsDeleted: runs.meta.changes ?? 0,
      rawCleared: raw.meta.changes ?? 0,
      jobsDeleted: jobs.meta.changes ?? 0,
    };
  }
}

/** SELECT 결과(채널 + 사이트 조인)를 SourceChannel 로 바꾼다. */
function hydrateChannel(row: Record<string, unknown>): SourceChannel {
  const site: SiteRow = {
    id: row.site_id as number,
    slug: row.site_slug as string,
    display_name: row.site_display_name as string,
    base_url: row.site_base_url as string,
    adapter: row.site_adapter as string,
    enabled: row.site_enabled as number,
    policy_notes: (row.site_policy_notes as string | null) ?? null,
  };

  const channel = { ...row } as unknown as SourceChannelRow;
  return { ...channel, site };
}
