import { describe, expect, it } from "vitest";
import {
  checkKoreanOutput,
  extractJsonObject,
  extractUrls,
  filterHallucinatedUrls,
  normalizeDeadline,
  validateAnalysis,
  validateKoreanFields,
  type Analysis,
} from "../src/analysis/schema";
import { analyzeItem, truncateBody } from "../src/analysis/analyze";
import {
  createOpenAiCompatibleClient,
  normalizeWorkersAiResponse,
  type ModelClient,
  type ModelMessage,
} from "../src/analysis/model";
import { testConfig } from "./helpers";

const VALID = {
  schema_version: "1",
  relevant: true,
  category: "free_credit",
  title_ko: "OpenAI 무료 크레딧 5달러",
  summary_ko: "신규 가입자에게 5달러 API 크레딧을 준다고 합니다.",
  post_claims: [{ claim: "신규 가입 시 5달러 크레딧", value: "$5", evidence_text: "新用户注册即送 5 美元" }],
  eligibility: ["신규 계정"],
  risks: [],
  is_promotional: false,
  deadline: { text: "7 月 28 日", at: "2026-07-28T00:00:00Z", timezone: "UTC", precision: "date" },
  official_url_candidates: ["https://platform.openai.com/promo"],
  classification_confidence: 0.8,
};

/** 지정한 순서대로 응답을 돌려주는 가짜 모델. */
function fakeModel(responses: string[]): ModelClient & { calls: ModelMessage[][] } {
  const calls: ModelMessage[][] = [];
  let index = 0;
  return {
    provider: "fake",
    modelId: "fake-model",
    calls,
    async complete(messages) {
      calls.push(messages);
      const text = responses[Math.min(index, responses.length - 1)] ?? "";
      index++;
      return { text, inputTokens: 100, outputTokens: 50 };
    },
  };
}

function failingModel(): ModelClient {
  return {
    provider: "fake",
    modelId: "fake-model",
    async complete() {
      throw new Error("모델 서버 장애");
    },
  };
}

const INPUT = {
  siteName: "V2EX",
  channelName: "优惠信息",
  title: "OpenAI API 免费送 5 美元额度",
  body: "官方活动页面 https://platform.openai.com/promo 新用户注册即送 5 美元 API 额度",
  url: "https://www.v2ex.com/t/1110001",
  isPromotionalChannel: false,
};

describe("JSON 추출", () => {
  it("순수 JSON 을 읽는다", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it("코드 fence 를 벗긴다", () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('```\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("앞뒤 잡문을 무시한다", () => {
    expect(extractJsonObject('네, 결과입니다:\n{"a":1}\n도움이 되었길 바랍니다.')).toEqual({ a: 1 });
  });

  it("후행 쉼표를 정리한다", () => {
    expect(extractJsonObject('{"a":1,"b":[1,2,],}')).toEqual({ a: 1, b: [1, 2] });
  });

  it("문자열 안의 중괄호에 속지 않는다", () => {
    expect(extractJsonObject('{"a":"} 닫는 괄호"}')).toEqual({ a: "} 닫는 괄호" });
  });

  it("JSON 이 없으면 추측하지 않고 null 을 준다", () => {
    expect(extractJsonObject("죄송합니다, 답변할 수 없습니다.")).toBeNull();
    expect(extractJsonObject("")).toBeNull();
    expect(extractJsonObject("{망가진 json")).toBeNull();
  });
});

describe("스키마 검증", () => {
  it("정상 JSON 을 통과시킨다", () => {
    const result = validateAnalysis(JSON.stringify(VALID));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.category).toBe("free_credit");
  });

  it("fence 가 있어도 통과시킨다", () => {
    expect(validateAnalysis("```json\n" + JSON.stringify(VALID) + "\n```").ok).toBe(true);
  });

  it("JSON 이 아니면 no_json 으로 막는다", () => {
    const result = validateAnalysis("그냥 텍스트입니다");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe("no_json");
  });

  it("필수 필드가 없으면 schema_invalid 로 막는다", () => {
    const result = validateAnalysis(JSON.stringify({ relevant: true }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe("schema_invalid");
      expect(result.issues.length).toBeGreaterThan(0);
    }
  });

  it("허용되지 않은 category 를 막는다", () => {
    const result = validateAnalysis(JSON.stringify({ ...VALID, category: "무료_이벤트" }));
    expect(result.ok).toBe(false);
  });

  it("confidence 범위를 강제한다", () => {
    expect(validateAnalysis(JSON.stringify({ ...VALID, classification_confidence: 5 })).ok).toBe(false);
  });

  it("선택 필드는 기본값으로 채운다", () => {
    const minimal = {
      relevant: true,
      category: "discount",
      title_ko: "제목",
      summary_ko: "요약",
    };
    const result = validateAnalysis(JSON.stringify(minimal));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.post_claims).toEqual([]);
      expect(result.data.deadline.precision).toBe("unknown");
      expect(result.data.is_promotional).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 한국어 번역 검증
//
// 아래 문자열은 실제로 Telegram 으로 발행된 알림에서 그대로 가져왔다.
// 스키마 검증만 있던 시점에는 전부 통과해서 사용자에게 전달됐다.
// ---------------------------------------------------------------------------
describe("한국어 출력 검증", () => {
  it("한국어만 있는 문장은 통과시킨다", () => {
    expect(checkKoreanOutput("신규 가입자에게 10달러 크레딧을 지급합니다.", "summary_ko")).toBeNull();
  });

  it("한자가 없으면 검사를 건너뛴다", () => {
    expect(checkKoreanOutput("aicoding.sh Claude API 10 USD", "title_ko")).toBeNull();
    expect(checkKoreanOutput("", "title_ko")).toBeNull();
  });

  it("고유명사 병기 수준의 한자는 허용한다", () => {
    // 브랜드명을 원문 그대로 남기는 것은 프롬프트가 권장하는 처리다.
    expect(checkKoreanOutput("优惠信息 게시판에서 확인된 무료 크레딧 지급 이벤트입니다.", "summary_ko")).toBeNull();
  });

  it("통째로 중국어인 제목을 잡는다", () => {
    // 실제 발행 사례: 9HTTP 메시지의 제목
    const issue = checkKoreanOutput("9HTTP推出特惠活动！动态住宅7折优惠长效ISP6折优惠", "title_ko");
    expect(issue).toContain("번역되지 않았습니다");
  });

  it("한자 비중이 과도하면 잡는다", () => {
    // 실제 발행 사례: 9HTTP 메시지의 요약 (조사만 한국어)
    const issue = checkKoreanOutput("9HTTP推出动态住宅代理7折优惠和长效ISP代理6折优惠를 제공합니다", "summary_ko");
    expect(issue).toContain("번역이 덜 되었습니다");
  });

  it("주장 목록과 조건까지 검사한다", () => {
    const analysis = {
      ...VALID,
      post_claims: [{ claim: "动态住宅代理折扣", value: "70% off", evidence_text: null }],
      eligibility: ["신규 사용자"],
      risks: [],
    } as unknown as Analysis;

    const issues = validateKoreanFields(analysis);
    expect(issues.some((issue) => issue.startsWith("post_claims[0].claim"))).toBe(true);
  });

  it("relevant=true 인 미번역 응답을 스키마 검증에서 막는다", () => {
    const result = validateAnalysis(
      JSON.stringify({
        ...VALID,
        title_ko: "9HTTP推出特惠活动！动态住宅7折优惠",
        summary_ko: "9HTTP推出动态住宅代理7折优惠和长效ISP代理6折优惠",
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe("not_korean");
  });

  it("relevant=false 는 사용자에게 보이지 않으므로 번역을 따지지 않는다", () => {
    const result = validateAnalysis(
      JSON.stringify({
        ...VALID,
        relevant: false,
        title_ko: "9HTTP推出特惠活动",
        summary_ko: "关联性없음",
      }),
    );

    expect(result.ok).toBe(true);
  });
});

describe("환각 URL 제거", () => {
  const source = "본문입니다 https://platform.openai.com/promo 를 참고하세요.";

  it("원문에 있는 URL 만 남긴다", () => {
    const kept = filterHallucinatedUrls(
      ["https://platform.openai.com/promo", "https://openai.com/fake-giveaway"],
      source,
    );
    expect(kept).toEqual(["https://platform.openai.com/promo"]);
  });

  it("표기 차이(www, 끝 슬래시)는 같은 URL 로 본다", () => {
    expect(filterHallucinatedUrls(["https://www.platform.openai.com/promo/"], source)).toHaveLength(1);
  });

  it("URL 이 아닌 값과 위험한 스킴을 버린다", () => {
    expect(filterHallucinatedUrls(["javascript:alert(1)", "그냥 텍스트", ""], source)).toEqual([]);
  });

  it("원문에 URL 이 없으면 전부 버린다", () => {
    expect(filterHallucinatedUrls(["https://openai.com/promo"], "URL 없는 본문")).toEqual([]);
  });

  it("본문에서 URL 을 추출할 때 끝의 문장부호를 뗀다", () => {
    expect(extractUrls("보세요 https://a.com/b.")).toEqual(["https://a.com/b"]);
  });
});

describe("기한 정규화", () => {
  it("확실한 날짜는 ISO 로 유지한다", () => {
    const result = normalizeDeadline({
      text: "7 月 28 日",
      at: "2026-07-28T00:00:00Z",
      timezone: "UTC",
      precision: "date",
    });
    expect(result.at).toBe("2026-07-28T00:00:00Z");
  });

  it("상대 표현은 원문만 남기고 절대 시각을 버린다", () => {
    const result = normalizeDeadline({
      text: "月底",
      at: "2026-07-31T23:59:59Z",
      timezone: null,
      precision: "relative",
    });
    expect(result.text).toBe("月底");
    expect(result.at).toBeNull();
  });

  it("precision 이 unknown 이면 절대 시각을 신뢰하지 않는다", () => {
    const result = normalizeDeadline({
      text: "오늘까지",
      at: "2026-07-26T23:59:59Z",
      timezone: null,
      precision: "unknown",
    });
    expect(result.at).toBeNull();
  });

  it("해석할 수 없는 날짜는 버리고 relative 로 낮춘다", () => {
    const result = normalizeDeadline({ text: "곧", at: "언젠가", timezone: null, precision: "exact" });
    expect(result.at).toBeNull();
    expect(result.precision).toBe("relative");
  });
});

describe("분석 실행", () => {
  const config = testConfig({ aiMaxInputChars: 2000 });

  it("정상 JSON 이면 1회 호출로 끝난다", async () => {
    const model = fakeModel([JSON.stringify(VALID)]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("ok");
    expect(outcome.callCount).toBe(1);
    expect(outcome.analysis?.title_ko).toBe("OpenAI 무료 크레딧 5달러");
  });

  it("fence 가 섞여도 재요청 없이 복구한다", async () => {
    const model = fakeModel(["```json\n" + JSON.stringify(VALID) + "\n```"]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("ok");
    expect(outcome.callCount).toBe(1);
  });

  it("잘못된 JSON 이면 딱 1회만 재요청한다", async () => {
    const model = fakeModel(["죄송합니다 JSON 을 못 만들겠어요", JSON.stringify(VALID)]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("repaired");
    expect(outcome.callCount).toBe(2);
    expect(model.calls).toHaveLength(2);
    expect(outcome.analysis).not.toBeNull();
  });

  it("재요청도 실패하면 3번째 호출 없이 포기한다", async () => {
    const model = fakeModel(["엉망", "여전히 엉망"]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("invalid_json");
    expect(outcome.callCount).toBe(2);
    expect(model.calls).toHaveLength(2);
    expect(outcome.analysis).toBeNull();
  });

  it("모델 호출 자체가 실패하면 failed 로 끝낸다", async () => {
    const outcome = await analyzeItem(failingModel(), config, INPUT);
    expect(outcome.status).toBe("failed");
    expect(outcome.analysis).toBeNull();
  });

  it("번역이 안 된 응답이면 한국어 재요청을 보낸다", async () => {
    const notKorean = {
      ...VALID,
      title_ko: "9HTTP推出特惠活动！动态住宅7折优惠",
      summary_ko: "9HTTP推出动态住宅代理7折优惠和长效ISP代理6折优惠",
    };
    const model = fakeModel([JSON.stringify(notKorean), JSON.stringify(VALID)]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("repaired");
    expect(outcome.callCount).toBe(2);

    // 재요청 지시가 JSON 형식 오류용이 아니라 번역 교정용이어야 한다.
    const repairMessages = model.calls[1] ?? [];
    const lastMessage = repairMessages[repairMessages.length - 1]?.content ?? "";
    expect(lastMessage).toContain("한국어 번역이 되지 않았습니다");
    expect(lastMessage).toContain("title_ko");
  });

  it("두 번 시도해도 번역이 안 되면 not_korean 으로 포기한다", async () => {
    const notKorean = JSON.stringify({
      ...VALID,
      title_ko: "9HTTP推出特惠活动！动态住宅7折优惠",
      summary_ko: "9HTTP推出动态住宅代理7折优惠和长效ISP代理6折优惠",
    });
    const model = fakeModel([notKorean, notKorean]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.status).toBe("not_korean");
    expect(outcome.callCount).toBe(2);
    expect(outcome.analysis).toBeNull();
  });

  it("결과에서 환각 URL 을 제거한다", async () => {
    const hallucinated = { ...VALID, official_url_candidates: ["https://openai.com/지어낸-링크"] };
    const model = fakeModel([JSON.stringify(hallucinated)]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.analysis?.official_url_candidates).toEqual([]);
  });

  it("결과의 모호한 기한을 정리한다", async () => {
    const vague = {
      ...VALID,
      deadline: { text: "今天截止", at: "2026-07-26T23:59:59Z", timezone: null, precision: "relative" },
    };
    const model = fakeModel([JSON.stringify(vague)]);
    const outcome = await analyzeItem(model, config, INPUT);

    expect(outcome.analysis?.deadline.text).toBe("今天截止");
    expect(outcome.analysis?.deadline.at).toBeNull();
  });

  it("본문이 길면 잘라서 보낸다", () => {
    expect(truncateBody("가".repeat(100), 10)).toContain("이하 생략");
    expect(truncateBody("짧음", 100)).toBe("짧음");
    expect(truncateBody(null, 100)).toBeNull();
  });

  it("프롬프트에 JSON only 지시와 번역 규칙이 들어간다", async () => {
    const model = fakeModel([JSON.stringify(VALID)]);
    await analyzeItem(model, config, INPUT);

    const system = model.calls[0]?.[0]?.content ?? "";

    // 형식 지시: JSON 하나만, URL 은 지어내지 않는다.
    expect(system).toContain("JSON 객체 하나만 출력합니다");
    expect(system).toContain("URL 은 절대 만들지 않습니다");

    // 번역 지시: 직역·음차 금지와 단위 규칙.
    // (지시가 한 줄뿐이던 시절 中转→"중전" 같은 음차가 그대로 발행됐다)
    expect(system).toContain("단어를 하나씩 한국어로 바꾸지 마십시오");
    expect(system).toContain("음차하지 말고 원문 표기를 그대로");
    expect(system).toContain("7折 = 30% 할인");
  });
});

describe("OpenAI 호환 클라이언트 (Qwen 등)", () => {
  it("fetch 를 인스턴스 메서드처럼 호출하지 않는다 (Workers Illegal invocation 방지)", async () => {
    const seenThis: unknown[] = [];
    const capturing = function (this: unknown) {
      seenThis.push(this);
      return Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 }),
      );
    } as unknown as typeof fetch;

    const client = createOpenAiCompatibleClient({
      modelId: "qwen-test",
      baseUrl: "https://dashscope.example.com/compatible-mode/v1",
      apiKey: "test-key",
      timeoutMs: 5000,
      fetchImpl: capturing,
    });

    await client.complete([{ role: "user", content: "hi" }]);

    expect(seenThis).toHaveLength(1);
    expect(seenThis[0] === undefined || seenThis[0] === globalThis).toBe(true);
  });
});

describe("Workers AI 응답 정규화", () => {
  it("여러 응답 모양을 흡수한다", () => {
    expect(normalizeWorkersAiResponse({ response: "text" }).text).toBe("text");
    expect(normalizeWorkersAiResponse({ result: { response: "nested" } }).text).toBe("nested");
    expect(normalizeWorkersAiResponse({ choices: [{ message: { content: "chat" } }] }).text).toBe("chat");
    expect(normalizeWorkersAiResponse("plain").text).toBe("plain");
  });

  it("사용량이 있으면 함께 돌려준다", () => {
    const result = normalizeWorkersAiResponse({
      response: "x",
      usage: { prompt_tokens: 10, completion_tokens: 20 },
    });
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(20);
  });

  it("알 수 없는 모양이면 빈 문자열을 준다", () => {
    expect(normalizeWorkersAiResponse({ unexpected: true }).text).toBe("");
  });
});
