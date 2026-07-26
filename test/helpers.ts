import { env } from "cloudflare:test";
import { Repo } from "../src/db/repo";
import { loadConfig, type AppConfig, type Env } from "../src/env";
import type { FetchContext, NormalizedItem, SourceChannel } from "../src/types";

/** 테스트마다 DB 를 비운다. 외래키 순서를 고려해 자식 테이블부터 지운다. */
export async function resetDb(): Promise<void> {
  const tables = [
    "post_claims",
    "verified_facts",
    "deals",
    "notification_outbox",
    "analyses",
    "item_versions",
    "items",
    "source_runs",
    "source_channels",
    "sites",
    "usage_daily",
    "processed_jobs",
  ];
  for (const table of tables) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
}

export function repo(): Repo {
  return new Repo(env.DB);
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig(env as unknown as Env), ...overrides };
}

export interface SeedChannelOptions {
  siteSlug?: string;
  siteName?: string;
  baseUrl?: string;
  adapter?: string;
  siteEnabled?: boolean;
  channelSlug?: string;
  displayName?: string;
  externalKey?: string | null;
  feedUrl?: string | null;
  channelType?: string;
  priority?: number;
  pollIntervalMinutes?: number;
  threshold?: number;
  sendToAi?: boolean;
  isPromotional?: boolean;
  isSafetyNet?: boolean;
  titleOnly?: boolean;
  enabled?: boolean;
  verificationStatus?: string;
  nextPollAt?: string | null;
}

/** 사이트 + 채널 한 쌍을 만들고 채널 id 를 돌려준다. */
export async function seedChannel(options: SeedChannelOptions = {}): Promise<number> {
  const siteSlug = options.siteSlug ?? "v2ex";

  await env.DB.prepare(
    `INSERT INTO sites (slug, display_name, base_url, adapter, enabled)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(slug) DO UPDATE SET enabled = excluded.enabled`,
  )
    .bind(
      siteSlug,
      options.siteName ?? "V2EX",
      options.baseUrl ?? "https://www.v2ex.com",
      options.adapter ?? "v2ex",
      options.siteEnabled === false ? 0 : 1,
    )
    .run();

  const site = await env.DB.prepare(`SELECT id FROM sites WHERE slug = ?1`).bind(siteSlug).first<{ id: number }>();
  if (!site) throw new Error("site 생성 실패");

  const row = await env.DB.prepare(
    `INSERT INTO source_channels
       (site_id, slug, display_name, external_key, feed_url, channel_type, priority,
        poll_interval_minutes, prefilter_threshold, send_to_ai, is_promotional, is_safety_net,
        title_only, enabled, verification_status, next_poll_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
     RETURNING id`,
  )
    .bind(
      site.id,
      options.channelSlug ?? "promotions",
      options.displayName ?? "优惠信息",
      // null 은 "명시적으로 비움" 이므로 기본값으로 되돌리지 않는다.
      options.externalKey === undefined ? "promotions" : options.externalKey,
      options.feedUrl === undefined ? "https://www.v2ex.com/feed/promotions.xml" : options.feedUrl,
      options.channelType ?? "node",
      options.priority ?? 1,
      options.pollIntervalMinutes ?? 20,
      options.threshold ?? 3,
      options.sendToAi === false ? 0 : 1,
      options.isPromotional ? 1 : 0,
      options.isSafetyNet ? 1 : 0,
      options.titleOnly ? 1 : 0,
      options.enabled === false ? 0 : 1,
      options.verificationStatus ?? "verified",
      options.nextPollAt === undefined ? null : options.nextPollAt,
    )
    .first<{ id: number }>();

  if (!row) throw new Error("channel 생성 실패");
  return row.id;
}

export async function loadChannel(channelId: number): Promise<SourceChannel> {
  const channel = await repo().getChannel(channelId);
  if (!channel) throw new Error(`channel ${channelId} 를 찾을 수 없습니다.`);
  return channel;
}

export function makeItem(overrides: Partial<NormalizedItem> = {}): NormalizedItem {
  return {
    externalId: "1001",
    canonicalUrl: "https://www.v2ex.com/t/1001",
    title: "OpenAI API 免费额度 限时领取",
    author: "tester",
    postedAt: "2026-07-01T00:00:00Z",
    excerpt: "免费 API credits",
    body: "OpenAI 免费 API credits 领取, 限时 3天",
    ...overrides,
  };
}

/** 고정된 응답을 돌려주는 fetch 대역. 실제 네트워크를 쓰지 않는다. */
export function stubFetch(responder: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return responder(url, init);
  }) as typeof fetch;
}

export function makeFetchContext(fetchImpl: typeof fetch, overrides: Partial<FetchContext> = {}): FetchContext {
  return {
    timeoutMs: 5000,
    maxResponseBytes: 1_000_000,
    userAgent: "test-agent/1.0",
    fetchImpl,
    now: () => new Date("2026-07-26T00:00:00Z"),
    ...overrides,
  };
}

export function xmlResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/rss+xml; charset=utf-8", ...(init.headers ?? {}) },
    ...init,
  });
}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...(init.headers ?? {}) },
    ...init,
  });
}
