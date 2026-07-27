/**
 * 분석 실행기.
 *
 * 순서:
 *   1) 예산 확인 → 초과면 아예 호출하지 않는다.
 *   2) JSON-only 프롬프트로 1회 호출.
 *   3) 코드로 결정론적 복구 시도 (fence 제거 등).
 *   4) 그래도 실패하면 딱 1회만 "JSON 다시 내놔" 재요청.
 *   5) 그래도 실패하면 실패로 확정. 절대 추측해서 채우지 않는다.
 */

import type { AppConfig } from "../env";
import type { ModelClient, ModelMessage } from "./model";
import { HttpError } from "../lib/http";
import { REPAIR_PROMPT, SYSTEM_PROMPT, buildKoreanRepairPrompt, buildUserPrompt } from "./prompt";
import {
  type Analysis,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  filterHallucinatedUrls,
  normalizeDeadline,
  validateAnalysis,
} from "./schema";

export type AnalysisStatus = "ok" | "repaired" | "invalid_json" | "not_korean" | "failed" | "budget_exceeded";

export interface AnalyzeInput {
  siteName: string;
  channelName: string;
  title: string;
  body: string | null;
  url: string;
  isPromotionalChannel: boolean;
}

export interface AnalyzeOutcome {
  status: AnalysisStatus;
  analysis: Analysis | null;
  rawOutput: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  callCount: number;
  errorCode: string | null;
  issues: string[];
  promptVersion: string;
  schemaVersion: string;
}

/** 본문이 너무 길면 잘라낸다. 모델 비용과 CPU 시간을 예측 가능하게 유지한다. */
export function truncateBody(body: string | null, maxChars: number): string | null {
  if (!body) return null;
  if (body.length <= maxChars) return body;
  return `${body.slice(0, maxChars)}\n…(이하 생략)`;
}

export async function analyzeItem(
  client: ModelClient,
  config: AppConfig,
  input: AnalyzeInput,
): Promise<AnalyzeOutcome> {
  const body = truncateBody(input.body, config.aiMaxInputChars);
  const userPrompt = buildUserPrompt({ ...input, body });

  const messages: ModelMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userPrompt },
  ];

  const base = {
    promptVersion: PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION,
  };

  // --- 1차 호출 ---
  let firstResponse;
  try {
    firstResponse = await client.complete(messages);
  } catch (error) {
    return {
      status: "failed",
      analysis: null,
      rawOutput: null,
      inputTokens: null,
      outputTokens: null,
      callCount: 1,
      errorCode: error instanceof HttpError ? error.code : "ai_error",
      issues: ["모델 호출 자체가 실패했습니다."],
      ...base,
    };
  }

  const firstCheck = validateAnalysis(firstResponse.text);
  if (firstCheck.ok) {
    return {
      status: "ok",
      analysis: postProcess(firstCheck.data, input),
      rawOutput: firstResponse.text,
      inputTokens: firstResponse.inputTokens,
      outputTokens: firstResponse.outputTokens,
      callCount: 1,
      errorCode: null,
      issues: [],
      ...base,
    };
  }

  // --- 복구 재요청은 딱 1회 ---
  // 실패 원인에 맞는 지시를 보낸다. JSON 이 깨진 것과 번역이 덜 된 것은 고칠 지점이 다르다.
  const repairInstruction =
    firstCheck.errorCode === "not_korean" ? buildKoreanRepairPrompt(firstCheck.issues) : REPAIR_PROMPT;

  let repairResponse;
  try {
    repairResponse = await client.complete([
      ...messages,
      { role: "assistant", content: firstResponse.text.slice(0, 2000) },
      { role: "user", content: repairInstruction },
    ]);
  } catch (error) {
    return {
      status: "failed",
      analysis: null,
      rawOutput: firstResponse.text,
      inputTokens: firstResponse.inputTokens,
      outputTokens: firstResponse.outputTokens,
      callCount: 2,
      errorCode: error instanceof HttpError ? error.code : "ai_error",
      issues: firstCheck.issues,
      ...base,
    };
  }

  const secondCheck = validateAnalysis(repairResponse.text);
  if (secondCheck.ok) {
    return {
      status: "repaired",
      analysis: postProcess(secondCheck.data, input),
      rawOutput: repairResponse.text,
      inputTokens: sumNullable(firstResponse.inputTokens, repairResponse.inputTokens),
      outputTokens: sumNullable(firstResponse.outputTokens, repairResponse.outputTokens),
      callCount: 2,
      errorCode: null,
      issues: firstCheck.issues,
      ...base,
    };
  }

  return {
    // 두 번 시도해도 번역이 안 된 경우는 JSON 오류와 구분해 기록한다.
    status: secondCheck.errorCode === "not_korean" ? "not_korean" : "invalid_json",
    analysis: null,
    rawOutput: repairResponse.text,
    inputTokens: sumNullable(firstResponse.inputTokens, repairResponse.inputTokens),
    outputTokens: sumNullable(firstResponse.outputTokens, repairResponse.outputTokens),
    callCount: 2,
    errorCode: secondCheck.errorCode,
    issues: [...firstCheck.issues, ...secondCheck.issues],
    ...base,
  };
}

/**
 * 검증을 통과한 결과에도 코드로 강제하는 규칙을 적용한다.
 *   - 원문에 없는 URL 제거
 *   - 모호한 기한의 절대 시각 제거
 */
function postProcess(analysis: Analysis, input: AnalyzeInput): Analysis {
  const sourceText = [input.title, input.body ?? "", input.url].join("\n");
  return {
    ...analysis,
    official_url_candidates: filterHallucinatedUrls(analysis.official_url_candidates, sourceText),
    deadline: normalizeDeadline(analysis.deadline),
  };
}

function sumNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

// ---------------------------------------------------------------------------
// 예산 guard
// ---------------------------------------------------------------------------

export interface BudgetState {
  aiCallsToday: number;
  telegramSendsToday: number;
}

export function isAiBudgetExhausted(state: BudgetState, config: AppConfig): boolean {
  return state.aiCallsToday >= config.maxAiCallsPerDay;
}

export function isTelegramBudgetExhausted(state: BudgetState, config: AppConfig): boolean {
  return state.telegramSendsToday >= config.maxTelegramSendsPerDay;
}
