/**
 * 스케줄러.
 *
 * Cron 은 20분마다 한 번만 돈다. "누가 지금 수집할 차례인가"는 next_poll_at 이 결정한다.
 * 20/40/60분 주기는 채널 설정(poll_interval_minutes)에서 나오며 코드에 고정돼 있지 않다.
 */

import type { AppConfig } from "../env";
import type { Repo } from "../db/repo";
import type { FetchChannelJob, SourceChannel } from "../types";
import { backoffMinutes } from "../lib/time";

export interface SchedulerResult {
  consideredChannels: number;
  enqueuedJobs: FetchChannelJob[];
  skippedByLease: number[];
}

/**
 * 기한이 된 채널을 고르고, 각 채널에 대해 lease 를 잡은 뒤 fetch job 을 만든다.
 * lease 획득에 실패한 채널은 다른 실행이 이미 처리 중이므로 조용히 건너뛴다.
 */
export async function planFetchJobs(
  repo: Repo,
  config: AppConfig,
  now: Date,
  ownerId: string,
): Promise<SchedulerResult> {
  const due = await repo.findDueChannels(now, config.schedulerMaxChannelsPerTick);

  const enqueuedJobs: FetchChannelJob[] = [];
  const skippedByLease: number[] = [];

  for (const channel of due) {
    const acquired = await repo.acquireLease(channel.id, ownerId, now);
    if (!acquired) {
      skippedByLease.push(channel.id);
      continue;
    }

    const runId = crypto.randomUUID();
    enqueuedJobs.push({
      type: "fetch_channel",
      // jobKey 는 채널+run 조합. 같은 메시지가 재전달돼도 한 번만 처리된다.
      jobKey: `fetch:${channel.id}:${runId}`,
      channelId: channel.id,
      runId,
    });
  }

  return { consideredChannels: due.length, enqueuedJobs, skippedByLease };
}

/** 실패 시 다음 시도 시각과 circuit breaker 여부를 계산한다. */
export interface FailurePlan {
  delayMinutes: number;
  openCircuitMinutes: number | null;
  markUnstable: boolean;
}

/**
 * 403/429 가 반복되면 회로를 연다.
 * - 재시도 무의미한 오류(404, 설정 오류)는 길게 미룬다.
 * - 그 외에는 지수 백오프.
 */
export function planFailure(channel: SourceChannel, errorCode: string, config: AppConfig): FailurePlan {
  const failures = channel.consecutive_failures + 1;
  const delayMinutes = Math.max(
    channel.poll_interval_minutes,
    backoffMinutes(failures, config.backoffBaseMinutes, config.backoffMaxMinutes),
  );

  const isBlockSignal = errorCode === "http_403" || errorCode === "http_429";
  const isPermanent =
    errorCode === "http_404" ||
    errorCode === "no_candidate_url" ||
    errorCode === "feed_url_required" ||
    errorCode === "unresolved_feed_url" ||
    errorCode === "host_not_allowed" ||
    errorCode === "insecure_scheme";

  if (isPermanent) {
    return { delayMinutes: config.backoffMaxMinutes, openCircuitMinutes: null, markUnstable: true };
  }

  if (isBlockSignal && failures >= config.circuitBreakerThreshold) {
    return {
      delayMinutes,
      openCircuitMinutes: config.backoffMaxMinutes,
      markUnstable: true,
    };
  }

  if (failures >= config.circuitBreakerThreshold) {
    return { delayMinutes, openCircuitMinutes: delayMinutes, markUnstable: true };
  }

  return { delayMinutes, openCircuitMinutes: null, markUnstable: false };
}
