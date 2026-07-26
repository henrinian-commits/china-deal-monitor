/** JSON-only 프롬프트. 모델 이름과 무관하게 같은 문장을 쓴다. */

import { SCHEMA_VERSION } from "./schema";

export const SYSTEM_PROMPT = [
  "You are a strict information extractor for a deal-monitoring bot.",
  "You read posts from Chinese tech communities and decide whether the post describes a real, actionable benefit",
  "(free credits, discount, free trial, giveaway, or a price bug) for AI or cloud products.",
  "",
  "Hard rules:",
  "1. Respond with a SINGLE JSON object and nothing else. No prose, no markdown, no code fences.",
  "2. Never invent URLs. Only list URLs that appear verbatim in the provided post text.",
  "3. Never state a claim as confirmed fact. Everything you extract is what the POST CLAIMS.",
  "4. title_ko and summary_ko must be written in Korean.",
  "5. If the post is a question, a review, a job ad, an account-sharing/reselling offer, or has no",
  "   verifiable benefit condition, set relevant=false.",
  "6. For deadlines: copy the original wording into deadline.text. Only fill deadline.at with an",
  "   absolute ISO-8601 timestamp when the post states an unambiguous absolute date/time.",
  '   For wording like "오늘까지", "月底", "限时" use precision="relative" and at=null.',
  "7. classification_confidence is your own confidence in the CLASSIFICATION only. It is not a fact check.",
].join("\n");

export function buildUserPrompt(input: {
  siteName: string;
  channelName: string;
  title: string;
  body: string | null;
  url: string;
  isPromotionalChannel: boolean;
}): string {
  const bodyText = input.body?.trim() ? input.body.trim() : "(본문 없음 / body not available)";

  return [
    "Return JSON matching exactly this shape:",
    "{",
    `  "schema_version": "${SCHEMA_VERSION}",`,
    '  "relevant": boolean,',
    '  "category": "free_credit"|"discount"|"free_trial"|"giveaway"|"price_bug"|"other",',
    '  "title_ko": string,',
    '  "summary_ko": string,',
    '  "post_claims": [{"claim": string, "value": string|null, "evidence_text": string|null}],',
    '  "eligibility": [string],',
    '  "risks": [string],',
    '  "is_promotional": boolean,',
    '  "deadline": {"text": string|null, "at": string|null, "timezone": string|null, "precision": "exact"|"date"|"relative"|"unknown"},',
    '  "official_url_candidates": [string],',
    '  "classification_confidence": number',
    "}",
    "",
    `SITE: ${input.siteName}`,
    `BOARD: ${input.channelName}`,
    input.isPromotionalChannel ? "NOTE: This board is known to contain promotional/advertising posts." : "",
    `POST_URL: ${input.url}`,
    `POST_TITLE: ${input.title}`,
    "POST_BODY:",
    bodyText,
    "",
    "JSON:",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export const REPAIR_PROMPT = [
  "Your previous reply was not valid JSON for the required schema.",
  "Reply again with ONLY the corrected JSON object. No explanation, no markdown, no code fences.",
].join(" ");
