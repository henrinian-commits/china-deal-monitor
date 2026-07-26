/**
 * 관리·진단 엔드포인트.
 *
 * 보안:
 *   - 전부 ADMIN_TOKEN 이 필요하다. secret 이 설정되지 않았으면 운영에서는 아예 막는다.
 *   - 토큰 비교는 길이에 따라 시간이 달라지지 않도록 상수 시간 비교를 쓴다.
 *   - DIAGNOSTICS_ENABLED=false 면 진단 경로를 끈다.
 *
 * 제공 기능:
 *   POST /admin/probe            소스 접근성 진단 (Phase 0)
 *   POST /admin/channels/enable  검증된 채널 활성화 / 비활성화
 *   POST /admin/run              cron tick 을 수동으로 1회 실행
 *   GET  /admin/status           채널 상태와 최근 실행 요약
 *   GET  /admin/channels         채널 목록
 */

import type { AppConfig, Env } from "../env";
import { Repo } from "../db/repo";
import { createFetchContext } from "../sources/registry";
import { probeChannels } from "../pipeline/probe";
import { json } from "../lib/response";
import { log } from "../lib/log";

export async function handleAdminRequest(
  request: Request,
  env: Env,
  config: AppConfig,
  _ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  if (!config.diagnosticsEnabled) {
    return json({ error: "diagnostics_disabled" }, 404);
  }

  if (!env.ADMIN_TOKEN) {
    // 운영에서 실수로 열려 있지 않도록, secret 이 없으면 기능 자체를 끈다.
    return json(
      {
        error: "admin_token_not_configured",
        hint: "`npx wrangler secret put ADMIN_TOKEN` 으로 먼저 비밀 토큰을 설정하세요.",
      },
      503,
    );
  }

  if (!isAuthorized(request, env.ADMIN_TOKEN)) {
    return json({ error: "unauthorized" }, 401);
  }

  const repo = new Repo(env.DB);
  const now = new Date();

  try {
    switch (`${request.method} ${url.pathname}`) {
      case "GET /admin/channels":
        return json({ channels: await listChannelSummary(repo) });

      case "GET /admin/status":
        return json(await buildStatus(repo, config, now));

      case "POST /admin/probe":
        return await handleProbe(request, repo, config, now);

      case "POST /admin/channels/enable":
        return await handleEnable(request, repo, now);

      case "POST /admin/run":
        return await handleManualRun(env, config);

      case "POST /admin/reanalyze":
        return await handleReanalyze(request, env, repo, config, now);

      default:
        return json({ error: "not_found" }, 404);
    }
  } catch (error) {
    log("error", "admin.failed", {
      path: url.pathname,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
    return json({ error: "internal_error" }, 500);
  }
}

/** Authorization: Bearer <token> 또는 X-Admin-Token 헤더를 받는다. */
function isAuthorized(request: Request, expected: string): boolean {
  const bearer = request.headers.get("authorization");
  const headerToken = request.headers.get("x-admin-token");

  const provided = bearer?.toLowerCase().startsWith("bearer ") ? bearer.slice(7).trim() : (headerToken ?? "");

  return timingSafeEqual(provided, expected);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function handleProbe(request: Request, repo: Repo, config: AppConfig, now: Date): Promise<Response> {
  const body = await readJsonBody(request);
  const siteSlug = typeof body.site === "string" ? body.site : undefined;
  const channelIds = Array.isArray(body.channel_ids)
    ? body.channel_ids.filter((v): v is number => typeof v === "number")
    : undefined;
  const limit = typeof body.limit === "number" ? body.limit : 5;

  const ctx = createFetchContext(config);
  const reports = await probeChannels(repo, config, ctx, now, { siteSlug, channelIds, limit });

  return json({
    probed: reports.length,
    note: "verified 로 바뀐 채널도 자동으로 켜지지 않습니다. POST /admin/channels/enable 로 직접 켜야 합니다.",
    reports: reports.map((report) => ({
      channel_id: report.channelId,
      site: report.site,
      channel: report.channel,
      adapter: report.adapter,
      previous_status: report.previousStatus,
      new_status: report.newStatus,
      enabled: report.enabled,
      http_status: report.result.status,
      latency_ms: report.result.latencyMs,
      content_type: report.result.contentType,
      response_bytes: report.result.responseBytes,
      parser_ok: report.result.parserOk,
      item_count: report.result.itemCount,
      etag: report.result.etag,
      last_modified: report.result.lastModified,
      error_code: report.result.errorCode,
      resolved_url: report.result.resolvedUrl,
      note: report.result.note ?? null,
    })),
  });
}

async function handleEnable(request: Request, repo: Repo, now: Date): Promise<Response> {
  const body = await readJsonBody(request);
  const channelIds = Array.isArray(body.channel_ids)
    ? body.channel_ids.filter((v): v is number => typeof v === "number")
    : [];
  const enabled = body.enabled !== false;

  if (channelIds.length === 0) {
    return json({ error: "channel_ids 가 필요합니다." }, 400);
  }

  const results: { channel_id: number; changed: boolean; reason: string }[] = [];
  for (const id of channelIds) {
    const changed = await repo.setChannelEnabled(id, enabled, now);
    results.push({
      channel_id: id,
      changed,
      reason: changed
        ? enabled
          ? "활성화됨"
          : "비활성화됨"
        : enabled
          ? "verification_status 가 'verified' 가 아니라 켜지 않았습니다. 먼저 /admin/probe 를 통과해야 합니다."
          : "변경 사항 없음",
    });
  }

  return json({ results });
}

/**
 * 이미 저장된 글을 현재 설정(AI_MODEL 등)으로 다시 분석한다.
 * 모델을 바꾼 뒤 품질을 비교하거나, 일시적 장애로 실패한 건을 되살릴 때 쓴다.
 *
 * 알림 중복을 막기 위해 기본적으로 알림은 만들지 않고 분석 결과만 남긴다.
 * (notify: true 를 주면 알림까지 만든다)
 */
async function handleReanalyze(
  request: Request,
  env: Env,
  repo: Repo,
  config: AppConfig,
  now: Date,
): Promise<Response> {
  const body = await readJsonBody(request);
  const itemIds = Array.isArray(body.item_ids)
    ? body.item_ids.filter((v): v is number => typeof v === "number").slice(0, 10)
    : [];
  const notify = body.notify === true;

  if (itemIds.length === 0) {
    return json({ error: "item_ids 가 필요합니다. (한 번에 최대 10건)" }, 400);
  }

  const { reanalyzeItem } = await import("../pipeline/analyze-item");
  const results = [];

  for (const itemId of itemIds) {
    try {
      results.push(await reanalyzeItem(env, repo, config, itemId, now, notify));
    } catch (error) {
      results.push({
        itemId,
        status: "error",
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }

  return json({ model: config.aiModel, provider: config.aiProvider, results });
}

async function handleManualRun(env: Env, config: AppConfig): Promise<Response> {
  // 순환 import 를 피하기 위해 동적으로 가져온다.
  const { runScheduledTick } = await import("../index");
  await runScheduledTick(env, config);
  return json({ ok: true, note: "cron tick 을 1회 실행했습니다. 결과는 /admin/status 에서 확인하세요." });
}

async function listChannelSummary(repo: Repo): Promise<Record<string, unknown>[]> {
  const channels = await repo.listChannels();
  return channels.map((channel) => ({
    id: channel.id,
    site: channel.site.slug,
    site_enabled: channel.site.enabled === 1,
    channel: channel.slug,
    display_name: channel.display_name,
    adapter: channel.site.adapter,
    channel_type: channel.channel_type,
    priority: channel.priority,
    poll_interval_minutes: channel.poll_interval_minutes,
    prefilter_threshold: channel.prefilter_threshold,
    is_promotional: channel.is_promotional === 1,
    is_safety_net: channel.is_safety_net === 1,
    title_only: channel.title_only === 1,
    enabled: channel.enabled === 1,
    verification_status: channel.verification_status,
    feed_url: channel.feed_url,
    next_poll_at: channel.next_poll_at,
    last_success_at: channel.last_success_at,
    consecutive_failures: channel.consecutive_failures,
    last_error_code: channel.last_error_code,
    circuit_open_until: channel.circuit_open_until,
  }));
}

async function buildStatus(repo: Repo, config: AppConfig, now: Date): Promise<Record<string, unknown>> {
  const channels = await repo.listChannels();
  const usage = await repo.getUsage(now);
  const dueOutbox = await repo.findDueOutbox(now, 50);

  const enabled = channels.filter((c) => c.enabled === 1);
  const verified = channels.filter((c) => c.verification_status === "verified");
  const blocked = channels.filter((c) => c.verification_status === "blocked");
  const circuitOpen = channels.filter(
    (c) => c.circuit_open_until !== null && Date.parse(c.circuit_open_until) > now.getTime(),
  );

  return {
    environment: config.environment,
    telegram_mode: config.telegramMode,
    ai_provider: config.aiProvider,
    ai_model: config.aiModel,
    budgets: {
      max_ai_calls_per_day: config.maxAiCallsPerDay,
      max_telegram_sends_per_day: config.maxTelegramSendsPerDay,
    },
    usage_today: usage,
    channels: {
      total: channels.length,
      enabled: enabled.length,
      verified: verified.length,
      blocked: blocked.length,
      circuit_open: circuitOpen.map((c) => ({ id: c.id, site: c.site.slug, channel: c.slug })),
    },
    outbox_pending: dueOutbox.length,
  };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = (await request.json()) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
