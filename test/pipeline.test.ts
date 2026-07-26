import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { processAnalysisJob } from "../src/pipeline/analyze-item";
import { ingestChannel } from "../src/pipeline/ingest";
import { decideStatus, probeChannels } from "../src/pipeline/probe";
import { drainOutbox } from "../src/notify/outbox";
import { DryRunTransport } from "../src/notify/telegram";
import type { Env } from "../src/env";
import type { ProbeResult } from "../src/types";
import {
  jsonResponse,
  loadChannel,
  makeFetchContext,
  repo,
  resetDb,
  seedChannel,
  stubFetch,
  testConfig,
  xmlResponse,
} from "./helpers";
import { v2exPromotionsFeed as v2exFeed } from "./fixtures/v2ex-promotions";
import discourseCategories from "./fixtures/discourse-categories.json";
import discourseCategory from "./fixtures/discourse-category.json";

const NOW = new Date("2026-07-26T12:00:00Z");

beforeEach(resetDb);

describe("Phase 0 probe", () => {
  it("성공하면 verified 로 바꾸고 검증된 URL 을 저장한다", async () => {
    const id = await seedChannel({ verificationStatus: "unverified", enabled: false });
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const reports = await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });

    expect(reports[0]?.newStatus).toBe("verified");
    const channel = await loadChannel(id);
    expect(channel.verification_status).toBe("verified");
    expect(channel.feed_url).toBe("https://www.v2ex.com/feed/promotions.xml");
  });

  it("probe 는 채널을 자동으로 켜지 않는다", async () => {
    const id = await seedChannel({ verificationStatus: "unverified", enabled: false });
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });

    expect((await loadChannel(id)).enabled).toBe(0);
    expect(await repo().findDueChannels(NOW, 10)).toHaveLength(0);
  });

  it("403 은 blocked 으로 기록한다", async () => {
    const id = await seedChannel({ verificationStatus: "unverified", enabled: false });
    const ctx = makeFetchContext(stubFetch(() => new Response("no", { status: 403 })));

    const reports = await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });
    expect(reports[0]?.newStatus).toBe("blocked");
  });

  it("검증되지 않은 URL 은 저장하지 않는다", async () => {
    const id = await seedChannel({
      verificationStatus: "unverified",
      enabled: false,
      feedUrl: null,
      externalKey: "openai",
    });
    const ctx = makeFetchContext(stubFetch(() => new Response("no", { status: 500 })));

    await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });

    const channel = await loadChannel(id);
    expect(channel.feed_url).toBeNull();
    expect(channel.verification_status).toBe("unstable");
  });

  it("한 채널의 예외가 나머지 진단을 막지 않는다", async () => {
    const bad = await seedChannel({ channelSlug: "bad", verificationStatus: "unverified", enabled: false });
    const good = await seedChannel({ channelSlug: "good", verificationStatus: "unverified", enabled: false });

    let call = 0;
    const ctx = makeFetchContext(
      stubFetch(() => {
        call++;
        if (call === 1) throw new Error("네트워크 붕괴");
        return xmlResponse(v2exFeed);
      }),
    );

    const reports = await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [bad, good] });
    expect(reports).toHaveLength(2);
    expect(reports[1]?.newStatus).toBe("verified");
  });

  it("probe 결과를 source_runs 에 남긴다", async () => {
    const id = await seedChannel({ verificationStatus: "unverified", enabled: false });
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });

    const runs = await repo().recentRuns(id, 5);
    expect(runs[0]?.kind).toBe("probe");
    expect(runs[0]?.item_count).toBe(3);
  });

  it("Discourse 채널은 카테고리를 찾아야 verified 가 된다", async () => {
    const id = await seedChannel({
      siteSlug: "linuxdo",
      baseUrl: "https://linux.do",
      adapter: "discourse",
      channelSlug: "welfare",
      externalKey: "福利羊毛",
      feedUrl: null,
      channelType: "category",
      verificationStatus: "unverified",
      enabled: false,
    });

    const ctx = makeFetchContext(
      stubFetch((url) => {
        if (url.includes("/categories.json")) return jsonResponse(discourseCategories);
        if (url.includes("/c/welfare/36.json")) return jsonResponse(discourseCategory);
        return new Response("nope", { status: 404 });
      }),
    );

    await probeChannels(repo(), testConfig(), ctx, NOW, { channelIds: [id] });

    const channel = await loadChannel(id);
    expect(channel.verification_status).toBe("verified");
    expect(channel.feed_url).toBe("https://linux.do/c/welfare/36.json");
  });

  it("판정 규칙", () => {
    const base: ProbeResult = {
      ok: true,
      status: 200,
      latencyMs: 100,
      contentType: "application/xml",
      responseBytes: 1000,
      parserOk: true,
      itemCount: 5,
      etag: null,
      lastModified: null,
      errorCode: null,
      resolvedUrl: "https://x.com/feed",
    };

    expect(decideStatus(base)).toBe("verified");
    expect(decideStatus({ ...base, status: 403, ok: false })).toBe("blocked");
    expect(decideStatus({ ...base, status: 429, ok: false })).toBe("blocked");
    expect(decideStatus({ ...base, ok: false, parserOk: false, errorCode: "feed_url_required" })).toBe("unverified");
    expect(decideStatus({ ...base, ok: false, parserOk: false, itemCount: 0 })).toBe("unstable");
    // 응답은 왔지만 항목이 0개면 검증된 것으로 보지 않는다
    expect(decideStatus({ ...base, itemCount: 0, parserOk: false })).toBe("unstable");
  });
});

describe("AI 예산 소진 시 degrade", () => {
  /** 규칙 점수가 아주 높은 글 하나를 저장하고 분석 대기 상태로 만든다. */
  async function seedAnalyzableItem(ruleScore = 12): Promise<{ itemId: number; versionId: number }> {
    const channelId = await seedChannel({ nextPollAt: null, threshold: 3 });
    const channel = await loadChannel(channelId);
    const saved = await repo().storeItem(
      channel,
      {
        externalId: "5001",
        canonicalUrl: "https://www.v2ex.com/t/5001",
        title: "OpenAI API 免费额度 限时领取",
        author: "a",
        postedAt: NOW.toISOString(),
        excerpt: "免费 额度",
        body: "OpenAI 免费 API credits 限时",
      },
      {
        score: ruleScore,
        matched_positive: [],
        matched_negative: [],
        reason: `점수 ${ruleScore} >= 기준 3`,
        should_analyze: true,
        threshold: 3,
      },
      NOW,
    );
    return { itemId: saved.itemId, versionId: saved.itemVersionId };
  }

  it("예산이 남아도 AI 설정이 none 이면 호출하지 않는다", async () => {
    const { itemId, versionId } = await seedAnalyzableItem();
    const config = testConfig({ aiProvider: "none" });

    const result = await processAnalysisJob(env as unknown as Env, repo(), config, itemId, versionId, NOW);

    expect((await repo().getUsage(NOW)).ai_calls).toBe(0);
    expect(result.status).toBe("failed");
  });

  it("예산이 소진되면 AI 를 호출하지 않고 상태를 보류로 남긴다", async () => {
    // 폴백 기준(기준점수 3 + 4 = 7)에 못 미치는 점수
    const { itemId, versionId } = await seedAnalyzableItem(5);
    const r = repo();
    await r.bumpUsage(NOW, { aiCalls: 50 });

    const result = await processAnalysisJob(
      env as unknown as Env,
      r,
      testConfig({ maxAiCallsPerDay: 50 }),
      itemId,
      versionId,
      NOW,
    );

    expect(result.status).toBe("deferred_budget");
    expect(result.notificationQueued).toBe(false);

    const item = await r.getItem(itemId);
    expect(item?.analysis_status).toBe("deferred_budget");
  });

  it("예산이 소진돼도 점수가 아주 높으면 요약 없이 알린다", async () => {
    const { itemId, versionId } = await seedAnalyzableItem(12); // 기준 3 + 4 이상
    const r = repo();
    await r.bumpUsage(NOW, { aiCalls: 50 });

    const result = await processAnalysisJob(
      env as unknown as Env,
      r,
      testConfig({ maxAiCallsPerDay: 50 }),
      itemId,
      versionId,
      NOW,
    );

    expect(result.notificationQueued).toBe(true);

    const outbox = await r.getOutbox(result.outboxId!);
    const payload = JSON.parse(String(outbox?.payload)) as { text: string };
    expect(payload.text).toContain("[AI 요약 없음]");
    expect(payload.text).toContain("한도를 모두 써서");
    expect(outbox?.kind).toBe("fallback");
  });

  it("폴백 알림도 중복 전송되지 않는다", async () => {
    const { itemId, versionId } = await seedAnalyzableItem(12);
    const r = repo();
    await r.bumpUsage(NOW, { aiCalls: 50 });
    const config = testConfig({ maxAiCallsPerDay: 50 });

    await processAnalysisJob(env as unknown as Env, r, config, itemId, versionId, NOW);
    const second = await processAnalysisJob(env as unknown as Env, r, config, itemId, versionId, NOW);

    expect(second.notificationQueued).toBe(false);

    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM notification_outbox`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });
});

describe("수집 → 알림 전체 흐름", () => {
  it("같은 피드를 두 번 처리해도 알림이 중복되지 않는다", async () => {
    const channelId = await seedChannel({ nextPollAt: null, threshold: 3 });
    const r = repo();
    const config = testConfig({ maxAiCallsPerDay: 0 }); // AI 없이 폴백 경로로 확인
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    for (let i = 0; i < 2; i++) {
      const result = await ingestChannel(
        r,
        config,
        await loadChannel(channelId),
        ctx,
        crypto.randomUUID(),
        new Date(NOW.getTime() + i * 3_600_000),
      );

      for (const job of result.analysisJobs) {
        await processAnalysisJob(env as unknown as Env, r, config, job.itemId, job.itemVersionId, NOW);
      }
    }

    const transport = new DryRunTransport();
    await drainOutbox(r, transport, config, NOW, 50);
    await drainOutbox(r, transport, config, NOW, 50);

    const items = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items`).first<{ n: number }>();
    const outbox = await env.DB.prepare(`SELECT COUNT(*) AS n FROM notification_outbox`).first<{ n: number }>();

    expect(items?.n).toBe(3);
    // 규칙을 통과한 글에 대해서만, 그리고 각각 한 번만 알림이 만들어진다.
    expect(outbox?.n).toBeLessThanOrEqual(3);
    expect(transport.sent.length).toBe(outbox?.n);
  });

  it("질문 글은 알림까지 가지 않는다", async () => {
    const channelId = await seedChannel({ nextPollAt: null, threshold: 3 });
    const r = repo();
    const config = testConfig();
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    await ingestChannel(r, config, await loadChannel(channelId), ctx, crypto.randomUUID(), NOW);

    const question = await env.DB.prepare(
      `SELECT analysis_status FROM items WHERE canonical_url LIKE '%1110003%'`,
    ).first<{ analysis_status: string }>();

    expect(question?.analysis_status).toBe("skipped_by_rules");
  });
});

describe("정리 작업", () => {
  it("오래된 run 을 지우고 raw 출력을 비운다", async () => {
    const channelId = await seedChannel();
    const r = repo();

    await r.startRun("old-run", channelId, "fetch", new Date("2026-01-01T00:00:00Z"));
    await r.startRun("new-run", channelId, "fetch", NOW);

    const result = await r.cleanup(NOW, 14, 30);

    expect(result.runsDeleted).toBe(1);
    const remaining = await env.DB.prepare(`SELECT COUNT(*) AS n FROM source_runs`).first<{ n: number }>();
    expect(remaining?.n).toBe(1);
  });
});
