import { describe, expect, it } from "vitest";
import {
  extractJsonObject,
  extractUrls,
  filterHallucinatedUrls,
  normalizeDeadline,
  validateAnalysis,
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

  it("프롬프트에 JSON only 지시가 들어간다", async () => {
    const model = fakeModel([JSON.stringify(VALID)]);
    await analyzeItem(model, config, INPUT);

    const system = model.calls[0]?.[0]?.content ?? "";
    expect(system).toContain("SINGLE JSON object");
    expect(system).toContain("Never invent URLs");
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
