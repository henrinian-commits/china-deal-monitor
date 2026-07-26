/** 도메인 전반에서 쓰는 타입. DB row 모양과 파이프라인 메시지를 한곳에 모은다. */

export type VerificationStatus = "unverified" | "probing" | "verified" | "blocked" | "unstable" | "disabled";

export type ChannelType = "category" | "node" | "tag" | "feed" | "latest" | "telegram";

export interface SiteRow {
  id: number;
  slug: string;
  display_name: string;
  base_url: string;
  adapter: string;
  enabled: number;
  policy_notes: string | null;
}

export interface SourceChannelRow {
  id: number;
  site_id: number;
  slug: string;
  display_name: string;
  external_key: string | null;
  feed_url: string | null;
  channel_type: ChannelType;
  priority: number;
  poll_interval_minutes: number;
  prefilter_threshold: number;
  send_to_ai: number;
  is_promotional: number;
  is_safety_net: number;
  title_only: number;
  enabled: number;
  verification_status: VerificationStatus;
  last_polled_at: string | null;
  next_poll_at: string | null;
  cursor: string | null;
  etag: string | null;
  last_modified: string | null;
  consecutive_failures: number;
  last_error_code: string | null;
  last_error_at: string | null;
  last_success_at: string | null;
  circuit_open_until: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
}

/** 채널 + 소속 사이트를 함께 들고 다니는 형태 (어댑터에 넘기는 단위) */
export interface SourceChannel extends SourceChannelRow {
  site: SiteRow;
}

export interface ProbeResult {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  contentType: string | null;
  responseBytes: number | null;
  parserOk: boolean;
  itemCount: number;
  etag: string | null;
  lastModified: string | null;
  errorCode: string | null;
  /** 어댑터가 실제로 시도한 URL. 검증 성공 시 feed_url 로 저장한다. */
  resolvedUrl: string | null;
  note?: string;
}

/** 어댑터가 정규화해서 돌려주는 게시글 */
export interface NormalizedItem {
  externalId: string | null;
  canonicalUrl: string;
  title: string;
  author: string | null;
  postedAt: string | null;
  excerpt: string | null;
  body: string | null;
}

export interface FetchResult {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  contentType: string | null;
  responseBytes: number | null;
  parserOk: boolean;
  items: NormalizedItem[];
  etag: string | null;
  lastModified: string | null;
  /** 304 Not Modified 처럼 "바뀐 게 없음" 인 경우 */
  notModified: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  nextCursor: string | null;
  resolvedUrl: string | null;
}

export interface FetchContext {
  timeoutMs: number;
  maxResponseBytes: number;
  userAgent: string;
  /** 테스트에서 주입 가능하도록 fetch 를 넘긴다. */
  fetchImpl: typeof fetch;
  now: () => Date;
}

export interface SourceAdapter {
  readonly name: string;
  probe(channel: SourceChannel, ctx: FetchContext): Promise<ProbeResult>;
  fetch(channel: SourceChannel, ctx: FetchContext): Promise<FetchResult>;
}

// ---------------------------------------------------------------------------
// 큐 작업
// ---------------------------------------------------------------------------

export interface FetchChannelJob {
  type: "fetch_channel";
  jobKey: string;
  channelId: number;
  runId: string;
}

export interface AnalyzeItemJob {
  type: "analyze_item";
  jobKey: string;
  itemId: number;
  itemVersionId: number;
}

export interface DeliverOutboxJob {
  type: "deliver_outbox";
  jobKey: string;
  outboxId: number;
}

export type Job = FetchChannelJob | AnalyzeItemJob | DeliverOutboxJob;

// ---------------------------------------------------------------------------
// 규칙 필터
// ---------------------------------------------------------------------------

export interface RuleResult {
  score: number;
  matched_positive: string[];
  matched_negative: string[];
  reason: string;
  should_analyze: boolean;
  threshold: number;
}
