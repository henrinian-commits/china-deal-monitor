import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { planFailure, planFetchJobs } from "../src/pipeline/scheduler";
import { ingestChannel } from "../src/pipeline/ingest";
import { backoffMinutes } from "../src/lib/time";
import {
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

const NOW = new Date("2026-07-26T12:00:00Z");

beforeEach(resetDb);

describe("지수 백오프", () => {
  it("실패 횟수에 따라 2배씩 늘어난다", () => {
    expect(backoffMinutes(1, 5, 360)).toBe(5);
    expect(backoffMinutes(2, 5, 360)).toBe(10);
    expect(backoffMinutes(3, 5, 360)).toBe(20);
    expect(backoffMinutes(4, 5, 360)).toBe(40);
  });

  it("최대치를 넘지 않는다", () => {
    expect(backoffMinutes(20, 5, 360)).toBe(360);
    expect(backoffMinutes(100, 5, 360)).toBe(360);
  });
});

describe("기한이 된 채널 선택", () => {
  it("next_poll_at 이 지난 채널만 고른다", async () => {
    const dueId = await seedChannel({ channelSlug: "due", nextPollAt: "2026-07-26T11:00:00Z" });
    await seedChannel({ channelSlug: "future", nextPollAt: "2026-07-26T13:00:00Z" });
    const neverPolledId = await seedChannel({ channelSlug: "fresh", nextPollAt: null });

    const due = await repo().findDueChannels(NOW, 10);
    const ids = due.map((c) => c.id);

    expect(ids).toContain(dueId);
    expect(ids).toContain(neverPolledId);
    expect(ids).toHaveLength(2);
  });

  it("미검증 채널은 절대 고르지 않는다", async () => {
    await seedChannel({ channelSlug: "unverified", verificationStatus: "unverified", nextPollAt: null });
    await seedChannel({ channelSlug: "blocked", verificationStatus: "blocked", nextPollAt: null });
    await seedChannel({ channelSlug: "unstable", verificationStatus: "unstable", nextPollAt: null });

    expect(await repo().findDueChannels(NOW, 10)).toHaveLength(0);
  });

  it("비활성 채널과 비활성 사이트를 제외한다", async () => {
    await seedChannel({ channelSlug: "off", enabled: false, nextPollAt: null });
    await seedChannel({
      siteSlug: "nodeseek",
      baseUrl: "https://www.nodeseek.com",
      adapter: "generic_rss",
      siteEnabled: false,
      channelSlug: "情报",
      enabled: true,
      nextPollAt: null,
    });

    expect(await repo().findDueChannels(NOW, 10)).toHaveLength(0);
  });

  it("circuit breaker 가 열려 있으면 제외한다", async () => {
    const id = await seedChannel({ channelSlug: "tripped", nextPollAt: null });
    await env.DB.prepare(`UPDATE source_channels SET circuit_open_until = ?1 WHERE id = ?2`)
      .bind("2026-07-26T18:00:00Z", id)
      .run();

    expect(await repo().findDueChannels(NOW, 10)).toHaveLength(0);
  });

  it("우선순위가 높은 채널을 먼저 고른다", async () => {
    await seedChannel({ channelSlug: "p3", priority: 3, nextPollAt: null });
    const p1 = await seedChannel({ channelSlug: "p1", priority: 1, nextPollAt: null });

    const due = await repo().findDueChannels(NOW, 10);
    expect(due[0]?.id).toBe(p1);
  });

  it("한 번에 처리할 채널 수를 제한한다", async () => {
    for (let i = 0; i < 5; i++) {
      await seedChannel({ channelSlug: `ch${i}`, nextPollAt: null });
    }
    expect(await repo().findDueChannels(NOW, 2)).toHaveLength(2);
  });
});

describe("20/40/60분 주기", () => {
  it("성공 후 채널 주기만큼 next_poll_at 을 미룬다", async () => {
    const cases: [number, string][] = [
      [20, "2026-07-26T12:20:00Z"],
      [40, "2026-07-26T12:40:00Z"],
      [60, "2026-07-26T13:00:00Z"],
    ];

    for (const [interval, expected] of cases) {
      const id = await seedChannel({ channelSlug: `every${interval}`, pollIntervalMinutes: interval });
      await repo().markChannelSuccess(id, NOW, interval, { etag: null, lastModified: null, cursor: null });

      const channel = await loadChannel(id);
      expect(channel.next_poll_at).toBe(expected);
    }
  });

  it("5분 주기 설정이 남아 있지 않다", async () => {
    const { results } = await env.DB.prepare(
      `SELECT poll_interval_minutes FROM source_channels WHERE poll_interval_minutes < 20`,
    ).all();
    expect(results).toHaveLength(0);
  });

  it("성공하면 실패 횟수와 circuit breaker 를 초기화한다", async () => {
    const id = await seedChannel();
    await env.DB.prepare(
      `UPDATE source_channels SET consecutive_failures = 4, circuit_open_until = ?1, last_error_code = 'http_429' WHERE id = ?2`,
    )
      .bind("2026-07-26T18:00:00Z", id)
      .run();

    await repo().markChannelSuccess(id, NOW, 20, { etag: 'W/"x"', lastModified: null, cursor: "c1" });

    const channel = await loadChannel(id);
    expect(channel.consecutive_failures).toBe(0);
    expect(channel.circuit_open_until).toBeNull();
    expect(channel.last_error_code).toBeNull();
    expect(channel.etag).toBe('W/"x"');
  });
});

describe("lease (중복 실행 방지)", () => {
  it("두 실행이 동시에 같은 채널을 잡을 수 없다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();

    const [a, b] = await Promise.all([r.acquireLease(id, "worker-a", NOW), r.acquireLease(id, "worker-b", NOW)]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it("만료된 lease 는 다른 실행이 가져갈 수 있다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();

    await r.acquireLease(id, "worker-a", NOW, 10);
    const later = new Date("2026-07-26T12:30:00Z");
    expect(await r.acquireLease(id, "worker-b", later)).toBe(true);
  });

  it("release 하면 즉시 다시 잡을 수 있다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();

    await r.acquireLease(id, "worker-a", NOW);
    await r.releaseLease(id, "worker-a");
    expect(await r.acquireLease(id, "worker-b", NOW)).toBe(true);
  });

  it("lease 를 쥔 채널은 다음 실행의 작업 대상에서 빠진다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();
    const config = testConfig();

    const first = await planFetchJobs(r, config, NOW, "worker-a");
    const second = await planFetchJobs(r, config, NOW, "worker-b");

    expect(first.enqueuedJobs).toHaveLength(1);
    expect(first.enqueuedJobs[0]?.channelId).toBe(id);
    // 이미 lease 가 걸린 채널은 due 조회 단계에서 이미 제외된다.
    expect(second.consideredChannels).toBe(0);
    expect(second.enqueuedJobs).toHaveLength(0);
  });

  it("두 스케줄러가 동시에 같은 채널을 읽어도 작업은 하나만 생긴다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();
    const config = testConfig();

    // 같은 시점에 둘 다 due 목록을 읽는 경쟁 상황
    const [a, b] = await Promise.all([
      planFetchJobs(r, config, NOW, "worker-a"),
      planFetchJobs(r, config, NOW, "worker-b"),
    ]);

    const totalJobs = a.enqueuedJobs.length + b.enqueuedJobs.length;
    const totalSkipped = a.skippedByLease.length + b.skippedByLease.length;

    expect(totalJobs).toBe(1);
    expect(totalJobs + totalSkipped).toBe(a.consideredChannels + b.consideredChannels);
    expect([...a.enqueuedJobs, ...b.enqueuedJobs][0]?.channelId).toBe(id);
  });

  it("작업마다 고유한 jobKey 를 만든다", async () => {
    await seedChannel({ channelSlug: "a", nextPollAt: null });
    await seedChannel({ channelSlug: "b", nextPollAt: null });

    const plan = await planFetchJobs(repo(), testConfig(), NOW, "worker-a");
    const keys = plan.enqueuedJobs.map((j) => j.jobKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("실패 처리와 circuit breaker", () => {
  const config = testConfig({ circuitBreakerThreshold: 3, backoffBaseMinutes: 5, backoffMaxMinutes: 360 });

  it("첫 실패는 회로를 열지 않는다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);
    const plan = planFailure(channel, "http_429", config);

    expect(plan.openCircuitMinutes).toBeNull();
    expect(plan.markUnstable).toBe(false);
  });

  it("403/429 가 임계치만큼 반복되면 회로를 연다", async () => {
    const id = await seedChannel();
    await env.DB.prepare(`UPDATE source_channels SET consecutive_failures = 2 WHERE id = ?1`).bind(id).run();
    const channel = await loadChannel(id);

    const plan = planFailure(channel, "http_403", config);
    expect(plan.openCircuitMinutes).toBe(360);
    expect(plan.markUnstable).toBe(true);
  });

  it("재시도해도 소용없는 오류는 오래 미루고 unstable 로 표시한다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);

    for (const code of ["http_404", "feed_url_required", "unresolved_feed_url", "host_not_allowed"]) {
      const plan = planFailure(channel, code, config);
      expect(plan.delayMinutes).toBe(360);
      expect(plan.markUnstable).toBe(true);
    }
  });

  it("실패를 DB 에 반영하면 회로가 열리고 스케줄에서 빠진다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const r = repo();

    await r.markChannelFailure(id, NOW, "http_429", {
      delayMinutes: 20,
      openCircuitMinutes: 360,
      markUnstable: true,
    });

    const channel = await loadChannel(id);
    expect(channel.consecutive_failures).toBe(1);
    expect(channel.last_error_code).toBe("http_429");
    expect(channel.verification_status).toBe("unstable");
    expect(await r.findDueChannels(NOW, 10)).toHaveLength(0);
  });

  it("한 채널이 실패해도 다른 채널의 수집은 계속된다", async () => {
    const badId = await seedChannel({ channelSlug: "bad", nextPollAt: null });
    const goodId = await seedChannel({ channelSlug: "good", nextPollAt: null });
    const r = repo();
    const config2 = testConfig();

    const badCtx = makeFetchContext(stubFetch(() => new Response("nope", { status: 403 })));
    const goodCtx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const badResult = await ingestChannel(r, config2, await loadChannel(badId), badCtx, crypto.randomUUID(), NOW);
    const goodResult = await ingestChannel(r, config2, await loadChannel(goodId), goodCtx, crypto.randomUUID(), NOW);

    expect(badResult.ok).toBe(false);
    expect(badResult.errorCode).toBe("http_403");
    expect(goodResult.ok).toBe(true);
    expect(goodResult.itemsSeen).toBe(3);
  });
});

describe("수집 결과 기록", () => {
  it("source_runs 에 진단 정보를 남긴다", async () => {
    const id = await seedChannel({ nextPollAt: null });
    const runId = crypto.randomUUID();

    await ingestChannel(
      repo(),
      testConfig(),
      await loadChannel(id),
      makeFetchContext(stubFetch(() => xmlResponse(v2exFeed))),
      runId,
      NOW,
    );

    const runs = await repo().recentRuns(id, 5);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.item_count).toBe(3);
    expect(runs[0]?.parser_ok).toBe(1);
    expect(runs[0]?.error_code).toBeNull();
  });

  it("304 응답은 성공으로 처리하고 저장 항목이 없다", async () => {
    const id = await seedChannel({ nextPollAt: null });

    const result = await ingestChannel(
      repo(),
      testConfig(),
      await loadChannel(id),
      makeFetchContext(stubFetch(() => new Response(null, { status: 304 }))),
      crypto.randomUUID(),
      NOW,
    );

    expect(result.ok).toBe(true);
    expect(result.notModified).toBe(true);
    expect(result.itemsStored).toBe(0);
  });

  it("같은 피드를 두 번 수집해도 새 분석 작업이 생기지 않는다", async () => {
    const id = await seedChannel({ nextPollAt: null, threshold: 3 });
    const r = repo();
    const config = testConfig();
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const first = await ingestChannel(r, config, await loadChannel(id), ctx, crypto.randomUUID(), NOW);
    const second = await ingestChannel(
      r,
      config,
      await loadChannel(id),
      ctx,
      crypto.randomUUID(),
      new Date("2026-07-26T12:30:00Z"),
    );

    expect(first.analysisJobs.length).toBeGreaterThan(0);
    expect(second.analysisJobs).toHaveLength(0);
    expect(second.itemsStored).toBe(0);
  });
});
