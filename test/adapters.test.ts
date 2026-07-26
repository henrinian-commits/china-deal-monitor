import { beforeEach, describe, expect, it } from "vitest";
import { discourseAdapter, findCategory, parseDiscourseTopics } from "../src/sources/discourse";
import { extractV2exTopicId, v2exAdapter, v2exCandidateUrl } from "../src/sources/v2ex";
import { genericRssAdapter } from "../src/sources/generic-rss";
import { getAdapter, listAdapterNames } from "../src/sources/registry";
import { cleanXmlText, parseFeed, parseFeedDate, stripTags } from "../src/lib/xml";
import { assertSafeUrl, classifyStatus, safeFetch, sanitizeErrorMessage } from "../src/lib/http";
import { jsonResponse, loadChannel, makeFetchContext, resetDb, seedChannel, stubFetch, xmlResponse } from "./helpers";
import { v2exPromotionsFeed as v2exFeed } from "./fixtures/v2ex-promotions";
import discourseCategory from "./fixtures/discourse-category.json";
import discourseCategories from "./fixtures/discourse-categories.json";

beforeEach(resetDb);

describe("XML 파서", () => {
  it("Atom entry 를 읽는다", () => {
    const entries = parseFeed(v2exFeed);
    expect(entries).toHaveLength(3);
    expect(entries[0]?.title).toBe("OpenAI API 免费送 5 美元额度，限时三天");
    expect(entries[0]?.link).toBe("https://www.v2ex.com/t/1110001#reply0");
    expect(entries[0]?.author).toBe("alice");
  });

  it("CDATA 를 벗기고 엔티티를 푼다", () => {
    const entries = parseFeed(v2exFeed);
    expect(entries[1]?.title).toBe("某云服务器 8 折优惠券 & 新人礼包");
  });

  it("content 안의 HTML 태그를 제거한다", () => {
    const entries = parseFeed(v2exFeed);
    expect(entries[0]?.content).toContain("https://platform.openai.com/promo");
    expect(entries[0]?.content).not.toContain("<p>");
  });

  it("RSS 2.0 item 도 처리한다", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>免费 VPS 优惠</title><link>https://example.com/1</link>
      <guid>https://example.com/1</guid><pubDate>Mon, 20 Jul 2026 10:00:00 GMT</pubDate>
      <description>테스트</description></item></channel></rss>`;
    const entries = parseFeed(rss);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.link).toBe("https://example.com/1");
  });

  it("깨진 XML 에서도 예외를 던지지 않는다", () => {
    expect(() => parseFeed("<rss><item><title>미완성")).not.toThrow();
    expect(parseFeed("<rss><item><title>미완성")).toEqual([]);
    expect(parseFeed("")).toEqual([]);
    expect(parseFeed("not xml at all")).toEqual([]);
  });

  it("날짜를 해석하지 못하면 추측하지 않고 null 을 준다", () => {
    expect(parseFeedDate("Mon, 20 Jul 2026 10:00:00 GMT")).toBe("2026-07-20T10:00:00Z");
    expect(parseFeedDate("월요일쯤")).toBeNull();
    expect(parseFeedDate(null)).toBeNull();
  });

  it("script/style 내용을 본문으로 취급하지 않는다", () => {
    expect(stripTags("<div>본문<script>alert(1)</script></div>")).toBe("본문");
  });

  it("숫자 엔티티를 처리한다", () => {
    expect(cleanXmlText("&#65;&#x42;")).toBe("AB");
  });
});

describe("V2EX 어댑터", () => {
  it("검증된 feed_url 이 있으면 그것을 쓴다", async () => {
    const id = await seedChannel({ feedUrl: "https://www.v2ex.com/feed/promotions.xml" });
    expect(v2exCandidateUrl(await loadChannel(id))).toBe("https://www.v2ex.com/feed/promotions.xml");
  });

  it("feed_url 이 없으면 external_key 로 후보 URL 을 만든다", async () => {
    const id = await seedChannel({ feedUrl: null, externalKey: "openai" });
    expect(v2exCandidateUrl(await loadChannel(id))).toBe("https://www.v2ex.com/feed/openai.xml");
  });

  it("external_key 도 feed_url 도 없으면 추측하지 않는다", async () => {
    const id = await seedChannel({ feedUrl: null, externalKey: null, channelType: "node" });
    expect(v2exCandidateUrl(await loadChannel(id))).toBeNull();
  });

  it("topic id 를 URL 에서 뽑는다", () => {
    expect(extractV2exTopicId("https://www.v2ex.com/t/1110001#reply3")).toBe("1110001");
    expect(extractV2exTopicId("https://www.v2ex.com/go/promotions")).toBeNull();
  });

  it("fixture 를 정규화된 항목으로 바꾼다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const result = await v2exAdapter.fetch(channel, ctx);

    expect(result.ok).toBe(true);
    expect(result.parserOk).toBe(true);
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      externalId: "1110001",
      canonicalUrl: "https://www.v2ex.com/t/1110001#reply0",
      author: "alice",
      postedAt: "2026-07-26T01:30:00Z",
    });
  });

  it("title_only 채널은 본문을 담지 않는다", async () => {
    const id = await seedChannel({ titleOnly: true });
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const result = await v2exAdapter.fetch(channel, ctx);
    expect(result.items.every((item) => item.body === null)).toBe(true);
  });

  it("403 을 오류 코드로 분류한다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => new Response("forbidden", { status: 403 })));

    const result = await v2exAdapter.fetch(channel, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("http_403");
  });

  it("304 는 실패가 아니라 '변경 없음' 으로 처리한다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => new Response(null, { status: 304 })));

    const result = await v2exAdapter.fetch(channel, ctx);
    expect(result.ok).toBe(true);
    expect(result.notModified).toBe(true);
    expect(result.items).toEqual([]);
  });

  it("probe 는 항목이 파싱될 때만 ok 를 준다", async () => {
    const id = await seedChannel();
    const channel = await loadChannel(id);

    const good = await v2exAdapter.probe(channel, makeFetchContext(stubFetch(() => xmlResponse(v2exFeed))));
    expect(good.ok).toBe(true);
    expect(good.itemCount).toBe(3);

    const empty = await v2exAdapter.probe(channel, makeFetchContext(stubFetch(() => xmlResponse("<feed></feed>"))));
    expect(empty.ok).toBe(false);
    expect(empty.errorCode).toBe("parser_empty");
  });
});

describe("Discourse 어댑터", () => {
  it("카테고리 이름 또는 slug 로 찾는다", () => {
    expect(findCategory(discourseCategories, "福利羊毛")).toEqual({ id: 36, name: "福利羊毛", slug: "welfare" });
    expect(findCategory(discourseCategories, "news")).toEqual({ id: 40, name: "前沿快讯", slug: "news" });
    expect(findCategory(discourseCategories, "없는카테고리")).toBeNull();
  });

  it("고정 공지와 숨김 글을 건너뛴다", () => {
    const items = parseDiscourseTopics(discourseCategory, "https://linux.do", false);
    expect(items).toHaveLength(1);
    expect(items[0]?.externalId).toBe("90002");
    expect(items[0]?.canonicalUrl).toBe("https://linux.do/t/claude-api-free-credit/90002");
  });

  it("probe 가 카테고리 목록을 읽어 feed URL 을 확정한다", async () => {
    const id = await seedChannel({
      siteSlug: "linuxdo",
      siteName: "LINUX DO",
      baseUrl: "https://linux.do",
      adapter: "discourse",
      channelSlug: "welfare",
      externalKey: "福利羊毛",
      feedUrl: null,
      channelType: "category",
      verificationStatus: "unverified",
    });
    const channel = await loadChannel(id);

    const ctx = makeFetchContext(
      stubFetch((url) => {
        if (url.includes("/categories.json")) return jsonResponse(discourseCategories);
        if (url.includes("/c/welfare/36.json")) return jsonResponse(discourseCategory);
        return new Response("not found", { status: 404 });
      }),
    );

    const result = await discourseAdapter.probe(channel, ctx);
    expect(result.ok).toBe(true);
    expect(result.resolvedUrl).toBe("https://linux.do/c/welfare/36.json");
    expect(result.itemCount).toBe(1);
  });

  it("카테고리를 못 찾으면 추측하지 않고 실패한다", async () => {
    const id = await seedChannel({
      siteSlug: "linuxdo",
      baseUrl: "https://linux.do",
      adapter: "discourse",
      channelSlug: "nope",
      externalKey: "존재하지않음",
      feedUrl: null,
    });
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => jsonResponse(discourseCategories)));

    const result = await discourseAdapter.probe(channel, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("category_not_found");
  });

  it("feed_url 이 확정되지 않은 카테고리 채널은 수집하지 않는다", async () => {
    const id = await seedChannel({
      siteSlug: "linuxdo",
      baseUrl: "https://linux.do",
      adapter: "discourse",
      channelSlug: "welfare",
      externalKey: "福利羊毛",
      feedUrl: null,
      channelType: "category",
    });
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => jsonResponse(discourseCategory)));

    const result = await discourseAdapter.fetch(channel, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("unresolved_feed_url");
  });
});

describe("일반 RSS 어댑터 (미검증 사이트)", () => {
  it("feed_url 이 없으면 probe 도 fetch 도 거부한다", async () => {
    const id = await seedChannel({
      siteSlug: "nodeseek",
      baseUrl: "https://www.nodeseek.com",
      adapter: "generic_rss",
      channelSlug: "情报",
      feedUrl: null,
      enabled: false,
      verificationStatus: "unverified",
    });
    const channel = await loadChannel(id);
    const ctx = makeFetchContext(stubFetch(() => xmlResponse(v2exFeed)));

    const probe = await genericRssAdapter.probe(channel, ctx);
    expect(probe.ok).toBe(false);
    expect(probe.errorCode).toBe("feed_url_required");

    const fetched = await genericRssAdapter.fetch(channel, ctx);
    expect(fetched.ok).toBe(false);
    expect(fetched.errorCode).toBe("feed_url_required");
  });
});

describe("어댑터 레지스트리", () => {
  it("등록된 이름만 해석한다", () => {
    expect(getAdapter("v2ex")?.name).toBe("v2ex");
    expect(getAdapter("discourse")?.name).toBe("discourse");
    expect(getAdapter("discuz")?.name).toBe("generic_rss");
    expect(getAdapter("존재하지않음")).toBeNull();
  });

  it("사용 가능한 어댑터 목록을 준다", () => {
    expect(listAdapterNames()).toEqual(expect.arrayContaining(["v2ex", "discourse", "generic_rss", "discuz"]));
  });
});

describe("안전한 HTTP 계층", () => {
  it("https 가 아니면 거부한다", () => {
    expect(() => assertSafeUrl("http://example.com")).toThrow(/https/);
  });

  it("내부/사설 주소를 거부한다", () => {
    expect(() => assertSafeUrl("https://localhost/feed")).toThrow();
    expect(() => assertSafeUrl("https://127.0.0.1/feed")).toThrow();
    expect(() => assertSafeUrl("https://192.168.0.5/feed")).toThrow();
    expect(() => assertSafeUrl("https://169.254.169.254/latest/meta-data")).toThrow();
  });

  it("허용 목록 밖의 호스트를 거부한다", () => {
    expect(() => assertSafeUrl("https://evil.example/feed", ["v2ex.com"])).toThrow();
    expect(() => assertSafeUrl("https://www.v2ex.com/feed", ["v2ex.com"])).not.toThrow();
  });

  it("응답 크기 한도를 넘으면 잘라낸다", async () => {
    const big = "가".repeat(50_000);
    const result = await safeFetch("https://www.v2ex.com/feed/x.xml", {
      timeoutMs: 5000,
      maxResponseBytes: 1000,
      userAgent: "test",
      fetchImpl: stubFetch(() => xmlResponse(big)),
      allowedHosts: ["v2ex.com"],
    });

    expect(result.truncated).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(1000);
  });

  it("조건부 요청 헤더를 보낸다", async () => {
    let seen: Headers | undefined;
    await safeFetch("https://www.v2ex.com/feed/x.xml", {
      timeoutMs: 5000,
      maxResponseBytes: 100_000,
      userAgent: "test-agent",
      etag: 'W/"abc"',
      lastModified: "Mon, 20 Jul 2026 10:00:00 GMT",
      fetchImpl: stubFetch((_url, init) => {
        seen = new Headers(init?.headers);
        return new Response(null, { status: 304 });
      }),
      allowedHosts: ["v2ex.com"],
    });

    expect(seen?.get("if-none-match")).toBe('W/"abc"');
    expect(seen?.get("if-modified-since")).toBe("Mon, 20 Jul 2026 10:00:00 GMT");
    expect(seen?.get("user-agent")).toBe("test-agent");
  });

  it("상태 코드를 분류한다", () => {
    expect(classifyStatus(403)).toBe("http_403");
    expect(classifyStatus(429)).toBe("http_429");
    expect(classifyStatus(503)).toBe("http_5xx");
    expect(classifyStatus(200)).toBe("http_ok");
  });

  it("오류 메시지에서 토큰을 지운다", () => {
    expect(sanitizeErrorMessage(new Error("failed https://api.telegram.org/bot123456789:AAbbCC/send"))).not.toContain(
      "AAbbCC",
    );
    expect(sanitizeErrorMessage(new Error("call ?api_key=SECRET123 failed"))).not.toContain("SECRET123");
  });
});
