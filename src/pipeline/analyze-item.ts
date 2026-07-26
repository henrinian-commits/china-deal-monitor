/**
 * 분석 단계: 규칙을 통과한 글 하나를 AI 로 분석하고 알림을 Outbox 에 넣는다.
 *
 * AI 가 없거나(설정/바인딩 부재), 예산이 소진됐거나, JSON 검증에 계속 실패하면
 * 무차별 전송하지 않는다. 규칙 점수가 매우 높은 소수만 "AI 요약 없음" 폴백으로 보내고
 * 나머지는 DB 에 보류 상태로 남긴다.
 */

import type { AppConfig, Env } from "../env";
import type { Repo } from "../db/repo";
import type { RuleResult } from "../types";
import { analyzeItem, isAiBudgetExhausted } from "../analysis/analyze";
import { PROMPT_VERSION, SCHEMA_VERSION } from "../analysis/schema";
import { createModelClient } from "../analysis/model";
import { buildDedupeKey } from "../notify/outbox";
import { qualifiesForFallback } from "../rules/prefilter";
import { renderDealMessage, renderFallbackMessage, type RenderContext } from "../notify/render";
import { log } from "../lib/log";

export interface AnalyzeItemResult {
  itemId: number;
  status: string;
  notificationQueued: boolean;
  outboxId: number | null;
  reason: string;
}

/**
 * 이미 저장된 글을 현재 설정으로 다시 분석한다. (모델 교체 후 품질 비교/복구용)
 *
 * `analyses` 에는 매번 새 행이 쌓이므로 이력이 보존된다.
 * notify=false(기본) 면 알림은 만들지 않는다 — 같은 글로 두 번 알리지 않기 위해서다.
 */
export async function reanalyzeItem(
  env: Env,
  repo: Repo,
  config: AppConfig,
  itemId: number,
  now: Date,
  notify = false,
): Promise<{ itemId: number; status: string; model: string; titleKo: string | null; summaryKo: string | null }> {
  const item = await repo.getItem(itemId);
  if (!item) return { itemId, status: "missing", model: config.aiModel, titleKo: null, summaryKo: null };

  const channel = await repo.getChannel(Number(item.source_channel_id));
  if (!channel) return { itemId, status: "missing_channel", model: config.aiModel, titleKo: null, summaryKo: null };

  const client = createModelClient(env, config);
  if (!client) return { itemId, status: "no_model", model: config.aiModel, titleKo: null, summaryKo: null };

  const latestVersion = await repo.getLatestItemVersion(itemId);
  const body =
    (latestVersion?.body_raw as string | null) ?? (latestVersion?.excerpt_raw as string | null) ?? null;

  const outcome = await analyzeItem(client, config, {
    siteName: channel.site.display_name,
    channelName: channel.display_name,
    title: String(item.title_raw ?? ""),
    body,
    url: String(item.canonical_url ?? ""),
    isPromotionalChannel: channel.is_promotional === 1,
  });

  await repo.bumpUsage(now, {
    aiCalls: outcome.callCount,
    aiInputTokens: outcome.inputTokens ?? 0,
    aiOutputTokens: outcome.outputTokens ?? 0,
  });

  await repo.insertAnalysis({
    analysisUid: `reanalyze-item${itemId}-${crypto.randomUUID()}`,
    itemId,
    itemVersionId: latestVersion ? Number(latestVersion.id) : null,
    provider: client.provider,
    modelId: client.modelId,
    promptVersion: PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    rawOutput: outcome.rawOutput,
    validatedJson: outcome.analysis ? JSON.stringify(outcome.analysis) : null,
    ruleScore: item.rule_score === null ? null : Number(item.rule_score),
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    status: outcome.status,
    errorCode: outcome.errorCode,
  });

  if (notify && outcome.analysis?.relevant) {
    const message = renderDealMessage(outcome.analysis, {
      siteName: channel.site.display_name,
      channelName: channel.display_name,
      postUrl: String(item.canonical_url ?? ""),
      isPromotionalChannel: channel.is_promotional === 1,
      ruleScore: item.rule_score === null ? null : Number(item.rule_score),
    });
    await repo.enqueueNotification({
      dedupeKey: `telegram:reanalyze:item${itemId}:${config.aiModel}`,
      itemId,
      analysisId: null,
      itemVersionId: latestVersion ? Number(latestVersion.id) : null,
      destination: "telegram",
      payload: JSON.stringify({ text: message }),
      kind: "deal",
      now,
    });
  }

  return {
    itemId,
    status: outcome.status,
    model: client.modelId,
    titleKo: outcome.analysis?.title_ko ?? null,
    summaryKo: outcome.analysis?.summary_ko ?? null,
  };
}

export async function processAnalysisJob(
  env: Env,
  repo: Repo,
  config: AppConfig,
  itemId: number,
  itemVersionId: number,
  now: Date,
): Promise<AnalyzeItemResult> {
  const item = await repo.getItem(itemId);
  if (!item) {
    return { itemId, status: "missing", notificationQueued: false, outboxId: null, reason: "item 없음" };
  }

  const channel = await repo.getChannel(Number(item.source_channel_id));
  if (!channel) {
    return { itemId, status: "missing_channel", notificationQueued: false, outboxId: null, reason: "channel 없음" };
  }

  const version = itemVersionId > 0 ? await repo.getItemVersion(itemVersionId) : null;

  const title = String(item.title_raw ?? "");
  const body = (version?.body_raw as string | null) ?? (version?.excerpt_raw as string | null) ?? null;
  const url = String(item.canonical_url ?? "");

  const renderCtx: RenderContext = {
    siteName: channel.site.display_name,
    channelName: channel.display_name,
    postUrl: url,
    isPromotionalChannel: channel.is_promotional === 1,
    ruleScore: item.rule_score === null ? null : Number(item.rule_score),
  };

  const rule: RuleResult = {
    score: Number(item.rule_score ?? 0),
    matched_positive: [],
    matched_negative: [],
    reason: String(item.rule_reason ?? ""),
    should_analyze: true,
    threshold: channel.prefilter_threshold,
  };

  // --- 예산 확인 ---
  const usage = await repo.getUsage(now);
  const budgetExhausted = isAiBudgetExhausted(
    { aiCallsToday: usage.ai_calls, telegramSendsToday: usage.telegram_sends },
    config,
  );

  const client = budgetExhausted ? null : createModelClient(env, config);

  if (!client) {
    const reason = budgetExhausted ? "budget" : "ai_failure";
    const status = budgetExhausted ? "deferred_budget" : "failed";
    await repo.setAnalysisStatus(itemId, status);

    // 아주 높은 점수만 요약 없이 전달한다.
    if (qualifiesForFallback(rule)) {
      const outboxId = await queueFallback(repo, itemId, itemVersionId, title, renderCtx, rule, reason, now);
      return {
        itemId,
        status,
        notificationQueued: outboxId !== null,
        outboxId,
        reason: budgetExhausted ? "AI 예산 소진 — 폴백 알림" : "AI 사용 불가 — 폴백 알림",
      };
    }

    log("info", "analyze.deferred", { item_id: itemId, reason, rule_score: rule.score });
    return {
      itemId,
      status,
      notificationQueued: false,
      outboxId: null,
      reason: budgetExhausted ? "AI 예산 소진 — 보류" : "AI 사용 불가 — 보류",
    };
  }

  // --- 분석 실행 ---
  await repo.setAnalysisStatus(itemId, "analyzing");

  const outcome = await analyzeItem(client, config, {
    siteName: channel.site.display_name,
    channelName: channel.display_name,
    title,
    body,
    url,
    isPromotionalChannel: channel.is_promotional === 1,
  });

  await repo.bumpUsage(now, {
    aiCalls: outcome.callCount,
    aiInputTokens: outcome.inputTokens ?? 0,
    aiOutputTokens: outcome.outputTokens ?? 0,
  });

  const analysisId = await repo.insertAnalysis({
    analysisUid: `item${itemId}-v${itemVersionId}-${crypto.randomUUID()}`,
    itemId,
    itemVersionId: itemVersionId > 0 ? itemVersionId : null,
    provider: client.provider,
    modelId: client.modelId,
    promptVersion: PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    rawOutput: outcome.rawOutput,
    validatedJson: outcome.analysis ? JSON.stringify(outcome.analysis) : null,
    ruleScore: rule.score,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    status: outcome.status,
    errorCode: outcome.errorCode,
  });

  // --- 분석 실패 ---
  if (!outcome.analysis) {
    await repo.setAnalysisStatus(itemId, "failed");
    log("warn", "analyze.invalid", {
      item_id: itemId,
      status: outcome.status,
      error_code: outcome.errorCode,
      issues: outcome.issues.slice(0, 3),
    });

    if (qualifiesForFallback(rule)) {
      const outboxId = await queueFallback(repo, itemId, itemVersionId, title, renderCtx, rule, "ai_failure", now);
      return {
        itemId,
        status: outcome.status,
        notificationQueued: outboxId !== null,
        outboxId,
        reason: "AI 결과가 스키마를 통과하지 못함 — 폴백 알림",
      };
    }

    return {
      itemId,
      status: outcome.status,
      notificationQueued: false,
      outboxId: null,
      reason: "AI 결과가 스키마를 통과하지 못함 — 보류",
    };
  }

  // --- 관련 없음으로 판정 ---
  const analysis = outcome.analysis;
  if (!analysis.relevant) {
    await repo.setAnalysisStatus(itemId, "analyzed");
    return {
      itemId,
      status: outcome.status,
      notificationQueued: false,
      outboxId: null,
      reason: "AI 가 혜택과 무관하다고 판정",
    };
  }

  // --- 저장 + 알림 대기열 ---
  await repo.insertPostClaims(itemId, analysisId, analysis.post_claims);
  await repo.insertDeal({
    itemId,
    analysisId,
    category: analysis.category,
    titleKo: analysis.title_ko,
    summaryKo: analysis.summary_ko,
    eligibility: analysis.eligibility,
    risks: analysis.risks,
    officialUrlCandidates: analysis.official_url_candidates,
    isPromotional: analysis.is_promotional || channel.is_promotional === 1,
    deadlineText: analysis.deadline.text,
    deadlineAt: analysis.deadline.at,
    deadlineTimezone: analysis.deadline.timezone,
    deadlinePrecision: analysis.deadline.precision,
    confidence: analysis.classification_confidence,
  });

  const message = renderDealMessage(analysis, renderCtx);
  const outboxId = await repo.enqueueNotification({
    dedupeKey: buildDedupeKey({ itemId, itemVersionId, destination: "telegram", kind: "deal" }),
    itemId,
    analysisId,
    itemVersionId: itemVersionId > 0 ? itemVersionId : null,
    destination: "telegram",
    payload: JSON.stringify({ text: message }),
    kind: "deal",
    now,
  });

  await repo.setAnalysisStatus(itemId, "analyzed");

  return {
    itemId,
    status: outcome.status,
    notificationQueued: outboxId !== null,
    outboxId,
    reason: outboxId === null ? "이미 알림이 대기열에 있음 (중복 방지)" : "알림 대기열에 추가",
  };
}

async function queueFallback(
  repo: Repo,
  itemId: number,
  itemVersionId: number,
  title: string,
  ctx: RenderContext,
  rule: RuleResult,
  reason: "budget" | "ai_failure",
  now: Date,
): Promise<number | null> {
  const message = renderFallbackMessage({ title, ctx, ruleReason: rule.reason, reason });
  return repo.enqueueNotification({
    dedupeKey: buildDedupeKey({ itemId, itemVersionId, destination: "telegram", kind: "fallback" }),
    itemId,
    analysisId: null,
    itemVersionId: itemVersionId > 0 ? itemVersionId : null,
    destination: "telegram",
    payload: JSON.stringify({ text: message }),
    kind: "fallback",
    now,
  });
}
