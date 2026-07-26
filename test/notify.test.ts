import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  TELEGRAM_MAX_LENGTH,
  closeOpenTags,
  escapeHtml,
  renderDealMessage,
  renderFallbackMessage,
  truncateForTelegram,
  type RenderContext,
} from "../src/notify/render";
import { DryRunTransport, LiveTelegramTransport, createTransport } from "../src/notify/telegram";
import { deliverOutboxEntry, drainOutbox } from "../src/notify/outbox";
import { loadConfig, type Env } from "../src/env";
import type { Analysis } from "../src/analysis/schema";
import { loadChannel, makeItem, repo, resetDb, seedChannel, stubFetch, testConfig } from "./helpers";
import type { RuleResult } from "../src/types";

const NOW = new Date("2026-07-26T12:00:00Z");

const ctx: RenderContext = {
  siteName: "V2EX",
  channelName: "优惠信息",
  postUrl: "https://www.v2ex.com/t/1110001",
  isPromotionalChannel: false,
  ruleScore: 10,
};

const analysis: Analysis = {
  schema_version: "1",
  relevant: true,
  category: "free_credit",
  title_ko: "OpenAI 무료 크레딧 5달러",
  summary_ko: "신규 가입자에게 5달러 API 크레딧을 준다고 합니다.",
  post_claims: [{ claim: "신규 가입 시 5달러", value: "$5", evidence_text: "新用户注册即送 5 美元" }],
  eligibility: ["신규 계정만"],
  risks: ["결제 수단 등록이 필요할 수 있음"],
  is_promotional: false,
  deadline: { text: "7 月 28 日", at: "2026-07-28T00:00:00Z", timezone: "UTC", precision: "date" },
  official_url_candidates: ["https://platform.openai.com/promo"],
  classification_confidence: 0.8,
};

const passingRule: RuleResult = {
  score: 12,
  matched_positive: [],
  matched_negative: [],
  reason: "테스트",
  should_analyze: true,
  threshold: 3,
};

beforeEach(resetDb);

describe("HTML 이스케이프", () => {
  it("특수문자를 이스케이프한다", () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe('&lt;script&gt;alert("x")&lt;/script&gt;');
    expect(escapeHtml("a & b")).toBe("a &amp; b");
  });

  it("제목에 태그가 들어 있어도 메시지에 그대로 나가지 않는다", () => {
    const evil: Analysis = { ...analysis, title_ko: "<b>가짜 굵게</b> & <img src=x>" };
    const message = renderDealMessage(evil, ctx);

    expect(message).toContain("&lt;b&gt;가짜 굵게&lt;/b&gt;");
    expect(message).not.toContain("<img");
  });

  it("링크 속성의 따옴표를 막는다", () => {
    const message = renderDealMessage(analysis, {
      ...ctx,
      postUrl: 'https://evil.example/"onmouseover="alert(1)',
    });
    expect(message).not.toContain('"onmouseover="');
    expect(message).toContain("&quot;");
  });
});

describe("메시지 렌더링", () => {
  it("항상 미검증 표시를 붙인다", () => {
    const message = renderDealMessage(analysis, ctx);
    expect(message).toContain("[커뮤니티 게시글 주장·미검증]");
    expect(message).toContain("공식 확인을 거치지 않았습니다");
    expect(message).not.toContain("공식 확인 완료");
  });

  it("홍보 채널이면 홍보 표시를 붙인다", () => {
    const message = renderDealMessage(analysis, { ...ctx, isPromotionalChannel: true });
    expect(message).toContain("[홍보 가능성]");
  });

  it("AI 가 홍보로 판정해도 표시한다", () => {
    const message = renderDealMessage({ ...analysis, is_promotional: true }, ctx);
    expect(message).toContain("[홍보 가능성]");
  });

  it("필수 정보를 모두 담는다", () => {
    const message = renderDealMessage(analysis, ctx);
    expect(message).toContain("OpenAI 무료 크레딧 5달러");
    expect(message).toContain("무료 크레딧"); // 유형
    expect(message).toContain("V2EX");
    expect(message).toContain("优惠信息");
    expect(message).toContain("신규 가입 시 5달러");
    expect(message).toContain("7 月 28 日");
    expect(message).toContain("결제 수단 등록이 필요할 수 있음");
    expect(message).toContain("https://www.v2ex.com/t/1110001");
    expect(message).toContain("https://platform.openai.com/promo");
  });

  it("기한이 모호하면 확정할 수 없다고 밝힌다", () => {
    const vague: Analysis = {
      ...analysis,
      deadline: { text: "月底", at: null, timezone: null, precision: "relative" },
    };
    const message = renderDealMessage(vague, ctx);
    expect(message).toContain("月底");
    expect(message).toContain("확정할 수 없습니다");
  });

  it("공식 링크 후보에 '확인되지 않음' 을 명시한다", () => {
    expect(renderDealMessage(analysis, ctx)).toContain("확인되지 않음");
  });

  it("폴백 메시지는 요약을 지어내지 않는다", () => {
    const message = renderFallbackMessage({
      title: "OpenAI 免费额度",
      ctx,
      ruleReason: "점수 12 >= 기준 3",
      reason: "budget",
    });

    expect(message).toContain("[AI 요약 없음]");
    expect(message).toContain("한도를 모두 써서");
    expect(message).toContain("원문을 직접 읽어 보세요");
    expect(message).not.toContain(analysis.summary_ko);
  });
});

describe("길이 제한", () => {
  it("4096자를 넘지 않는다", () => {
    const huge: Analysis = {
      ...analysis,
      summary_ko: "가".repeat(1100),
      eligibility: Array.from({ length: 5 }, () => "조건".repeat(140)),
      risks: Array.from({ length: 5 }, () => "위험".repeat(140)),
    };
    const message = renderDealMessage(huge, ctx);
    expect(message.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
  });

  it("자를 때 열린 태그를 닫는다", () => {
    const long = `<b>${"가".repeat(5000)}</b>`;
    const result = truncateForTelegram(long);

    expect(result.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(countOccurrences(result, "<b>")).toBe(countOccurrences(result, "</b>"));
  });

  it("짧은 메시지는 건드리지 않는다", () => {
    expect(truncateForTelegram("짧은 메시지")).toBe("짧은 메시지");
  });

  it("태그 균형을 맞춘다", () => {
    expect(closeOpenTags("<b>열림")).toBe("<b>열림</b>");
    expect(closeOpenTags("<b>정상</b>")).toBe("<b>정상</b>");
    expect(closeOpenTags('<a href="x"><b>중첩')).toBe('<a href="x"><b>중첩</b></a>');
  });
});

describe("Telegram transport", () => {
  it("dry-run 은 실제 전송을 하지 않고 기록만 한다", async () => {
    const transport = new DryRunTransport();
    const outcome = await transport.send({ text: "테스트" });

    expect(outcome.ok).toBe(true);
    expect(outcome.dryRun).toBe(true);
    expect(transport.sent).toHaveLength(1);
  });

  it("secret 이 없으면 live 를 요청해도 dry-run 으로 내려간다", () => {
    const config = loadConfig({ ...env, TELEGRAM_MODE: "live" } as unknown as Env);
    expect(config.telegramMode).toBe("dry_run");
  });

  it("secret 이 있으면 live 로 올라간다", () => {
    const config = loadConfig({
      ...env,
      TELEGRAM_MODE: "live",
      TELEGRAM_BOT_TOKEN: "123:abc",
      TELEGRAM_CHAT_ID: "999",
    } as unknown as Env);
    expect(config.telegramMode).toBe("live");
  });

  it("live transport 는 토큰 없이 만들 수 없다", () => {
    expect(() => createTransport({ mode: "live" })).toThrow();
  });

  it("400 은 재시도 불가로 분류한다", async () => {
    const transport = new LiveTelegramTransport(
      "123:abc",
      "999",
      5000,
      stubFetch(() => new Response(JSON.stringify({ description: "Bad Request: chat not found" }), { status: 400 })),
    );

    const outcome = await transport.send({ text: "x" });
    expect(outcome.ok).toBe(false);
    expect(outcome.permanent).toBe(true);
  });

  it("429 는 재시도 가능으로 분류한다", async () => {
    const transport = new LiveTelegramTransport(
      "123:abc",
      "999",
      5000,
      stubFetch(() => new Response("{}", { status: 429 })),
    );

    const outcome = await transport.send({ text: "x" });
    expect(outcome.permanent).toBe(false);
  });

  it("fetch 를 인스턴스 메서드처럼 호출하지 않는다 (Workers Illegal invocation 방지)", async () => {
    // Workers 런타임의 fetch 는 this 가 클래스 인스턴스면 "Illegal invocation" 으로 거부한다.
    // 실제 운영에서 첫 전송이 이 이유로 실패했다. 재발 방지용 회귀 테스트.
    const seenThis: unknown[] = [];
    const capturing = function (this: unknown) {
      seenThis.push(this);
      return Promise.resolve(new Response("{}", { status: 200 }));
    } as unknown as typeof fetch;

    const transport = new LiveTelegramTransport("123:abc", "999", 5000, capturing);
    await transport.send({ text: "x" });

    expect(seenThis).toHaveLength(1);
    // this 가 transport 인스턴스면 실제 Workers 에서 터진다.
    expect(seenThis[0]).not.toBe(transport);
    expect(seenThis[0] === undefined || seenThis[0] === globalThis).toBe(true);
  });

  it("오류 메시지에 토큰이 남지 않는다", async () => {
    const transport = new LiveTelegramTransport(
      "123456789:AAsecretTOKEN",
      "999",
      5000,
      stubFetch(() => {
        throw new Error("fetch to https://api.telegram.org/bot123456789:AAsecretTOKEN/sendMessage failed");
      }),
    );

    const outcome = await transport.send({ text: "x" });
    expect(outcome.errorMessage ?? "").not.toContain("AAsecretTOKEN");
  });
});

describe("Outbox 전송", () => {
  async function seedOutbox(): Promise<number> {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();
    const saved = await r.storeItem(channel, makeItem(), passingRule, NOW);

    const outboxId = await r.enqueueNotification({
      dedupeKey: `telegram:deal:item${saved.itemId}:v${saved.itemVersionId}`,
      itemId: saved.itemId,
      analysisId: null,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      payload: JSON.stringify({ text: "알림 내용" }),
      kind: "deal",
      now: NOW,
    });
    if (outboxId === null) throw new Error("outbox 생성 실패");
    return outboxId;
  }

  it("성공하면 상태를 sent 로 바꾸고 다시 보내지 않는다", async () => {
    const outboxId = await seedOutbox();
    const r = repo();
    const transport = new DryRunTransport();
    const config = testConfig();

    const first = await deliverOutboxEntry(r, transport, config, outboxId, NOW);
    const second = await deliverOutboxEntry(r, transport, config, outboxId, NOW);

    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);
    expect(transport.sent).toHaveLength(1);
  });

  it("dry-run 은 skipped_dry_run 으로 기록하고 사용량을 올리지 않는다", async () => {
    const outboxId = await seedOutbox();
    const r = repo();

    await deliverOutboxEntry(r, new DryRunTransport(), testConfig(), outboxId, NOW);

    const row = await r.getOutbox(outboxId);
    expect(row?.status).toBe("skipped_dry_run");
    expect((await r.getUsage(NOW)).telegram_sends).toBe(0);
  });

  it("실패하면 재시도를 예약하고 오류를 남긴다", async () => {
    const outboxId = await seedOutbox();
    const r = repo();
    const transport = new LiveTelegramTransport(
      "123:abc",
      "999",
      5000,
      stubFetch(() => new Response("{}", { status: 500 })),
    );

    await deliverOutboxEntry(r, transport, testConfig(), outboxId, NOW);

    const row = await r.getOutbox(outboxId);
    expect(row?.status).toBe("failed");
    expect(Number(row?.attempts)).toBe(1);
    expect(String(row?.last_error)).toContain("telegram_500");
    expect(String(row?.next_attempt_at) > "2026-07-26T12:00:00Z").toBe(true);
  });

  it("재시도 불가 오류는 즉시 포기한다", async () => {
    const outboxId = await seedOutbox();
    const r = repo();
    const transport = new LiveTelegramTransport(
      "123:abc",
      "999",
      5000,
      stubFetch(() => new Response(JSON.stringify({ description: "chat not found" }), { status: 400 })),
    );

    await deliverOutboxEntry(r, transport, testConfig(), outboxId, NOW);

    const row = await r.getOutbox(outboxId);
    expect(row?.status).toBe("abandoned");
  });

  it("일일 전송 한도를 넘으면 보내지 않는다", async () => {
    const outboxId = await seedOutbox();
    const r = repo();
    await r.bumpUsage(NOW, { telegramSends: 100 });

    const transport = new DryRunTransport();
    const result = await deliverOutboxEntry(r, transport, testConfig({ maxTelegramSendsPerDay: 100 }), outboxId, NOW);

    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("한도");
    expect(transport.sent).toHaveLength(0);
  });

  it("drain 은 밀린 알림을 처리하고 한 건의 실패가 나머지를 막지 않는다", async () => {
    const a = await seedOutbox();
    const channelId = await seedChannel({ channelSlug: "other" });
    const channel = await loadChannel(channelId);
    const r = repo();
    const saved = await r.storeItem(channel, makeItem({ externalId: "2002" }), passingRule, NOW);
    await r.enqueueNotification({
      dedupeKey: "telegram:deal:broken",
      itemId: saved.itemId,
      analysisId: null,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      payload: "이건 JSON 이 아님",
      kind: "deal",
      now: NOW,
    });

    const results = await drainOutbox(r, new DryRunTransport(), testConfig(), NOW, 10);

    expect(results).toHaveLength(2);
    const delivered = await r.getOutbox(a);
    expect(delivered?.status).toBe("skipped_dry_run");
  });

  it("payload 가 손상되면 재시도하지 않고 포기한다", async () => {
    const channelId = await seedChannel();
    const channel = await loadChannel(channelId);
    const r = repo();
    const saved = await r.storeItem(channel, makeItem(), passingRule, NOW);
    const outboxId = await r.enqueueNotification({
      dedupeKey: "telegram:deal:corrupt",
      itemId: saved.itemId,
      analysisId: null,
      itemVersionId: saved.itemVersionId,
      destination: "telegram",
      payload: "{망가짐",
      kind: "deal",
      now: NOW,
    });

    await deliverOutboxEntry(r, new DryRunTransport(), testConfig(), outboxId!, NOW);

    const row = await r.getOutbox(outboxId!);
    expect(row?.status).toBe("abandoned");
  });
});

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// env 사용을 명시적으로 유지 (loadConfig 테스트에서 사용)
void env;
