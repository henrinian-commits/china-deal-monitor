/**
 * 교체 가능한 런타임 모델 어댑터.
 *
 * 코드에 모델 ID 를 고정하지 않는다. AI_PROVIDER / AI_MODEL 설정으로 바꾼다.
 *   - workers_ai        : Cloudflare Workers AI 바인딩 (env.AI)
 *   - openai_compatible : OpenAI 호환 /chat/completions 엔드포인트 (Qwen/DashScope 등)
 *   - none              : AI 사용 안 함 (규칙 필터만으로 동작)
 */

import type { AppConfig, Env } from "../env";
import { HttpError, assertSafeUrl, sanitizeErrorMessage } from "../lib/http";

export interface ModelMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelResponse {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface ModelClient {
  readonly provider: string;
  readonly modelId: string;
  complete(messages: ModelMessage[]): Promise<ModelResponse>;
}

export class ModelUnavailableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ModelUnavailableError";
  }
}

/** Workers AI 바인딩을 쓰는 클라이언트. */
class WorkersAiClient implements ModelClient {
  readonly provider = "workers_ai";

  constructor(
    private readonly ai: Ai,
    readonly modelId: string,
    private readonly timeoutMs: number,
    private readonly maxOutputTokens: number,
  ) {}

  async complete(messages: ModelMessage[]): Promise<ModelResponse> {
    const call = this.ai.run(
      this.modelId as Parameters<Ai["run"]>[0],
      {
        messages,
        // 분류 작업이므로 창의성을 낮춘다.
        temperature: 0.1,
        max_tokens: this.maxOutputTokens,
      } as never,
    ) as Promise<unknown>;

    const raw = await withTimeout(call, this.timeoutMs, "ai_timeout");
    return normalizeWorkersAiResponse(raw);
  }
}

/** OpenAI 호환 엔드포인트를 쓰는 클라이언트 (Qwen/DashScope 등). */
class OpenAiCompatibleClient implements ModelClient {
  readonly provider = "openai_compatible";

  constructor(
    readonly modelId: string,
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs: number,
    private readonly maxOutputTokens: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(messages: ModelMessage[]): Promise<ModelResponse> {
    const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    // 설정에서 온 URL 도 검증한다 (SSRF 방지).
    assertSafeUrl(endpoint);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // `this.fetchImpl(...)` 로 부르면 Workers 가 "Illegal invocation" 으로 거부한다.
    // (fetch 는 전역에 바인딩돼 있어야 하므로 지역 변수로 꺼내서 호출한다)
    const doFetch = this.fetchImpl;

    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages,
          temperature: 0.1,
          max_tokens: this.maxOutputTokens,
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // 응답 본문에 키가 섞여 나올 수 있으므로 상태 코드만 남긴다.
        throw new HttpError(`ai_http_${response.status}`, `AI 엔드포인트가 ${response.status} 를 반환했습니다.`);
      }

      const payload = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };

      return {
        text: payload.choices?.[0]?.message?.content ?? "",
        inputTokens: payload.usage?.prompt_tokens ?? null,
        outputTokens: payload.usage?.completion_tokens ?? null,
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new HttpError(aborted ? "ai_timeout" : "ai_network_error", sanitizeErrorMessage(error));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Workers AI 응답 모양이 모델마다 조금씩 달라서 여러 형태를 흡수한다. */
export function normalizeWorkersAiResponse(raw: unknown): ModelResponse {
  if (typeof raw === "string") {
    return { text: raw, inputTokens: null, outputTokens: null };
  }

  const obj = raw as {
    response?: unknown;
    result?: { response?: unknown };
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };

  let text = "";
  if (typeof obj?.response === "string") text = obj.response;
  else if (typeof obj?.result?.response === "string") text = obj.result.response;
  else if (typeof obj?.choices?.[0]?.message?.content === "string") text = obj.choices[0].message.content;
  else if (obj?.response !== undefined && obj.response !== null) text = JSON.stringify(obj.response);

  return {
    text,
    inputTokens: obj?.usage?.prompt_tokens ?? null,
    outputTokens: obj?.usage?.completion_tokens ?? null,
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new HttpError(code, `AI 호출이 ${timeoutMs}ms 안에 끝나지 않았습니다.`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 설정에 맞는 클라이언트를 만든다.
 * 필요한 바인딩/키가 없으면 null 을 돌려주고, 호출 측이 "AI 없이" 경로로 내려간다.
 */
/** 테스트에서 fetch 를 주입할 수 있도록 열어 둔 생성자. */
export function createOpenAiCompatibleClient(params: {
  modelId: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxOutputTokens?: number;
  fetchImpl?: typeof fetch;
}): ModelClient {
  return new OpenAiCompatibleClient(
    params.modelId,
    params.baseUrl,
    params.apiKey,
    params.timeoutMs,
    params.maxOutputTokens ?? 2500,
    params.fetchImpl ?? fetch,
  );
}

export function createModelClient(env: Env, config: AppConfig): ModelClient | null {
  if (config.aiProvider === "none") return null;

  if (config.aiProvider === "openai_compatible") {
    if (!config.aiBaseUrl || !env.AI_API_KEY) return null;
    return new OpenAiCompatibleClient(
      config.aiModel,
      config.aiBaseUrl,
      env.AI_API_KEY,
      config.aiTimeoutMs,
      config.aiMaxOutputTokens,
    );
  }

  if (!env.AI) return null;
  return new WorkersAiClient(env.AI, config.aiModel, config.aiTimeoutMs, config.aiMaxOutputTokens);
}
