/**
 * Phase 0: 실제 Worker 에서의 접근성 진단.
 *
 * 로컬 curl 성공은 근거가 되지 않는다. 배포된 Worker 에서 이 probe 가 통과해야만
 * 채널의 verification_status 가 'verified' 로 바뀌고, 그 뒤에야 활성화할 수 있다.
 *
 * 사이트에 부하를 주지 않도록 한 번에 처리하는 채널 수를 제한한다.
 */

import type { AppConfig } from "../env";
import type { Repo } from "../db/repo";
import type { FetchContext, ProbeResult, SourceChannel, VerificationStatus } from "../types";
import { getAdapter } from "../sources/registry";
import { log } from "../lib/log";

export interface ProbeReport {
  channelId: number;
  site: string;
  channel: string;
  adapter: string;
  previousStatus: VerificationStatus;
  newStatus: VerificationStatus;
  enabled: boolean;
  result: ProbeResult;
}

/**
 * probe 결과를 검증 상태로 옮긴다.
 * 판정 기준은 문서(docs/source-verification.md)에 있는 권장값이며,
 * 여기서는 단일 실행에 대한 최소 조건만 본다. 최종 판단은 여러 번의 실행을 보고 사람이 한다.
 */
export function decideStatus(result: ProbeResult): VerificationStatus {
  if (result.ok && result.parserOk && result.itemCount > 0) return "verified";
  if (result.status === 403 || result.status === 429) return "blocked";
  if (result.errorCode === "feed_url_required" || result.errorCode === "no_candidate_url") return "unverified";
  return "unstable";
}

export async function probeChannels(
  repo: Repo,
  config: AppConfig,
  ctx: FetchContext,
  now: Date,
  options: { siteSlug?: string; channelIds?: number[]; limit?: number } = {},
): Promise<ProbeReport[]> {
  const limit = Math.min(options.limit ?? 5, 20);

  let channels: SourceChannel[];
  if (options.channelIds && options.channelIds.length > 0) {
    const loaded = await Promise.all(options.channelIds.slice(0, limit).map((id) => repo.getChannel(id)));
    channels = loaded.filter((c): c is SourceChannel => c !== null);
  } else {
    const all = await repo.listChannels(options.siteSlug ? { siteSlug: options.siteSlug } : {});
    channels = all.slice(0, limit);
  }

  const reports: ProbeReport[] = [];

  for (const channel of channels) {
    const adapter = getAdapter(channel.site.adapter);
    const runId = crypto.randomUUID();
    await repo.startRun(runId, channel.id, "probe", now);

    if (!adapter) {
      const result: ProbeResult = {
        ok: false,
        status: null,
        latencyMs: 0,
        contentType: null,
        responseBytes: null,
        parserOk: false,
        itemCount: 0,
        etag: null,
        lastModified: null,
        errorCode: "unknown_adapter",
        resolvedUrl: null,
        note: `등록되지 않은 어댑터: ${channel.site.adapter}`,
      };
      await repo.finishRun(runId, now, toRunData(result));
      reports.push(buildReport(channel, result, "unverified"));
      continue;
    }

    let result: ProbeResult;
    try {
      result = await adapter.probe(channel, ctx);
    } catch (error) {
      // 한 채널의 예외가 나머지 진단을 막지 않게 한다.
      result = {
        ok: false,
        status: null,
        latencyMs: 0,
        contentType: null,
        responseBytes: null,
        parserOk: false,
        itemCount: 0,
        etag: null,
        lastModified: null,
        errorCode: "probe_exception",
        resolvedUrl: null,
        note: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      };
    }

    await repo.finishRun(runId, now, toRunData(result));

    const newStatus = decideStatus(result);
    // 검증에 성공한 경우에만 확인된 URL 을 저장한다.
    await repo.setVerificationStatus(channel.id, newStatus, newStatus === "verified" ? result.resolvedUrl : null);

    log("info", "probe.result", {
      channel_id: channel.id,
      site: channel.site.slug,
      channel: channel.slug,
      status: result.status,
      latency_ms: result.latencyMs,
      items: result.itemCount,
      parser_ok: result.parserOk,
      error_code: result.errorCode,
      new_status: newStatus,
    });

    reports.push(buildReport(channel, result, newStatus));
  }

  return reports;
}

function buildReport(channel: SourceChannel, result: ProbeResult, newStatus: VerificationStatus): ProbeReport {
  return {
    channelId: channel.id,
    site: channel.site.slug,
    channel: channel.slug,
    adapter: channel.site.adapter,
    previousStatus: channel.verification_status,
    newStatus,
    // probe 는 채널을 켜지 않는다. 활성화는 항상 별도의 명시적 동작이다.
    enabled: channel.enabled === 1,
    result,
  };
}

function toRunData(result: ProbeResult) {
  return {
    httpStatus: result.status,
    latencyMs: result.latencyMs,
    responseBytes: result.responseBytes,
    contentType: result.contentType,
    itemCount: result.itemCount,
    parserOk: result.parserOk,
    enqueuedCount: 0,
    storedCount: 0,
    errorCode: result.errorCode,
    errorMessage: result.note ?? null,
  };
}
