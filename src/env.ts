/**
 * Worker 환경 바인딩과 설정값.
 *
 * 원칙: 모델 이름, 예산, 타임아웃 같은 값은 코드에 고정하지 않고 전부 여기서 읽는다.
 */

export interface Env {
  // --- 바인딩 (wrangler.jsonc) ---
  DB: D1Database;
  JOBS: Queue<unknown>;
  AI?: Ai;

  // --- vars ---
  ENVIRONMENT: string;
  TELEGRAM_MODE: string;
  DIAGNOSTICS_ENABLED: string;

  AI_PROVIDER: string;
  AI_MODEL: string;
  AI_BASE_URL: string;
  AI_TIMEOUT_MS: string;
  AI_MAX_INPUT_CHARS: string;
  AI_MAX_OUTPUT_TOKENS: string;

  MAX_AI_CALLS_PER_DAY: string;
  MAX_TELEGRAM_SENDS_PER_DAY: string;

  FETCH_TIMEOUT_MS: string;
  FETCH_MAX_RESPONSE_BYTES: string;
  FETCH_USER_AGENT: string;

  SCHEDULER_MAX_CHANNELS_PER_TICK: string;
  CIRCUIT_BREAKER_THRESHOLD: string;
  BACKOFF_BASE_MINUTES: string;
  BACKOFF_MAX_MINUTES: string;

  RETENTION_DAYS_SOURCE_RUNS: string;
  RETENTION_DAYS_RAW_ANALYSIS: string;

  // --- secrets (.dev.vars / wrangler secret) ---
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  ADMIN_TOKEN?: string;
  AI_API_KEY?: string;
}

export type AiProvider = "workers_ai" | "openai_compatible" | "none";
export type TelegramMode = "dry_run" | "live";

export interface AppConfig {
  environment: string;
  isProduction: boolean;

  telegramMode: TelegramMode;
  diagnosticsEnabled: boolean;

  aiProvider: AiProvider;
  aiModel: string;
  aiBaseUrl: string;
  aiTimeoutMs: number;
  aiMaxInputChars: number;
  aiMaxOutputTokens: number;

  maxAiCallsPerDay: number;
  maxTelegramSendsPerDay: number;

  fetchTimeoutMs: number;
  fetchMaxResponseBytes: number;
  fetchUserAgent: string;

  schedulerMaxChannelsPerTick: number;
  circuitBreakerThreshold: number;
  backoffBaseMinutes: number;
  backoffMaxMinutes: number;

  retentionDaysSourceRuns: number;
  retentionDaysRawAnalysis: number;
}

function intVar(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function boolVar(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  return raw === "true" || raw === "1";
}

function aiProviderVar(raw: string | undefined): AiProvider {
  if (raw === "openai_compatible" || raw === "none" || raw === "workers_ai") return raw;
  return "workers_ai";
}

export function loadConfig(env: Env): AppConfig {
  const environment = env.ENVIRONMENT || "development";

  // Telegram 은 토큰/대화방이 둘 다 있을 때만 실제 전송이 가능하다.
  // 설정이 "live" 라도 secret 이 없으면 안전한 쪽(dry_run)으로 내려간다.
  const wantsLive = env.TELEGRAM_MODE === "live";
  const hasTelegramSecrets = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  const telegramMode: TelegramMode = wantsLive && hasTelegramSecrets ? "live" : "dry_run";

  return {
    environment,
    isProduction: environment === "production",

    telegramMode,
    diagnosticsEnabled: boolVar(env.DIAGNOSTICS_ENABLED, true),

    aiProvider: aiProviderVar(env.AI_PROVIDER),
    aiModel: env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    aiBaseUrl: env.AI_BASE_URL || "",
    aiTimeoutMs: intVar(env.AI_TIMEOUT_MS, 30_000, 1_000, 120_000),
    aiMaxInputChars: intVar(env.AI_MAX_INPUT_CHARS, 6_000, 500, 60_000),
    // 너무 작으면 JSON 이 중간에 잘려 검증에 실패한다. (실제로 1200 에서 잘렸다)
    aiMaxOutputTokens: intVar(env.AI_MAX_OUTPUT_TOKENS, 2_500, 256, 32_000),

    maxAiCallsPerDay: intVar(env.MAX_AI_CALLS_PER_DAY, 50, 0, 100_000),
    maxTelegramSendsPerDay: intVar(env.MAX_TELEGRAM_SENDS_PER_DAY, 100, 0, 100_000),

    fetchTimeoutMs: intVar(env.FETCH_TIMEOUT_MS, 10_000, 1_000, 60_000),
    fetchMaxResponseBytes: intVar(env.FETCH_MAX_RESPONSE_BYTES, 2_000_000, 10_000, 20_000_000),
    fetchUserAgent: env.FETCH_USER_AGENT || "china-deal-monitor/0.1",

    schedulerMaxChannelsPerTick: intVar(env.SCHEDULER_MAX_CHANNELS_PER_TICK, 8, 1, 100),
    circuitBreakerThreshold: intVar(env.CIRCUIT_BREAKER_THRESHOLD, 5, 1, 100),
    backoffBaseMinutes: intVar(env.BACKOFF_BASE_MINUTES, 5, 1, 1440),
    backoffMaxMinutes: intVar(env.BACKOFF_MAX_MINUTES, 360, 5, 10_080),

    retentionDaysSourceRuns: intVar(env.RETENTION_DAYS_SOURCE_RUNS, 14, 1, 3650),
    retentionDaysRawAnalysis: intVar(env.RETENTION_DAYS_RAW_ANALYSIS, 30, 1, 3650),
  };
}
