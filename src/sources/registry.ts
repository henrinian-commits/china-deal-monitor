/**
 * 어댑터 레지스트리.
 *
 * 핵심 로직에 사이트별 if 문을 퍼뜨리지 않기 위해, sites.adapter 값으로만 구현을 고른다.
 * 등록되지 않은 adapter 이름은 조용히 무시하지 않고 명시적으로 null 을 돌려준다.
 */

import type { AppConfig } from "../env";
import type { FetchContext, SourceAdapter } from "../types";
import { discourseAdapter } from "./discourse";
import { genericRssAdapter } from "./generic-rss";
import { v2exAdapter } from "./v2ex";

const REGISTRY: Record<string, SourceAdapter> = {
  v2ex: v2exAdapter,
  discourse: discourseAdapter,
  generic_rss: genericRssAdapter,
  // HostLoc(Discuz) 은 아직 전용 파서가 없다. 공개 RSS 주소를 사람이 확인해
  // feed_url 에 넣으면 일반 RSS 어댑터로 동작한다.
  discuz: genericRssAdapter,
};

export function getAdapter(adapterName: string): SourceAdapter | null {
  return REGISTRY[adapterName] ?? null;
}

export function listAdapterNames(): string[] {
  return Object.keys(REGISTRY);
}

export function createFetchContext(config: AppConfig, overrides: Partial<FetchContext> = {}): FetchContext {
  return {
    timeoutMs: config.fetchTimeoutMs,
    maxResponseBytes: config.fetchMaxResponseBytes,
    userAgent: config.fetchUserAgent,
    fetchImpl: fetch,
    now: () => new Date(),
    ...overrides,
  };
}
