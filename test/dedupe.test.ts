import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildIdentityKey, contentHash, normalizeUrl } from "../src/lib/hash";
import { evaluateRules, channelProfile, toPrefilterInput } from "../src/rules/prefilter";
import { buildDedupeKey } from "../src/notify/outbox";
import { loadChannel, makeItem, repo, resetDb, seedChannel } from "./helpers";
import type { RuleResult } from "../src/types";

const NOW = new Date("2026-07-26T12:00:00Z");

const passingRule: RuleResult = {
  score: 10,
  matched_positive: ["무료(免费)"],
  matched_negative: [],
  reason: "테스트",
  should_analyze: true,
  threshold: 3,
};

beforeEach(resetDb);

describe("URL 정규화", () => {
  it("추적 파라미터를 제거한다", () => {
    expect(normalizeUrl("https://www.v2ex.com/t/1?utm_source=x&spm=y")).toBe("https://v2ex.com/t/1");
  });

  it("www, 대소문자, 해시, 끝 슬래시를 통일한다", () => {
    expect(normalizeUrl("HTTPS://WWW.V2EX.com/t/1/#reply3")).toBe("https://v2ex.com/t/1");
  });

  it("쿼리 파라미터 순서가 달라도 같은 결과를 준다", () => {
    expect(normalizeUrl("https://a.com/x?b=2&a=1")).toBe(normalizeUrl("https://a.com/x?a=1&b=2"));
  });

  it("파싱할 수 없는 값은 예외 없이 원본을 준다", () => {
    expect(normalizeUrl("  not a url  ")).toBe("not a url");
  });
});

describe("identity_key", () => {
  it("external ID 가 있으면 site/channel/external_id 로 만든다", async () => {
    const key = await buildIdentityKey({
      siteSlug: "v2ex",
      channelSlug: "promotions",
      externalId: "1001",
      canonicalUrl: "https://www.v2ex.com/t/1001",
    });
    expect(key).toBe("v2ex/promotions/id:1001");
  });

  it("external ID 가 없으면 정규화 URL 해시를 쓴다", async () => {
    const key = await buildIdentityKey({
      siteSlug: "v2ex",
      channelSlug: "promotions",
      externalId: null,
      canonicalUrl: "https://www.v2ex.com/t/1001?utm_source=x",
    });
    expect(key).toMatch(/^v2ex\/promotions\/url:[0-9a-f]{64}$/);
  });

  it("빈 문자열 external ID 는 URL 해시로 넘어간다", async () => {
    const key = await buildIdentityKey({
      siteSlug: "v2ex",
      channelSlug: "promotions",
      externalId: "   ",
      canonicalUrl: "https://www.v2ex.com/t/1001",
    });
    expect(key).toContain("url:");
  });

  it("URL 표기만 다른 같은 글은 같은 키를 만든다", async () => {
    const a = await buildIdentityKey({
      siteSlug: "v2ex",
      channelSlug: "promotions",
      externalId: null,
      canonicalUrl: "https://www.v2ex.com/t/1001?utm_source=rss",
    });
    const b = await buildIdentityKey({
      siteSlug: "v2ex",
      channelSlug: "promotions",
      externalId: null,
      canonicalUrl: "https://v2ex.com/t/1001/#reply1",
    });
    expect(a).toBe(b);
  });

  it("같은 external ID 라도 채널이 다르면 다른 키다", async () => {
    const a = await buildIdentityKey({ siteSlug: "v2ex", channelSlug: "a", externalId: "1", canonicalUrl: "x" });
    const b = await buildIdentityKey({ siteSlug: "v2ex", channelSlug: "b", externalId: "1", canonicalUrl: "x" });
    expect(a).not.toBe(b);
  });
});

describe("content hash", () => {
  it("같은 내용이면 같은 해시다", async () => {
    expect(await contentHash("제목", "본문", null)).toBe(await contentHash("제목", "본문", null));
  });

  it("본문이 바뀌면 해시가 바뀐다", async () => {
    expect(await contentHash("제목", "본문 A", null)).not.toBe(await contentHash("제목", "본문 B", null));
  });
});

describe("게시글 저장 (중복 제거)", () => {
  it("같은 글을 여러 번 저장해도 items 는 하나다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();
    const item = makeItem();

    const first = await r.storeItem(channel, item, passingRule, NOW);
    const second = await r.storeItem(channel, item, passingRule, new Date("2026-07-26T13:00:00Z"));
    const third = await r.storeItem(channel, item, passingRule, new Date("2026-07-26T14:00:00Z"));

    expect(first.isNew).toBe(true);
    expect(second.isNew).toBe(false);
    expect(third.isNew).toBe(false);
    expect(second.itemId).toBe(first.itemId);

    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("내용이 같으면 새 버전을 만들지 않는다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();
    const item = makeItem();

    const first = await r.storeItem(channel, item, passingRule, NOW);
    await r.storeItem(channel, item, passingRule, new Date("2026-07-26T13:00:00Z"));

    expect(await r.countItemVersions(first.itemId)).toBe(1);
  });

  it("내용이 바뀌면 새 버전을 추가한다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();

    const first = await r.storeItem(channel, makeItem(), passingRule, NOW);
    const changed = await r.storeItem(
      channel,
      makeItem({ body: "내용이 수정되었습니다. 额度가 10 달러로 늘어남" }),
      passingRule,
      new Date("2026-07-26T13:00:00Z"),
    );

    expect(changed.isChanged).toBe(true);
    expect(changed.itemId).toBe(first.itemId);
    expect(changed.itemVersionId).not.toBe(first.itemVersionId);
    expect(await r.countItemVersions(first.itemId)).toBe(2);
  });

  it("규칙에서 걸러진 글은 analysis_status 가 skipped_by_rules 다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();

    const rejected: RuleResult = { ...passingRule, should_analyze: false, reason: "기준 미달" };
    const saved = await r.storeItem(channel, makeItem(), rejected, NOW);

    const row = await r.getItem(saved.itemId);
    expect(row?.analysis_status).toBe("skipped_by_rules");
  });

  it("재수집해도 이미 분석된 글의 상태를 되돌리지 않는다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();

    const saved = await r.storeItem(channel, makeItem(), passingRule, NOW);
    await r.setAnalysisStatus(saved.itemId, "analyzed");
    await r.storeItem(channel, makeItem(), passingRule, new Date("2026-07-26T13:00:00Z"));

    const row = await r.getItem(saved.itemId);
    expect(row?.analysis_status).toBe("analyzed");
  });

  it("규칙 결과를 함께 저장해 나중에 이유를 확인할 수 있다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();

    const rule = evaluateRules(toPrefilterInput(makeItem()), channelProfile(channel));
    const saved = await r.storeItem(channel, makeItem(), rule, NOW);

    const row = await r.getItem(saved.itemId);
    expect(Number(row?.rule_score)).toBe(rule.score);
    expect(String(row?.rule_reason)).toContain("점수");
  });
});

describe("알림 중복 방지", () => {
  it("같은 item/version 조합은 한 번만 대기열에 들어간다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();
    const saved = await r.storeItem(channel, makeItem(), passingRule, NOW);

    const key = buildDedupeKey({
      itemId: saved.itemId,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      kind: "deal",
    });

    const first = await r.enqueueNotification({
      dedupeKey: key,
      itemId: saved.itemId,
      analysisId: null,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      payload: JSON.stringify({ text: "안내" }),
      kind: "deal",
      now: NOW,
    });

    const second = await r.enqueueNotification({
      dedupeKey: key,
      itemId: saved.itemId,
      analysisId: null,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      payload: JSON.stringify({ text: "안내" }),
      kind: "deal",
      now: NOW,
    });

    expect(first).not.toBeNull();
    expect(second).toBeNull();

    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM notification_outbox`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("새 버전이 생기면 다시 알릴 수 있다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();

    const v1 = await r.storeItem(channel, makeItem(), passingRule, NOW);
    const v2 = await r.storeItem(
      channel,
      makeItem({ body: "조건이 바뀌었습니다" }),
      passingRule,
      new Date("2026-07-26T13:00:00Z"),
    );

    const key1 = buildDedupeKey({ ...v1, destination: "telegram", kind: "deal" });
    const key2 = buildDedupeKey({ ...v2, destination: "telegram", kind: "deal" });
    expect(key1).not.toBe(key2);
  });

  it("deal 과 fallback 은 서로 다른 키를 쓴다", () => {
    const deal = buildDedupeKey({ itemId: 1, itemVersionId: 1, destination: "telegram", kind: "deal" });
    const fallback = buildDedupeKey({ itemId: 1, itemVersionId: 1, destination: "telegram", kind: "fallback" });
    expect(deal).not.toBe(fallback);
  });
});

describe("큐 작업 idempotency", () => {
  it("같은 jobKey 는 한 번만 잡을 수 있다", async () => {
    const r = repo();
    expect(await r.claimJob("fetch:1:abc", NOW)).toBe(true);
    expect(await r.claimJob("fetch:1:abc", NOW)).toBe(false);
  });

  it("release 하면 다시 처리할 수 있다", async () => {
    const r = repo();
    await r.claimJob("analyze:5:1", NOW);
    await r.releaseJob("analyze:5:1");
    expect(await r.claimJob("analyze:5:1", NOW)).toBe(true);
  });
});
