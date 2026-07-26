/**
 * Telegram 메시지 렌더링.
 *
 * 원칙:
 *   - 한국어로 짧게.
 *   - 검증 상태가 항상 눈에 보이게. MVP 는 공식 확인을 하지 않으므로
 *     모든 알림에 "[커뮤니티 게시글 주장·미검증]" 이 붙는다.
 *   - 사용자 데이터는 전부 HTML escape 후 삽입한다.
 *   - Telegram 의 4096자 제한 아래로 자른다.
 */

import type { Analysis } from "../analysis/schema";

export const TELEGRAM_MAX_LENGTH = 4096;
/** 잘라내기 여유분 (말줄임 표시용) */
const SAFE_LENGTH = TELEGRAM_MAX_LENGTH - 40;

/** Telegram parse_mode=HTML 에서 반드시 이스케이프해야 하는 문자. */
export function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 링크 속성에 들어가는 값은 따옴표까지 막는다. */
export function escapeHtmlAttribute(input: string): string {
  return escapeHtml(input).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const CATEGORY_LABELS: Record<string, string> = {
  free_credit: "무료 크레딧",
  discount: "할인",
  free_trial: "무료 체험",
  giveaway: "증정/이벤트",
  price_bug: "가격 오류",
  other: "기타",
};

export interface RenderContext {
  siteName: string;
  channelName: string;
  postUrl: string;
  isPromotionalChannel: boolean;
  ruleScore: number | null;
}

/**
 * 정상 분석 결과를 메시지로 만든다.
 * verification_state 는 MVP 에서 항상 'unverified' 이므로 문구를 고정한다.
 */
export function renderDealMessage(analysis: Analysis, ctx: RenderContext): string {
  const lines: string[] = [];

  const promotional = ctx.isPromotionalChannel || analysis.is_promotional;
  if (promotional) lines.push("⚠️ <b>[홍보 가능성]</b>");
  lines.push("🔎 <b>[커뮤니티 게시글 주장·미검증]</b>");
  lines.push("");

  const category = CATEGORY_LABELS[analysis.category] ?? analysis.category;
  lines.push(`<b>${escapeHtml(analysis.title_ko)}</b>`);
  lines.push(`🏷 유형: ${escapeHtml(category)}`);
  lines.push(`📍 출처: ${escapeHtml(ctx.siteName)} › ${escapeHtml(ctx.channelName)}`);
  lines.push("");
  lines.push(escapeHtml(analysis.summary_ko));

  if (analysis.post_claims.length > 0) {
    lines.push("");
    lines.push("<b>게시글이 주장하는 내용</b>");
    for (const claim of analysis.post_claims.slice(0, 6)) {
      const value = claim.value ? ` — ${escapeHtml(claim.value)}` : "";
      lines.push(`• ${escapeHtml(claim.claim)}${value}`);
    }
  }

  if (analysis.eligibility.length > 0) {
    lines.push("");
    lines.push("<b>조건</b>");
    for (const item of analysis.eligibility.slice(0, 5)) lines.push(`• ${escapeHtml(item)}`);
  }

  const deadline = renderDeadline(analysis);
  if (deadline) {
    lines.push("");
    lines.push(deadline);
  }

  if (analysis.risks.length > 0) {
    lines.push("");
    lines.push("<b>⚠️ 위험 신호</b>");
    for (const risk of analysis.risks.slice(0, 5)) lines.push(`• ${escapeHtml(risk)}`);
  }

  lines.push("");
  lines.push(`🔗 <a href="${escapeHtmlAttribute(ctx.postUrl)}">원문 보기</a>`);

  if (analysis.official_url_candidates.length > 0) {
    lines.push("<b>원문에 있던 공식 링크 후보</b> (확인되지 않음)");
    for (const url of analysis.official_url_candidates.slice(0, 3)) {
      lines.push(`• ${escapeHtml(url)}`);
    }
  }

  lines.push("");
  lines.push("<i>이 내용은 커뮤니티 글의 주장이며 공식 확인을 거치지 않았습니다.</i>");

  return truncateForTelegram(lines.join("\n"));
}

function renderDeadline(analysis: Analysis): string | null {
  const { text, at, timezone, precision } = analysis.deadline;
  if (!text && !at) return null;

  const parts: string[] = ["<b>⏳ 기한</b>"];
  if (text) parts.push(`원문 표기: ${escapeHtml(text)}`);
  if (at) {
    const tz = timezone ? ` (${escapeHtml(timezone)})` : " (UTC)";
    parts.push(`정규화: ${escapeHtml(at)}${tz}`);
  } else if (precision === "relative" || precision === "unknown") {
    parts.push("정확한 시각은 확정할 수 없습니다.");
  }
  return parts.join("\n");
}

/**
 * AI 없이(예산 소진·모델 장애) 보내는 폴백 메시지.
 * 요약을 지어내지 않고 원문 제목과 링크만 전달한다.
 */
export function renderFallbackMessage(input: {
  title: string;
  ctx: RenderContext;
  ruleReason: string;
  reason: "budget" | "ai_failure";
}): string {
  const lines: string[] = [];

  if (input.ctx.isPromotionalChannel) lines.push("⚠️ <b>[홍보 가능성]</b>");
  lines.push("🔎 <b>[커뮤니티 게시글 주장·미검증]</b>");
  lines.push("🤖 <b>[AI 요약 없음]</b>");
  lines.push("");
  lines.push(`<b>${escapeHtml(input.title)}</b>`);
  lines.push(`📍 출처: ${escapeHtml(input.ctx.siteName)} › ${escapeHtml(input.ctx.channelName)}`);
  lines.push("");
  lines.push(
    input.reason === "budget"
      ? "오늘의 AI 분석 한도를 모두 써서 요약 없이 전달합니다."
      : "AI 분석에 실패해 요약 없이 전달합니다.",
  );
  lines.push(`규칙 판정: ${escapeHtml(input.ruleReason)}`);
  lines.push("");
  lines.push(`🔗 <a href="${escapeHtmlAttribute(input.ctx.postUrl)}">원문 보기</a>`);
  lines.push("");
  lines.push("<i>내용을 확인하지 않았습니다. 원문을 직접 읽어 보세요.</i>");

  return truncateForTelegram(lines.join("\n"));
}

/**
 * 길이 제한 처리.
 * HTML 태그 중간에서 자르면 Telegram 이 메시지를 거부하므로,
 * 자를 위치를 마지막 줄바꿈으로 되돌리고 열린 태그가 남지 않도록 마무리한다.
 */
export function truncateForTelegram(message: string): string {
  if (message.length <= TELEGRAM_MAX_LENGTH) return message;

  let cut = message.slice(0, SAFE_LENGTH);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > SAFE_LENGTH * 0.5) cut = cut.slice(0, lastNewline);

  // 잘린 지점에 미완성 태그가 있으면 통째로 제거한다.
  const lastOpen = cut.lastIndexOf("<");
  const lastClose = cut.lastIndexOf(">");
  if (lastOpen > lastClose) cut = cut.slice(0, lastOpen);

  return `${closeOpenTags(cut.trimEnd())}\n…(생략됨)`;
}

/**
 * 자르고 남은 열린 태그를 닫는다.
 * Telegram 은 짝이 맞지 않는 태그가 있으면 메시지 자체를 거부한다.
 */
export function closeOpenTags(html: string): string {
  const stack: string[] = [];
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?:\s[^>]*)?>/g;

  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const isClosing = match[1] === "/";
    const name = (match[2] ?? "").toLowerCase();
    if (isClosing) {
      const index = stack.lastIndexOf(name);
      if (index !== -1) stack.splice(index, 1);
    } else {
      stack.push(name);
    }
  }

  let result = html;
  for (let i = stack.length - 1; i >= 0; i--) {
    result += `</${stack[i]}>`;
  }
  return result;
}
