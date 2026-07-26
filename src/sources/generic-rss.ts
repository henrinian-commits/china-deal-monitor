/**
 * 일반 RSS/Atom 어댑터 (NodeSeek, HostLoc 등 아직 검증되지 않은 사이트용).
 *
 * 의도적으로 URL 을 추측하지 않는다. `source_channels.feed_url` 에 사람이 직접
 * 확인한 공개 피드 주소를 넣기 전에는 probe 도 fetch 도 동작하지 않는다.
 * 이렇게 해서 검증 없이 활성화되는 일을 구조적으로 막는다.
 */

import type { FetchResult, NormalizedItem, ProbeResult, SourceAdapter, SourceChannel } from "../types";
import { HttpError, classifyStatus, safeFetch, sanitizeErrorMessage } from "../lib/http";
import { parseFeed, parseFeedDate } from "../lib/xml";

const MISSING_URL_NOTE =
  "이 채널은 feed_url 이 비어 있습니다. 공개 피드 주소를 직접 확인해 설정에 넣기 전에는 수집하지 않습니다.";

function allowedHosts(channel: SourceChannel): string[] {
  try {
    return [new URL(channel.site.base_url).hostname.replace(/^www\./, "")];
  } catch {
    return [];
  }
}

export const genericRssAdapter: SourceAdapter = {
  name: "generic_rss",

  async probe(channel, ctx): Promise<ProbeResult> {
    if (!channel.feed_url) {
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
        errorCode: "feed_url_required",
        resolvedUrl: null,
        note: MISSING_URL_NOTE,
      };
    }

    const startedAt = Date.now();
    try {
      const response = await safeFetch(channel.feed_url, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: allowedHosts(channel),
      });

      const entries = response.ok ? parseFeed(response.body) : [];
      const parserOk = entries.length > 0;

      return {
        ok: response.ok && parserOk,
        status: response.status,
        latencyMs: response.latencyMs,
        contentType: response.contentType,
        responseBytes: response.bytes,
        parserOk,
        itemCount: entries.length,
        etag: response.etag,
        lastModified: response.lastModified,
        errorCode: response.ok ? (parserOk ? null : "parser_empty") : classifyStatus(response.status),
        resolvedUrl: channel.feed_url,
      };
    } catch (error) {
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
        errorCode: error instanceof HttpError ? error.code : "unknown_error",
        resolvedUrl: channel.feed_url,
        note: sanitizeErrorMessage(error),
      };
    }
  },

  async fetch(channel, ctx): Promise<FetchResult> {
    if (!channel.feed_url) {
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
        errorCode: "feed_url_required",
        errorMessage: MISSING_URL_NOTE,
        nextCursor: channel.cursor,
        resolvedUrl: null,
      };
    }

    const startedAt = Date.now();
    try {
      const response = await safeFetch(channel.feed_url, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: allowedHosts(channel),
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
          resolvedUrl: channel.feed_url,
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
          resolvedUrl: channel.feed_url,
        };
      }

      const entries = parseFeed(response.body);
      const items: NormalizedItem[] = entries
        .filter((entry) => entry.link)
        .map<NormalizedItem>((entry) => ({
          externalId: entry.id,
          canonicalUrl: entry.link,
          title: entry.title,
          author: entry.author,
          postedAt: parseFeedDate(entry.published),
          excerpt: entry.summary,
          body: channel.title_only ? null : (entry.content ?? entry.summary),
        }));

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
        resolvedUrl: channel.feed_url,
      };
    } catch (error) {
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
        errorCode: error instanceof HttpError ? error.code : "unknown_error",
        errorMessage: sanitizeErrorMessage(error),
        nextCursor: channel.cursor,
        resolvedUrl: channel.feed_url,
      };
    }
  },
};
