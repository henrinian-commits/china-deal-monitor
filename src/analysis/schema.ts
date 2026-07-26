/**
 * AI 분석 결과 스키마와 결정론적 복구 로직.
 *
 * 모델이 JSON mode 를 완벽히 지킨다고 가정하지 않는다:
 *   1) 코드 fence 제거, 앞뒤 잡문 제거 같은 복구는 코드로 먼저 시도한다.
 *   2) 그래도 안 되면 모델에 딱 1회만 재요청한다 (analyze.ts).
 *   3) 계속 실패하면 스키마 검증에서 막고 절대 알림으로 내보내지 않는다.
 */

import { z } from "zod";

export const SCHEMA_VERSION = "1";
export const PROMPT_VERSION = "1";

export const DeadlinePrecision = z.enum(["exact", "date", "relative", "unknown"]);

export const DealCategory = z.enum(["free_credit", "discount", "free_trial", "giveaway", "price_bug", "other"]);

export const PostClaimSchema = z.object({
  claim: z.string().min(1).max(300),
  value: z.string().max(200).nullable().default(null),
  evidence_text: z.string().max(500).nullable().default(null),
});

export const AnalysisSchema = z.object({
  schema_version: z.string().default(SCHEMA_VERSION),
  relevant: z.boolean(),
  category: DealCategory,
  title_ko: z.string().min(1).max(200),
  summary_ko: z.string().min(1).max(1200),
  post_claims: z.array(PostClaimSchema).max(12).default([]),
  eligibility: z.array(z.string().max(300)).max(10).default([]),
  risks: z.array(z.string().max(300)).max(10).default([]),
  is_promotional: z.boolean().default(false),
  deadline: z
    .object({
      text: z.string().max(200).nullable().default(null),
      at: z.string().max(40).nullable().default(null),
      timezone: z.string().max(60).nullable().default(null),
      precision: DeadlinePrecision.default("unknown"),
    })
    .default({ text: null, at: null, timezone: null, precision: "unknown" }),
  official_url_candidates: z.array(z.string().max(500)).max(10).default([]),
  /** 모델의 분류 자기평가일 뿐, 사실 확인 점수가 아니다. */
  classification_confidence: z.number().min(0).max(1).default(0),
});

export type Analysis = z.infer<typeof AnalysisSchema>;

/**
 * 모델 출력에서 JSON 을 결정론적으로 끄집어낸다.
 * 코드 fence, 앞뒤 설명, 스마트 따옴표, 후행 쉼표 정도만 정리한다.
 * 실패하면 null (추측해서 고치지 않는다).
 */
export function extractJsonObject(raw: string): unknown | null {
  if (!raw) return null;

  let text = raw.trim();

  // ```json ... ``` 제거
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  if (fence?.[1]) text = fence[1].trim();

  // 첫 '{' 부터 짝이 맞는 마지막 '}' 까지 잘라낸다 (문자열 안의 중괄호는 무시).
  const sliced = sliceBalancedObject(text);
  if (sliced === null) return null;

  const candidates = [sliced, removeTrailingCommas(sliced)];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // 다음 후보 시도
    }
  }
  return null;
}

function sliceBalancedObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function removeTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, "$1");
}

export interface ValidationSuccess {
  ok: true;
  data: Analysis;
}
export interface ValidationFailure {
  ok: false;
  errorCode: "no_json" | "schema_invalid";
  issues: string[];
}
export type ValidationOutcome = ValidationSuccess | ValidationFailure;

export function validateAnalysis(rawOutput: string): ValidationOutcome {
  const parsed = extractJsonObject(rawOutput);
  if (parsed === null) {
    return { ok: false, errorCode: "no_json", issues: ["출력에서 JSON 객체를 찾지 못했습니다."] };
  }

  const result = AnalysisSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      errorCode: "schema_invalid",
      issues: result.error.issues.slice(0, 8).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    };
  }

  return { ok: true, data: result.data };
}

/**
 * 모델이 지어낸 URL 을 제거한다.
 * 원문(제목+본문)에 실제로 등장한 URL 만 후보로 남긴다.
 */
export function filterHallucinatedUrls(candidates: string[], sourceText: string): string[] {
  const sourceUrls = new Set(extractUrls(sourceText).map(canonicalizeForCompare));

  const kept: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;

    // https 가 아닌 것은 애초에 버린다.
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;

    if (sourceUrls.has(canonicalizeForCompare(trimmed))) {
      kept.push(trimmed);
    }
  }
  return [...new Set(kept)];
}

export function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'()[\]{}]+/gi);
  if (!matches) return [];
  return matches.map((url) => url.replace(/[.,;:!?]+$/, ""));
}

function canonicalizeForCompare(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.hash = "";
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.replace(/\/+$/, "");
    return `${host}${path}${url.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

/**
 * 기한 정규화.
 * 모델이 준 절대 시각은 확실할 때만 받아들인다.
 * "오늘까지", "月底" 같은 상대 표현은 원문만 보존하고 at 은 null 로 둔다.
 */
export function normalizeDeadline(deadline: Analysis["deadline"]): Analysis["deadline"] {
  const precision = deadline.precision;

  if (precision === "relative" || precision === "unknown") {
    return { ...deadline, at: null };
  }

  if (!deadline.at) return { ...deadline, at: null };

  const parsed = Date.parse(deadline.at);
  if (Number.isNaN(parsed)) {
    // 파싱 못 하는 값은 버리고 원문만 남긴다.
    return { ...deadline, at: null, precision: "relative" };
  }

  return { ...deadline, at: new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z") };
}
