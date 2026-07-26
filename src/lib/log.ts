/**
 * 구조화 로그.
 * secret, 토큰, 전체 응답 본문은 절대 남기지 않는다.
 */

const SENSITIVE_KEYS =
  /^(token|bot_token|telegram_bot_token|api_key|ai_api_key|admin_token|authorization|secret|chat_id)$/i;

export type LogLevel = "debug" | "info" | "warn" | "error";

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEYS.test(key)) {
      safe[key] = "[redacted]";
      continue;
    }
    safe[key] = typeof value === "string" && value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }

  const line = JSON.stringify({ level, event, ts: new Date().toISOString(), ...safe });

  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
