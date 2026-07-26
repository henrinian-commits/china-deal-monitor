/**
 * Telegram 전송 계층.
 *
 * 테스트와 로컬 개발에서는 실제 전송을 하지 않는다 (dry-run transport).
 * 토큰은 절대 로그나 오류 메시지에 남기지 않는다.
 */

import { HttpError, sanitizeErrorMessage } from "../lib/http";

export interface TelegramMessage {
  text: string;
  disableWebPagePreview?: boolean;
}

export interface SendOutcome {
  ok: boolean;
  dryRun: boolean;
  /** 재시도해도 소용없는 오류인지 */
  permanent: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface TelegramTransport {
  readonly mode: "dry_run" | "live";
  send(message: TelegramMessage): Promise<SendOutcome>;
}

/** 실제로 보내지 않는 transport. 보낼 내용을 기록만 한다. */
export class DryRunTransport implements TelegramTransport {
  readonly mode = "dry_run";
  readonly sent: TelegramMessage[] = [];

  async send(message: TelegramMessage): Promise<SendOutcome> {
    this.sent.push(message);
    return { ok: true, dryRun: true, permanent: false, errorCode: null, errorMessage: null };
  }
}

export class LiveTelegramTransport implements TelegramTransport {
  readonly mode = "live";

  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly timeoutMs = 15_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: TelegramMessage): Promise<SendOutcome> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // 반드시 지역 변수로 꺼내서 호출한다.
    // `this.fetchImpl(...)` 로 부르면 fetch 의 this 가 이 클래스 인스턴스가 되어
    // Workers 런타임이 "Illegal invocation" 으로 거부한다.
    const doFetch = this.fetchImpl;

    try {
      const response = await doFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: message.text,
          parse_mode: "HTML",
          disable_web_page_preview: message.disableWebPagePreview ?? false,
        }),
        signal: controller.signal,
      });

      if (response.ok) {
        return { ok: true, dryRun: false, permanent: false, errorCode: null, errorMessage: null };
      }

      // Telegram 오류 본문에는 토큰이 들어 있지 않지만, 방어적으로 정리해서 남긴다.
      const detail = await response.text().catch(() => "");
      const description = extractDescription(detail);

      // 400 = 잘못된 메시지/chat_id → 재시도 무의미. 429/5xx = 재시도 가능.
      const permanent = response.status === 400 || response.status === 401 || response.status === 403;

      return {
        ok: false,
        dryRun: false,
        permanent,
        errorCode: `telegram_${response.status}`,
        errorMessage: sanitizeErrorMessage(description || `HTTP ${response.status}`),
      };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      return {
        ok: false,
        dryRun: false,
        permanent: false,
        errorCode: aborted ? "telegram_timeout" : "telegram_network_error",
        errorMessage: sanitizeErrorMessage(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function extractDescription(body: string): string {
  try {
    const parsed = JSON.parse(body) as { description?: string };
    return parsed.description ?? "";
  } catch {
    return body.slice(0, 200);
  }
}

/**
 * 설정에 따라 transport 를 고른다.
 * TELEGRAM_MODE=live 인데 secret 이 없으면 loadConfig 가 이미 dry_run 으로 내려놓는다.
 */
export function createTransport(params: {
  mode: "dry_run" | "live";
  botToken?: string;
  chatId?: string;
  fetchImpl?: typeof fetch;
}): TelegramTransport {
  if (params.mode === "live") {
    if (!params.botToken || !params.chatId) {
      throw new HttpError("telegram_not_configured", "live 모드인데 토큰 또는 chat id 가 없습니다.", null, false);
    }
    return new LiveTelegramTransport(params.botToken, params.chatId, 15_000, params.fetchImpl);
  }
  return new DryRunTransport();
}
