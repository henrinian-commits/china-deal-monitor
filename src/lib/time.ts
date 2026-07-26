/** 시간 유틸. 저장 포맷은 항상 UTC ISO-8601 초 단위 문자열이다. */

export function toIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isoNow(now: Date = new Date()): string {
  return toIso(now);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * 지수 백오프. base * 2^(failures-1), 단 max 를 넘지 않는다.
 * failures 가 0 이하면 base 를 그대로 쓴다.
 */
export function backoffMinutes(failures: number, baseMinutes: number, maxMinutes: number): number {
  if (failures <= 0) return baseMinutes;
  const exponent = Math.min(failures - 1, 20);
  const raw = baseMinutes * 2 ** exponent;
  return Math.min(raw, maxMinutes);
}

/** ISO 문자열 비교로 "지금 기준 만료됐는지" 판단. 파싱 실패는 만료로 본다. */
export function isExpired(isoValue: string | null, now: Date): boolean {
  if (!isoValue) return true;
  const t = Date.parse(isoValue);
  if (Number.isNaN(t)) return true;
  return t <= now.getTime();
}
