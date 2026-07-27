import { describe, expect, it } from "vitest";
import { channelProfile, evaluateRules, normalizeText, qualifiesForFallback } from "../src/rules/prefilter";
import type { ChannelProfile } from "../src/rules/prefilter";
import type { SourceChannel } from "../src/types";

function profile(overrides: Partial<ChannelProfile> = {}): ChannelProfile {
  return {
    isDedicatedDeal: false,
    isPromotional: false,
    isSafetyNet: false,
    titleOnly: false,
    threshold: 6,
    sendToAi: true,
    ...overrides,
  };
}

describe("텍스트 정규화", () => {
  it("전각 문자와 대소문자를 통일한다", () => {
    // ＡＰＩ 는 전각 라틴 문자 (NFKC 로 ASCII 가 되어야 한다)
    expect(normalizeText("ＡＰＩ  Key")).toBe("api key");
  });

  it("여러 공백을 하나로 줄인다", () => {
    expect(normalizeText("免费   额度\n\n领取")).toBe("免费 额度 领取");
  });
});

describe("키워드 조합 규칙", () => {
  it("중국어 혜택 + 제품 신호를 모두 잡는다", () => {
    const result = evaluateRules({ title: "OpenAI API 免费额度限时领取", body: null, excerpt: null }, profile());

    expect(result.matched_positive).toEqual(expect.arrayContaining(["무료(免费)", "OpenAI"]));
    expect(result.should_analyze).toBe(true);
  });

  // 아래 두 건은 실제로 Telegram 알림까지 나간 글이다.
  // 형태가 "무료 크레딧"/"할인" 과 같아서 규칙만으로는 통과했지만
  // 이 봇의 대상(AI·클라우드)과 무관하다.
  it("프록시·IP 판매 글은 전용 할인 게시판에서도 막는다", () => {
    const result = evaluateRules(
      {
        title: "简单粗暴：Proxy001 送 4 个 1GB 流量家庭IP CDK，手慢无",
        body: "动态住宅代理，新用户注册后在控制台输入兑换码即可使用",
        excerpt: null,
      },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );

    expect(result.matched_negative.length).toBeGreaterThan(0);
    expect(result.should_analyze).toBe(false);
  });

  it("증권 계좌 개설 광고를 막는다", () => {
    const result = evaluateRules(
      {
        title: "万一免五 低佣金低两融 券商开户 极速到账",
        body: "开户一周内发现更低佣金，补偿半年交易差额",
        excerpt: null,
      },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );

    expect(result.matched_negative.length).toBeGreaterThan(0);
    expect(result.should_analyze).toBe(false);
  });

  it("AI·클라우드 혜택은 새 감점 키워드에 걸리지 않는다", () => {
    // 감점 키워드를 넓게 잡아 정상 글까지 막지 않는지 확인한다.
    const result = evaluateRules(
      {
        title: "GLM-5.2 API 小范围测试，送 5 元额度，兼容 OpenAI SDK",
        body: "个人开发者可申请测试额度",
        excerpt: null,
      },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );

    expect(result.should_analyze).toBe(true);
  });

  it("영어 신호도 동일하게 잡는다", () => {
    const result = evaluateRules(
      { title: "Free credits for Claude API - limited time", body: null, excerpt: null },
      profile(),
    );
    expect(result.matched_positive).toEqual(expect.arrayContaining(["free", "Claude"]));
    expect(result.should_analyze).toBe(true);
  });

  it("한국어 신호도 잡는다", () => {
    const result = evaluateRules(
      { title: "Cursor 무료 크레딧 이벤트 마감 임박", body: null, excerpt: null },
      profile(),
    );
    expect(result.matched_positive).toEqual(expect.arrayContaining(["무료", "Cursor"]));
  });

  it("라틴 키워드는 단어 경계를 지킨다 (rapid 안의 api 는 무시)", () => {
    const result = evaluateRules({ title: "rapid development notes", body: null, excerpt: null }, profile());
    expect(result.matched_positive).not.toContain("API");
  });

  it("관련 게시판은 혜택 신호만 있으면 AI 로 보내지 않는다", () => {
    const result = evaluateRules(
      { title: "超市优惠券分享", body: null, excerpt: null },
      profile({ isDedicatedDeal: false }),
    );
    expect(result.should_analyze).toBe(false);
    expect(result.reason).toContain("조합이 없음");
  });

  it("전용 할인 게시판은 조합 없이도 통과할 수 있다", () => {
    const result = evaluateRules(
      { title: "免费送 3 个月会员", body: null, excerpt: null },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );
    expect(result.should_analyze).toBe(true);
  });

  it("강한 부정 신호가 있으면 점수와 무관하게 막는다", () => {
    const result = evaluateRules(
      {
        title: "OpenAI ChatGPT 账号出售 免费额度 破解版",
        body: null,
        excerpt: null,
      },
      profile({ isDedicatedDeal: true, threshold: 1 }),
    );
    expect(result.matched_negative.length).toBeGreaterThan(0);
    expect(result.should_analyze).toBe(false);
    expect(result.reason).toContain("강한 부정 신호");
  });

  it("API 중계 판매 홍보를 막는다 (실제 V2EX 수집에서 발견한 유형)", () => {
    const cases = [
      "🔈Token 中转站涨声一片？坚持不涨价，充多少送多少，免费抽奖",
      "做了个 AI API 服务， Claude 低至 2 折，注册送额度",
      "ChatGPT Plus 拼车，一个车位 20 元/月",
      "Claude 号池已上线，注册送额度",
    ];

    for (const title of cases) {
      const result = evaluateRules(
        { title, body: null, excerpt: null },
        profile({ isDedicatedDeal: true, threshold: 3 }),
      );
      expect(result.matched_negative.length, `막지 못함: ${title}`).toBeGreaterThan(0);
    }
  });

  it("중계 판매 신호가 강하면 전용 게시판에서도 차단된다", () => {
    const result = evaluateRules(
      { title: "Token 中转站，注册送免费额度，Claude API 优惠", body: null, excerpt: null },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );
    expect(result.should_analyze).toBe(false);
    expect(result.reason).toContain("강한 부정 신호");
  });

  it("정상적인 공식 혜택 글은 계속 통과한다", () => {
    const result = evaluateRules(
      { title: "OpenAI 官方新用户注册送 5 美元 API 免费额度，限时", body: null, excerpt: null },
      profile({ isDedicatedDeal: true, threshold: 3 }),
    );
    expect(result.should_analyze).toBe(true);
  });

  it("send_to_ai 가 꺼진 채널은 분석하지 않는다", () => {
    const result = evaluateRules(
      { title: "OpenAI API 免费额度", body: null, excerpt: null },
      profile({ sendToAi: false, threshold: 1 }),
    );
    expect(result.should_analyze).toBe(false);
    expect(result.reason).toContain("AI 분석 비활성");
  });

  it("제목전용 채널은 본문을 보지 않는다", () => {
    const withBody = evaluateRules(
      { title: "오늘의 잡담", body: "OpenAI 免费额度 领取", excerpt: null },
      profile({ titleOnly: false, threshold: 1 }),
    );
    const titleOnly = evaluateRules(
      { title: "오늘의 잡담", body: "OpenAI 免费额度 领取", excerpt: null },
      profile({ titleOnly: true, threshold: 1 }),
    );

    expect(withBody.score).toBeGreaterThan(titleOnly.score);
    expect(titleOnly.matched_positive).toHaveLength(0);
  });

  it("항상 디버깅용 필드를 남긴다", () => {
    const result = evaluateRules({ title: "아무 글", body: null, excerpt: null }, profile());
    expect(result).toHaveProperty("score");
    expect(result).toHaveProperty("matched_positive");
    expect(result).toHaveProperty("matched_negative");
    expect(result).toHaveProperty("reason");
    expect(result).toHaveProperty("should_analyze");
  });
});

describe("채널 성격별 기준 차이", () => {
  const input = { title: "OpenAI API 免费额度 限时领取", body: null, excerpt: null };

  it("같은 글이라도 전용 > 관련 > 홍보 > 안전망 순으로 점수가 낮아진다", () => {
    const dedicated = evaluateRules(input, profile({ isDedicatedDeal: true, threshold: 3 }));
    const related = evaluateRules(input, profile({ threshold: 6 }));
    const promo = evaluateRules(input, profile({ isPromotional: true, threshold: 9 }));
    const safety = evaluateRules(input, profile({ isSafetyNet: true, titleOnly: true, threshold: 10 }));

    expect(dedicated.score).toBeGreaterThan(related.score);
    expect(related.score).toBeGreaterThan(promo.score);
    expect(promo.score).toBeGreaterThan(safety.score);
  });

  it("홍보 채널에서는 어지간한 글이 통과하지 못한다", () => {
    // 혜택 신호는 있지만 밀도가 낮은 글
    const moderate = evaluateRules(
      { title: "云服务器优惠活动", body: null, excerpt: null },
      profile({ isPromotional: true, threshold: 9 }),
    );
    expect(moderate.should_analyze).toBe(false);
  });

  it("홍보 채널이라도 신호가 아주 강하면 통과시키되 홍보로 표시한다", () => {
    const strong = evaluateRules(input, profile({ isPromotional: true, threshold: 9 }));
    expect(strong.should_analyze).toBe(true);
  });

  it("안전망 채널은 가장 높은 기준이라 같은 글도 통과하지 못한다", () => {
    const safety = evaluateRules(input, profile({ isSafetyNet: true, titleOnly: true, threshold: 10 }));
    expect(safety.should_analyze).toBe(false);
  });
});

describe("channelProfile 매핑", () => {
  it("DB 의 0/1 값을 성격 객체로 바꾼다", () => {
    const channel = {
      priority: 1,
      is_safety_net: 0,
      is_promotional: 0,
      title_only: 0,
      prefilter_threshold: 3,
      send_to_ai: 1,
    } as unknown as SourceChannel;

    expect(channelProfile(channel)).toEqual({
      isDedicatedDeal: true,
      isPromotional: false,
      isSafetyNet: false,
      titleOnly: false,
      threshold: 3,
      sendToAi: true,
    });
  });

  it("우선순위 1이라도 안전망이면 전용 게시판이 아니다", () => {
    const channel = {
      priority: 1,
      is_safety_net: 1,
      is_promotional: 0,
      title_only: 1,
      prefilter_threshold: 10,
      send_to_ai: 1,
    } as unknown as SourceChannel;

    expect(channelProfile(channel).isDedicatedDeal).toBe(false);
  });
});

describe("폴백 자격", () => {
  it("기준을 크게 넘고 위험 신호가 없을 때만 폴백을 허용한다", () => {
    expect(
      qualifiesForFallback({
        score: 12,
        threshold: 6,
        matched_positive: [],
        matched_negative: [],
        reason: "",
        should_analyze: true,
      }),
    ).toBe(true);
  });

  it("위험 신호가 하나라도 있으면 폴백하지 않는다", () => {
    expect(
      qualifiesForFallback({
        score: 20,
        threshold: 6,
        matched_positive: [],
        matched_negative: ["계정판매(账号出售)"],
        reason: "",
        should_analyze: true,
      }),
    ).toBe(false);
  });

  it("기준을 조금 넘는 정도로는 폴백하지 않는다", () => {
    expect(
      qualifiesForFallback({
        score: 7,
        threshold: 6,
        matched_positive: [],
        matched_negative: [],
        reason: "",
        should_analyze: true,
      }),
    ).toBe(false);
  });
});
