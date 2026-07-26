/**
 * Worker 진입점: HTTP / scheduled(cron) / queue 세 가지 핸들러.
 *
 * 파이프라인:
 *   20분 Cron → 기한이 된 채널 선택 → Queue → 수집·중복제거 → 규칙 필터
 *            → Queue → AI 분석 → JSON 검증 → Outbox → Telegram
 */

import type { AppConfig, Env } from "./env";
import type { Job } from "./types";
import { loadConfig } from "./env";
import { Repo } from "./db/repo";
import { createFetchContext } from "./sources/registry";
import { createTransport } from "./notify/telegram";
import { deliverOutboxEntry, drainOutbox } from "./notify/outbox";
import { ingestChannel } from "./pipeline/ingest";
import { planFetchJobs } from "./pipeline/scheduler";
import { processAnalysisJob } from "./pipeline/analyze-item";
import { log } from "./lib/log";
import { json } from "./lib/response";
import { handleAdminRequest } from "./admin/routes";

export default {
  // -------------------------------------------------------------------- HTTP
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = loadConfig(env);
    const url = new URL(request.url);

    // /health 는 인증 없이 접근 가능하지만 내부 정보를 노출하지 않는다.
    if (url.pathname === "/health") {
      return json({
        status: "ok",
        environment: config.environment,
        telegram_mode: config.telegramMode,
        time: new Date().toISOString(),
      });
    }

    if (url.pathname === "/") {
      return new Response("china-deal-monitor. 상태 확인은 /health, 관리 기능은 /admin/* (ADMIN_TOKEN 필요).", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname.startsWith("/admin/")) {
      return handleAdminRequest(request, env, config, ctx);
    }

    return json({ error: "not_found" }, 404);
  },

  // ---------------------------------------------------------------- Cron
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledTick(env, loadConfig(env)));
  },

  // --------------------------------------------------------------- Queue
  async queue(batch: MessageBatch<Job>, env: Env, _ctx: ExecutionContext): Promise<void> {
    const config = loadConfig(env);
    const repo = new Repo(env.DB);

    for (const message of batch.messages) {
      const job = message.body;
      const now = new Date();

      try {
        // idempotency: 같은 jobKey 는 한 번만 처리한다.
        const claimed = await repo.claimJob(job.jobKey, now);
        if (!claimed) {
          log("info", "queue.duplicate_skipped", { job_key: job.jobKey, type: job.type });
          message.ack();
          continue;
        }

        const handled = await handleJob(env, repo, config, job, now);
        if (handled.retry) {
          // 재시도하려면 idempotency 기록을 되돌려야 한다.
          await repo.releaseJob(job.jobKey);
          message.retry();
        } else {
          message.ack();
        }
      } catch (error) {
        log("error", "queue.job_failed", {
          job_key: job.jobKey,
          type: job.type,
          error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        });
        await repo.releaseJob(job.jobKey).catch(() => undefined);
        message.retry();
      }
    }
  },
};

// ---------------------------------------------------------------------------
// Cron tick
// ---------------------------------------------------------------------------

export async function runScheduledTick(env: Env, config: AppConfig): Promise<void> {
  const repo = new Repo(env.DB);
  const now = new Date();
  const ownerId = crypto.randomUUID();

  try {
    const plan = await planFetchJobs(repo, config, now, ownerId);

    for (const job of plan.enqueuedJobs) {
      await env.JOBS.send(job);
    }

    log("info", "cron.planned", {
      considered: plan.consideredChannels,
      enqueued: plan.enqueuedJobs.length,
      skipped_by_lease: plan.skippedByLease.length,
    });
  } catch (error) {
    log("error", "cron.plan_failed", {
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  }

  // 큐가 유실되거나 실패한 알림이 남아 있어도 여기서 복구된다.
  try {
    const transport = createTransport({
      mode: config.telegramMode,
      botToken: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_CHAT_ID,
    });
    const results = await drainOutbox(repo, transport, config, now, 10);
    if (results.length > 0) {
      log("info", "cron.outbox_drained", {
        total: results.length,
        delivered: results.filter((r) => r.delivered).length,
      });
    }
  } catch (error) {
    log("error", "cron.outbox_failed", {
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  }

  // 하루 한 번 정도만 정리하면 충분하므로 UTC 03시대에만 돈다.
  if (now.getUTCHours() === 3 && now.getUTCMinutes() < 20) {
    try {
      const cleaned = await repo.cleanup(now, config.retentionDaysSourceRuns, config.retentionDaysRawAnalysis);
      log("info", "cron.cleanup", cleaned as unknown as Record<string, unknown>);
    } catch (error) {
      log("warn", "cron.cleanup_failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Queue job 처리
// ---------------------------------------------------------------------------

async function handleJob(env: Env, repo: Repo, config: AppConfig, job: Job, now: Date): Promise<{ retry: boolean }> {
  switch (job.type) {
    case "fetch_channel": {
      const channel = await repo.getChannel(job.channelId);
      if (!channel) return { retry: false };

      const ctx = createFetchContext(config);
      try {
        const result = await ingestChannel(repo, config, channel, ctx, job.runId, now);

        for (const analysisJob of result.analysisJobs) {
          await env.JOBS.send(analysisJob);
        }
        return { retry: result.retryable };
      } finally {
        // lease 는 성공하든 실패하든 반드시 놓는다.
        await repo.releaseLease(job.channelId, channel.lease_owner ?? "").catch(() => undefined);
      }
    }

    case "analyze_item": {
      const result = await processAnalysisJob(env, repo, config, job.itemId, job.itemVersionId, now);

      if (result.outboxId !== null) {
        await env.JOBS.send({
          type: "deliver_outbox",
          jobKey: `deliver:${result.outboxId}`,
          outboxId: result.outboxId,
        });
      }
      return { retry: false };
    }

    case "deliver_outbox": {
      const transport = createTransport({
        mode: config.telegramMode,
        botToken: env.TELEGRAM_BOT_TOKEN,
        chatId: env.TELEGRAM_CHAT_ID,
      });
      await deliverOutboxEntry(repo, transport, config, job.outboxId, now);
      // 실패해도 Outbox 가 재시도를 관리하므로 큐를 다시 돌리지 않는다.
      return { retry: false };
    }

    default: {
      log("warn", "queue.unknown_job", { job: JSON.stringify(job).slice(0, 200) });
      return { retry: false };
    }
  }
}
