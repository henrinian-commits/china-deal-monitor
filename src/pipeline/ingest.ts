/**
 * 수집 단계: 한 채널을 가져와 정규화하고 D1 에 중복 없이 저장한다.
 *
 * 한 채널의 실패가 다른 채널을 막지 않도록, 이 함수는 예외를 밖으로 던지지 않고
 * 결과 객체로 돌려준다. 호출 측(큐 핸들러)이 그 결과를 보고 재시도 여부를 정한다.
 */

import type { AppConfig } from "../env";
import type { Repo } from "../db/repo";
import type { AnalyzeItemJob, FetchContext, SourceChannel } from "../types";
import { channelProfile, evaluateRules, toPrefilterInput } from "../rules/prefilter";
import { getAdapter } from "../sources/registry";
import { planFailure } from "./scheduler";
import { log } from "../lib/log";

export interface IngestResult {
  ok: boolean;
  channelId: number;
  itemsSeen: number;
  itemsStored: number;
  itemsChanged: number;
  analysisJobs: AnalyzeItemJob[];
  notModified: boolean;
  errorCode: string | null;
  /** 재시도할 가치가 있는 오류인지 (큐 retry 판단용) */
  retryable: boolean;
}

export async function ingestChannel(
  repo: Repo,
  config: AppConfig,
  channel: SourceChannel,
  ctx: FetchContext,
  runId: string,
  now: Date,
): Promise<IngestResult> {
  const adapter = getAdapter(channel.site.adapter);

  await repo.startRun(runId, channel.id, "fetch", now);

  if (!adapter) {
    await repo.finishRun(runId, now, {
      httpStatus: null,
      latencyMs: null,
      responseBytes: null,
      contentType: null,
      itemCount: 0,
      parserOk: null,
      enqueuedCount: 0,
      storedCount: 0,
      errorCode: "unknown_adapter",
      errorMessage: `등록되지 않은 어댑터: ${channel.site.adapter}`,
    });
    await repo.markChannelFailure(channel.id, now, "unknown_adapter", {
      delayMinutes: config.backoffMaxMinutes,
      openCircuitMinutes: null,
      markUnstable: true,
    });
    return emptyResult(channel.id, "unknown_adapter", false);
  }

  const result = await adapter.fetch(channel, ctx);
  await repo.bumpUsage(now, { sourceFetches: 1 });

  // --- 실패 처리 ---
  if (!result.ok) {
    const errorCode = result.errorCode ?? "fetch_failed";
    const plan = planFailure(channel, errorCode, config);

    await repo.finishRun(runId, now, {
      httpStatus: result.status,
      latencyMs: result.latencyMs,
      responseBytes: result.responseBytes,
      contentType: result.contentType,
      itemCount: 0,
      parserOk: result.parserOk,
      enqueuedCount: 0,
      storedCount: 0,
      errorCode,
      errorMessage: result.errorMessage,
    });
    await repo.markChannelFailure(channel.id, now, errorCode, plan);

    log("warn", "ingest.failed", {
      channel_id: channel.id,
      channel: channel.slug,
      site: channel.site.slug,
      error_code: errorCode,
      next_delay_minutes: plan.delayMinutes,
      circuit_open: plan.openCircuitMinutes !== null,
    });

    // 403/429/5xx 는 채널 백오프로 처리했으므로 큐 재시도까지 하지 않는다.
    return emptyResult(channel.id, errorCode, false);
  }

  // --- 304 Not Modified ---
  if (result.notModified) {
    await repo.finishRun(runId, now, {
      httpStatus: result.status,
      latencyMs: result.latencyMs,
      responseBytes: 0,
      contentType: result.contentType,
      itemCount: 0,
      parserOk: true,
      enqueuedCount: 0,
      storedCount: 0,
      errorCode: null,
      errorMessage: null,
    });
    await repo.markChannelSuccess(channel.id, now, channel.poll_interval_minutes, {
      etag: result.etag,
      lastModified: result.lastModified,
      cursor: result.nextCursor,
    });
    return { ...emptyResult(channel.id, null, false), ok: true, notModified: true };
  }

  // --- 정상 처리 ---
  const profile = channelProfile(channel);
  const analysisJobs: AnalyzeItemJob[] = [];
  let stored = 0;
  let changed = 0;

  for (const item of result.items) {
    try {
      const rule = evaluateRules(toPrefilterInput(item), profile);
      const saved = await repo.storeItem(channel, item, rule, now);

      // 새 글이거나 내용이 실제로 바뀐 경우에만 다음 단계로 넘긴다.
      // 같은 글을 다시 봐도 여기서 걸러지므로 중복 알림이 생기지 않는다.
      const isNewWork = saved.isNew || saved.isChanged;
      if (isNewWork) stored++;
      if (saved.isChanged) changed++;

      if (isNewWork && rule.should_analyze) {
        analysisJobs.push({
          type: "analyze_item",
          jobKey: `analyze:${saved.itemId}:${saved.itemVersionId}`,
          itemId: saved.itemId,
          itemVersionId: saved.itemVersionId,
        });
      }
    } catch (error) {
      // 한 글의 파싱/저장 실패가 나머지 글을 막지 않게 한다.
      log("warn", "ingest.item_failed", {
        channel_id: channel.id,
        url: item.canonicalUrl,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }

  await repo.finishRun(runId, now, {
    httpStatus: result.status,
    latencyMs: result.latencyMs,
    responseBytes: result.responseBytes,
    contentType: result.contentType,
    itemCount: result.items.length,
    parserOk: result.parserOk,
    enqueuedCount: analysisJobs.length,
    storedCount: stored,
    errorCode: null,
    errorMessage: null,
  });

  await repo.markChannelSuccess(channel.id, now, channel.poll_interval_minutes, {
    etag: result.etag,
    lastModified: result.lastModified,
    cursor: result.nextCursor,
  });

  log("info", "ingest.ok", {
    channel_id: channel.id,
    channel: channel.slug,
    site: channel.site.slug,
    items_seen: result.items.length,
    items_new_or_changed: stored,
    analysis_jobs: analysisJobs.length,
  });

  return {
    ok: true,
    channelId: channel.id,
    itemsSeen: result.items.length,
    itemsStored: stored,
    itemsChanged: changed,
    analysisJobs,
    notModified: false,
    errorCode: null,
    retryable: false,
  };
}

function emptyResult(channelId: number, errorCode: string | null, retryable: boolean): IngestResult {
  return {
    ok: false,
    channelId,
    itemsSeen: 0,
    itemsStored: 0,
    itemsChanged: 0,
    analysisJobs: [],
    notModified: false,
    errorCode,
    retryable,
  };
}
