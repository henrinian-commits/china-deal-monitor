/**
 * 규칙 기반 사전 필터.
 *
 * 모든 글을 AI 에 보내지 않는다. 여기서 결정론적으로 점수를 매기고,
 * 채널 성격(전용 할인 / 관련 / 홍보 / 안전망)에 따라 다른 기준을 적용한다.
 *
 * 결과에는 항상 score / matched_positive / matched_negative / reason / should_analyze 를 남겨
 * 나중에 "왜 걸렀는지"를 사람이 확인할 수 있게 한다.
 */

import type { NormalizedItem, RuleResult, SourceChannel } from "../types";
import { KEYWORDS, type KeywordRule } from "./keywords";

/**
 * 텍스트 정규화.
 *  - Unicode NFKC (전각 → 반각, 호환 문자 통일)
 *  - 소문자화
 *  - 공백 정리
 * 중국어에는 단어 경계가 없으므로 부분 문자열 매칭을 쓰되,
 * 라틴 문자 키워드는 단어 경계를 확인해 'api' 가 'rapid' 에 걸리지 않게 한다.
 */
export function normalizeText(input: string): string {
  return input.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

const LATIN_ONLY = /^[a-z0-9 ._-]+$/;

function matches(haystack: string, rule: KeywordRule): boolean {
  const term = rule.term;
  if (!LATIN_ONLY.test(term)) {
    // 중국어/한국어: 단어 경계 개념이 없으므로 그대로 포함 여부만 본다.
    return haystack.includes(term);
  }
  // 라틴 문자: 앞뒤가 영숫자가 아닌 경우에만 일치로 본다.
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(haystack);
}

export interface PrefilterInput {
  title: string;
  body: string | null;
  excerpt: string | null;
}

export function toPrefilterInput(item: NormalizedItem): PrefilterInput {
  return { title: item.title, body: item.body, excerpt: item.excerpt };
}

/**
 * 채널 성격을 요약한다. DB row 의 0/1 을 매번 해석하지 않도록 한 곳에 모은다.
 */
export interface ChannelProfile {
  /** 전용 할인 게시판: 채널 자체에 가중치를 주고 낮은 기준을 쓴다. */
  isDedicatedDeal: boolean;
  isPromotional: boolean;
  isSafetyNet: boolean;
  titleOnly: boolean;
  threshold: number;
  sendToAi: boolean;
}

export function channelProfile(channel: SourceChannel): ChannelProfile {
  return {
    isDedicatedDeal: channel.priority === 1 && channel.is_safety_net === 0 && channel.is_promotional === 0,
    isPromotional: channel.is_promotional === 1,
    isSafetyNet: channel.is_safety_net === 1,
    titleOnly: channel.title_only === 1,
    threshold: channel.prefilter_threshold,
    sendToAi: channel.send_to_ai === 1,
  };
}

export function evaluateRules(input: PrefilterInput, profile: ChannelProfile): RuleResult {
  // 안전망/제목전용 채널은 제목만 본다.
  const parts = profile.titleOnly ? [input.title] : [input.title, input.excerpt ?? "", input.body ?? ""];
  const titleText = normalizeText(input.title);
  const fullText = normalizeText(parts.join(" \n "));

  const matchedPositive: string[] = [];
  const matchedNegative: string[] = [];

  let benefitScore = 0;
  let productScore = 0;
  let urgencyScore = 0;
  let negativeScore = 0;

  for (const rule of KEYWORDS) {
    if (!matches(fullText, rule)) continue;

    // 제목에 나온 신호는 본문에만 있는 것보다 신뢰도가 높다.
    const inTitle = matches(titleText, rule);
    const weight = rule.weight * (inTitle ? 1.3 : 1);

    switch (rule.group) {
      case "benefit":
        benefitScore += weight;
        matchedPositive.push(rule.label);
        break;
      case "product":
        productScore += weight;
        matchedPositive.push(rule.label);
        break;
      case "urgency":
        urgencyScore += weight;
        matchedPositive.push(rule.label);
        break;
      case "negative":
        negativeScore += weight; // 음수
        matchedNegative.push(rule.label);
        break;
    }
  }

  // 한 그룹의 키워드가 여러 개 걸려도 점수가 무한정 커지지 않게 상한을 둔다.
  // 상한 합이 약 10.5 가 되도록 잡아, 채널별 기준(3/6/9/10)이 실제로 구분력을 갖게 한다.
  benefitScore = Math.min(benefitScore, 5);
  productScore = Math.min(productScore, 4);
  urgencyScore = Math.min(urgencyScore, 1.5);

  const hasBenefit = benefitScore > 0;
  const hasProduct = productScore > 0;

  let score = benefitScore + productScore + urgencyScore + negativeScore;
  const reasons: string[] = [];

  // 전용 할인 게시판은 채널 자체가 신호다.
  if (profile.isDedicatedDeal) {
    score += 2;
    reasons.push("전용 할인 게시판 가중치 +2");
  }

  // 관련 게시판(전용도 홍보도 안전망도 아님)은 조합이 있어야 한다.
  const requiresCombination = !profile.isDedicatedDeal;
  let combinationOk = true;
  if (requiresCombination && !(hasBenefit && hasProduct)) {
    combinationOk = false;
    reasons.push("AI/클라우드 신호와 혜택 신호의 조합이 없음");
  }

  // 홍보 채널과 안전망은 더 엄격하게.
  if (profile.isPromotional) {
    score -= 1.5;
    reasons.push("홍보성 채널 감점 -1.5");
  }
  if (profile.isSafetyNet) {
    // 전체 최신 글은 가장 잡음이 많으므로 홍보 채널보다도 크게 깎는다.
    score -= 2;
    reasons.push("안전망 채널 감점 -2");
  }

  score = Math.round(score * 100) / 100;

  const meetsThreshold = score >= profile.threshold;
  const blockedByNegative = negativeScore <= -5;
  if (blockedByNegative) reasons.push("강한 부정 신호로 차단");

  const shouldAnalyze = profile.sendToAi && combinationOk && meetsThreshold && !blockedByNegative;

  if (meetsThreshold) {
    reasons.push(`점수 ${score} >= 기준 ${profile.threshold}`);
  } else {
    reasons.push(`점수 ${score} < 기준 ${profile.threshold}`);
  }
  if (!profile.sendToAi) reasons.push("채널 설정상 AI 분석 비활성");

  return {
    score,
    matched_positive: [...new Set(matchedPositive)],
    matched_negative: [...new Set(matchedNegative)],
    reason: reasons.join("; "),
    should_analyze: shouldAnalyze,
    threshold: profile.threshold,
  };
}

/**
 * AI 예산이 소진됐을 때 "그래도 알릴 만한가"를 판단한다.
 * 기준을 크게 넘고 위험 신호가 없는 소수만 원문 폴백으로 보낸다.
 */
export function qualifiesForFallback(rule: RuleResult): boolean {
  if (rule.matched_negative.length > 0) return false;
  return rule.score >= rule.threshold + 4;
}
