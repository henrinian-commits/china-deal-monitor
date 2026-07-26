/**
 * V2EX 어댑터.
 *
 * 공개 RSS 피드만 사용한다. 로그인/우회 없음.
 *   - 노드 피드 후보:  https://www.v2ex.com/feed/{node}.xml
 *   - 전체 최신 후보:  https://www.v2ex.com/index.xml
 *
 * 위 URL 은 "후보"이며, 실제로 동작하는지는 배포된 Worker 에서 probe 로 확인해야 한다.
 * probe 가 통과하기 전에는 채널이 enabled=0, verification_status='unverified' 로 남는다.
 */

import type { FetchResult, NormalizedItem, ProbeResult, SourceAdapter, SourceChannel } from "../types";
import { HttpError, classifyStatus, safeFetch, sanitizeErrorMessage } from "../lib/http";
import { parseFeed, parseFeedDate } from "../lib/xml";

const ALLOWED_HOSTS = ["v2ex.com"];

/** 채널 설정에서 시도할 URL 을 만든다. feed_url 이 이미 검증돼 있으면 그것을 쓴다. */
export function v2exCandidateUrl(channel: SourceChannel): string | null {
  if (channel.feed_url) return channel.feed_url;
  if (channel.channel_type === "latest") return "https://www.v2ex.com/index.xml";
  if (channel.external_key) {
    const node = encodeURIComponent(channel.external_key);
    return `https://www.v2ex.com/feed/${node}.xml`;
  }
  return null;
}

/** V2EX 글 URL 에서 topic id 를 뽑는다. 예: https://www.v2ex.com/t/123456#reply3 -> "123456" */
export function extractV2exTopicId(url: string): string | null {
  const match = /\/t\/(\d+)/.exec(url);
  return match?.[1] ?? null;
}

export const v2exAdapter: SourceAdapter = {
  name: "v2ex",

  async probe(channel, ctx): Promise<ProbeResult> {
    const url = v2exCandidateUrl(channel);
    if (!url) {
      return emptyProbe("no_candidate_url", "external_key 또는 feed_url 이 없어 시도할 URL 이 없습니다.");
    }

    const startedAt = Date.now();
    try {
      const response = await safeFetch(url, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: ALLOWED_HOSTS,
      });

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          latencyMs: response.latencyMs,
          contentType: response.contentType,
          responseBytes: response.bytes,
          parserOk: false,
          itemCount: 0,
          etag: response.etag,
          lastModified: response.lastModified,
          errorCode: classifyStatus(response.status),
          resolvedUrl: url,
        };
      }

      const entries = parseFeed(response.body);
      const parserOk = entries.length > 0;

      return {
        ok: parserOk,
        status: response.status,
        latencyMs: response.latencyMs,
        contentType: response.contentType,
        responseBytes: response.bytes,
        parserOk,
        itemCount: entries.length,
        etag: response.etag,
        lastModified: response.lastModified,
        errorCode: parserOk ? null : "parser_empty",
        resolvedUrl: url,
        note: parserOk ? undefined : "응답은 받았지만 피드 항목을 하나도 해석하지 못했습니다.",
      };
    } catch (error) {
      const code = error instanceof HttpError ? error.code : "unknown_error";
      return {
        ok: false,
        status: null,
        latencyMs: Date.now() - startedAt,
        contentType: null,
        responseBytes: null,
        parserOk: false,
        itemCount: 0,
        etag: null,
        lastModified: null,
        errorCode: code,
        resolvedUrl: url,
        note: sanitizeErrorMessage(error),
      };
    }
  },

  async fetch(channel, ctx): Promise<FetchResult> {
    const url = v2exCandidateUrl(channel);
    if (!url) {
      return failedFetch("no_candidate_url", "시도할 URL 이 없습니다.");
    }

    const startedAt = Date.now();
    try {
      const response = await safeFetch(url, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: ALLOWED_HOSTS,
        etag: channel.etag,
        lastModified: channel.last_modified,
      });

      if (response.notModified) {
        return {
          ok: true,
          status: response.status,
          latencyMs: response.latencyMs,
          contentType: response.contentType,
          responseBytes: 0,
          parserOk: true,
          items: [],
          etag: response.etag ?? channel.etag,
          lastModified: response.lastModified ?? channel.last_modified,
          notModified: true,
          errorCode: null,
          errorMessage: null,
          nextCursor: channel.cursor,
          resolvedUrl: url,
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          latencyMs: response.latencyMs,
          contentType: response.contentType,
          responseBytes: response.bytes,
          parserOk: false,
          items: [],
          etag: null,
          lastModified: null,
          notModified: false,
          errorCode: classifyStatus(response.status),
          errorMessage: `HTTP ${response.status}`,
          nextCursor: channel.cursor,
          resolvedUrl: url,
        };
      }

      const entries = parseFeed(response.body);
      const items: NormalizedItem[] = [];
      for (const entry of entries) {
        if (!entry.link) continue;
        const externalId = extractV2exTopicId(entry.link) ?? (entry.id ? extractV2exTopicId(entry.id) : null);
        items.push({
          externalId,
          canonicalUrl: entry.link,
          title: entry.title,
          author: entry.author,
          postedAt: parseFeedDate(entry.published),
          excerpt: entry.summary,
          // 안전망 채널은 제목만 본다 (지침 2장)
          body: channel.title_only ? null : (entry.content ?? entry.summary),
        });
      }

      return {
        ok: true,
        status: response.status,
        latencyMs: response.latencyMs,
        contentType: response.contentType,
        responseBytes: response.bytes,
        parserOk: entries.length > 0,
        items,
        etag: response.etag,
        lastModified: response.lastModified,
        notModified: false,
        errorCode: entries.length > 0 ? null : "parser_empty",
        errorMessage: entries.length > 0 ? null : "피드 항목을 해석하지 못했습니다.",
        nextCursor: items[0]?.canonicalUrl ?? channel.cursor,
        resolvedUrl: url,
      };
    } catch (error) {
      const code = error instanceof HttpError ? error.code : "unknown_error";
      return {
        ok: false,
        status: null,
        latencyMs: Date.now() - startedAt,
        contentType: null,
        responseBytes: null,
        parserOk: false,
        items: [],
        etag: null,
        lastModified: null,
        notModified: false,
        errorCode: code,
        errorMessage: sanitizeErrorMessage(error),
        nextCursor: channel.cursor,
        resolvedUrl: url,
      };
    }
  },
};

function emptyProbe(errorCode: string, note: string): ProbeResult {
  return {
    ok: false,
    status: null,
    latencyMs: 0,
    contentType: null,
    responseBytes: null,
    parserOk: false,
    itemCount: 0,
    etag: null,
    lastModified: null,
    errorCode,
    resolvedUrl: null,
    note,
  };
}

function failedFetch(errorCode: string, message: string): FetchResult {
  return {
    ok: false,
    status: null,
    latencyMs: 0,
    contentType: null,
    responseBytes: null,
    parserOk: false,
    items: [],
    etag: null,
    lastModified: null,
    notModified: false,
    errorCode,
    errorMessage: message,
    nextCursor: null,
    resolvedUrl: null,
  };
}
