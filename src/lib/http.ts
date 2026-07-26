/**
 * 안전한 외부 요청 계층.
 *
 * 모든 수집 요청은 여기를 통과한다:
 *   - 명시적 timeout
 *   - 최대 응답 크기 제한 (스트림을 읽으면서 초과 시 중단)
 *   - 정직한 User-Agent
 *   - https 스킴과 허용된 호스트만 (SSRF 방지)
 *   - 조건부 요청 (ETag / Last-Modified)
 */

export class HttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
    readonly retryable = true,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface SafeFetchOptions {
  timeoutMs: number;
  maxResponseBytes: number;
  userAgent: string;
  etag?: string | null;
  lastModified?: string | null;
  accept?: string;
  fetchImpl?: typeof fetch;
  /** 이 요청에 허용할 호스트. 지정하면 리다이렉트 결과도 이 목록 안이어야 한다. */
  allowedHosts?: string[];
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  notModified: boolean;
  contentType: string | null;
  etag: string | null;
  lastModified: string | null;
  body: string;
  bytes: number;
  latencyMs: number;
  finalUrl: string;
  truncated: boolean;
}

/** 사설/내부 주소로의 요청을 막는다. Workers 는 내부망이 없지만 방어적으로 검사한다. */
const BLOCKED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^\[?::1\]?$/,
  /\.local$/i,
  /\.internal$/i,
];

export function assertSafeUrl(rawUrl: string, allowedHosts?: string[]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError("invalid_url", "URL 형식이 올바르지 않습니다.", null, false);
  }

  if (url.protocol !== "https:") {
    throw new HttpError("insecure_scheme", `https 만 허용합니다: ${url.protocol}`, null, false);
  }

  const host = url.hostname;
  for (const pattern of BLOCKED_HOST_PATTERNS) {
    if (pattern.test(host)) {
      throw new HttpError("blocked_host", "내부/사설 주소는 요청할 수 없습니다.", null, false);
    }
  }

  if (allowedHosts && allowedHosts.length > 0) {
    const allowed = allowedHosts.some((h) => {
      const needle = h.toLowerCase().replace(/^www\./, "");
      const hay = host.toLowerCase().replace(/^www\./, "");
      return hay === needle || hay.endsWith(`.${needle}`);
    });
    if (!allowed) {
      throw new HttpError("host_not_allowed", "설정에 등록되지 않은 호스트입니다.", null, false);
    }
  }

  return url;
}

/** 재시도해도 소용없는 상태 코드인지 구분한다. */
export function isRetryableStatus(status: number): boolean {
  if (status === 429) return true;
  if (status >= 500) return true;
  return false;
}

export function classifyStatus(status: number): string {
  if (status === 403) return "http_403";
  if (status === 404) return "http_404";
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  return "http_ok";
}

export async function safeFetch(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const url = assertSafeUrl(rawUrl, options.allowedHosts);
  const doFetch = options.fetchImpl ?? fetch;

  const headers: Record<string, string> = {
    "User-Agent": options.userAgent,
    Accept: options.accept ?? "application/json, application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  if (options.etag) headers["If-None-Match"] = options.etag;
  if (options.lastModified) headers["If-Modified-Since"] = options.lastModified;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = Date.now();

  let response: Response;
  try {
    response = await doFetch(url.toString(), {
      method: "GET",
      headers,
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const aborted = error instanceof Error && error.name === "AbortError";
    throw new HttpError(
      aborted ? "timeout" : "network_error",
      aborted ? `요청이 ${options.timeoutMs}ms 안에 끝나지 않았습니다.` : "네트워크 요청에 실패했습니다.",
      null,
      true,
    );
  }

  try {
    const latencyMs = Date.now() - startedAt;
    const status = response.status;
    const contentType = response.headers.get("content-type");
    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");
    const finalUrl = response.url || url.toString();

    // 리다이렉트가 허용되지 않은 호스트로 갔는지 다시 확인한다.
    if (options.allowedHosts && options.allowedHosts.length > 0 && finalUrl) {
      assertSafeUrl(finalUrl, options.allowedHosts);
    }

    if (status === 304) {
      return {
        ok: true,
        status,
        notModified: true,
        contentType,
        etag,
        lastModified,
        body: "",
        bytes: 0,
        latencyMs,
        finalUrl,
        truncated: false,
      };
    }

    const { text, bytes, truncated } = await readLimited(response, options.maxResponseBytes);

    return {
      ok: response.ok,
      status,
      notModified: false,
      contentType,
      etag,
      lastModified,
      body: text,
      bytes,
      latencyMs,
      finalUrl,
      truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 응답을 스트리밍으로 읽되 한도를 넘으면 그 자리에서 멈춘다. */
async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const body = response.body;
  if (!body) return { text: "", bytes: 0, truncated: false };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { text: new TextDecoder("utf-8").decode(merged), bytes: total, truncated };
}

/**
 * 로그/DB 에 남기기 전에 오류 메시지를 정리한다.
 * 토큰이 섞여 들어갈 수 있는 긴 문자열과 쿼리스트링을 잘라낸다.
 */
export function sanitizeErrorMessage(error: unknown, maxLength = 200): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/[?&](token|key|api_key|apikey|authorization|secret)=[^&\s]*/gi, "$1=[redacted]")
    .replace(/bot\d{6,}:[\w-]+/gi, "bot[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}
