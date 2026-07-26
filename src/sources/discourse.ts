/**
 * Discourse 계열 어댑터 (LINUX DO 등).
 *
 * Discourse 는 로그인 없이 읽을 수 있는 표준 JSON 엔드포인트를 제공한다:
 *   - /latest.json
 *   - /categories.json          (카테고리 slug/id 를 확인하는 용도)
 *   - /c/{slug}/{id}.json
 *
 * 카테고리 id 를 추측하지 않는다. probe 단계에서 /categories.json 을 읽어
 * external_key 와 이름이 일치하는 카테고리를 찾은 뒤에야 실제 URL 이 확정된다.
 */

import type { FetchResult, NormalizedItem, ProbeResult, SourceAdapter, SourceChannel } from "../types";
import { HttpError, classifyStatus, safeFetch, sanitizeErrorMessage } from "../lib/http";
import { stripTags } from "../lib/xml";

interface DiscourseCategory {
  id: number;
  name: string;
  slug: string;
}

interface DiscourseTopic {
  id: number;
  title: string;
  slug: string;
  created_at?: string;
  excerpt?: string;
  pinned?: boolean;
  visible?: boolean;
}

function siteHost(channel: SourceChannel): string {
  try {
    return new URL(channel.site.base_url).hostname;
  } catch {
    return "";
  }
}

function allowedHosts(channel: SourceChannel): string[] {
  const host = siteHost(channel);
  return host ? [host.replace(/^www\./, "")] : [];
}

function baseUrl(channel: SourceChannel): string {
  return channel.site.base_url.replace(/\/+$/, "");
}

/** 이미 검증된 feed_url 이 있으면 그것을, 없으면 전체 최신 후보를 돌려준다. */
export function discourseCandidateUrl(channel: SourceChannel): string | null {
  if (channel.feed_url) return channel.feed_url;
  if (channel.channel_type === "latest") return `${baseUrl(channel)}/latest.json`;
  return null; // 카테고리 채널은 probe 로 id 를 찾아야 한다
}

/** /categories.json 응답에서 이름 또는 slug 가 일치하는 카테고리를 찾는다. */
export function findCategory(payload: unknown, externalKey: string): DiscourseCategory | null {
  const list = (payload as { category_list?: { categories?: unknown[] } })?.category_list?.categories;
  if (!Array.isArray(list)) return null;

  const needle = externalKey.trim().toLowerCase();
  for (const raw of list) {
    const category = raw as Partial<DiscourseCategory>;
    if (typeof category.id !== "number" || typeof category.slug !== "string") continue;
    const name = (category.name ?? "").trim().toLowerCase();
    if (name === needle || category.slug.toLowerCase() === needle) {
      return { id: category.id, name: category.name ?? category.slug, slug: category.slug };
    }
  }
  return null;
}

/** topic_list 에서 게시글을 정규화한다. */
export function parseDiscourseTopics(payload: unknown, base: string, titleOnly: boolean): NormalizedItem[] {
  const topics = (payload as { topic_list?: { topics?: unknown[] } })?.topic_list?.topics;
  if (!Array.isArray(topics)) return [];

  const items: NormalizedItem[] = [];
  for (const raw of topics) {
    const topic = raw as Partial<DiscourseTopic>;
    if (typeof topic.id !== "number" || typeof topic.title !== "string") continue;
    // 고정 공지는 매번 올라오므로 건너뛴다.
    if (topic.pinned === true) continue;
    if (topic.visible === false) continue;

    const slug = typeof topic.slug === "string" && topic.slug ? topic.slug : "topic";
    const excerpt = typeof topic.excerpt === "string" ? stripTags(topic.excerpt) : null;

    items.push({
      externalId: String(topic.id),
      canonicalUrl: `${base}/t/${slug}/${topic.id}`,
      title: topic.title,
      author: null, // Discourse latest.json 은 작성자를 users 배열로 분리한다. MVP 에서는 생략.
      postedAt: normalizeDate(topic.created_at),
      excerpt,
      body: titleOnly ? null : excerpt,
    });
  }
  return items;
}

function normalizeDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseJsonSafely(text: string): unknown | null {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export const discourseAdapter: SourceAdapter = {
  name: "discourse",

  async probe(channel, ctx): Promise<ProbeResult> {
    const hosts = allowedHosts(channel);
    const startedAt = Date.now();

    try {
      // 1) 카테고리 채널이고 아직 feed_url 이 없다면 먼저 카테고리 목록에서 id 를 찾는다.
      let targetUrl = discourseCandidateUrl(channel);

      if (!targetUrl && channel.external_key) {
        const categoriesUrl = `${baseUrl(channel)}/categories.json`;
        const catResponse = await safeFetch(categoriesUrl, {
          timeoutMs: ctx.timeoutMs,
          maxResponseBytes: ctx.maxResponseBytes,
          userAgent: ctx.userAgent,
          fetchImpl: ctx.fetchImpl,
          allowedHosts: hosts,
          accept: "application/json",
        });

        if (!catResponse.ok) {
          return {
            ok: false,
            status: catResponse.status,
            latencyMs: catResponse.latencyMs,
            contentType: catResponse.contentType,
            responseBytes: catResponse.bytes,
            parserOk: false,
            itemCount: 0,
            etag: null,
            lastModified: null,
            errorCode: classifyStatus(catResponse.status),
            resolvedUrl: categoriesUrl,
            note: "카테고리 목록을 읽지 못했습니다.",
          };
        }

        const category = findCategory(parseJsonSafely(catResponse.body), channel.external_key);
        if (!category) {
          return {
            ok: false,
            status: catResponse.status,
            latencyMs: catResponse.latencyMs,
            contentType: catResponse.contentType,
            responseBytes: catResponse.bytes,
            parserOk: false,
            itemCount: 0,
            etag: null,
            lastModified: null,
            errorCode: "category_not_found",
            resolvedUrl: categoriesUrl,
            note: `'${channel.external_key}' 와 일치하는 카테고리를 찾지 못했습니다. external_key 를 실제 이름/slug 로 고쳐야 합니다.`,
          };
        }

        targetUrl = `${baseUrl(channel)}/c/${category.slug}/${category.id}.json`;
      }

      if (!targetUrl) {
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
          errorCode: "no_candidate_url",
          resolvedUrl: null,
          note: "external_key 가 없어 카테고리를 특정할 수 없습니다.",
        };
      }

      // 2) 확정된 URL 로 실제 목록을 읽어본다.
      const response = await safeFetch(targetUrl, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: hosts,
        accept: "application/json",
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
          resolvedUrl: targetUrl,
        };
      }

      const items = parseDiscourseTopics(parseJsonSafely(response.body), baseUrl(channel), false);
      const parserOk = items.length > 0;

      return {
        ok: parserOk,
        status: response.status,
        latencyMs: response.latencyMs,
        contentType: response.contentType,
        responseBytes: response.bytes,
        parserOk,
        itemCount: items.length,
        etag: response.etag,
        lastModified: response.lastModified,
        errorCode: parserOk ? null : "parser_empty",
        resolvedUrl: targetUrl,
        note: parserOk ? undefined : "응답은 받았지만 topic_list 를 해석하지 못했습니다.",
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
        resolvedUrl: null,
        note: sanitizeErrorMessage(error),
      };
    }
  },

  async fetch(channel, ctx): Promise<FetchResult> {
    // 수집 단계에서는 probe 로 확정된 feed_url 만 사용한다. 추측하지 않는다.
    const targetUrl = channel.feed_url ?? discourseCandidateUrl(channel);
    const startedAt = Date.now();

    if (!targetUrl) {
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
        errorCode: "unresolved_feed_url",
        errorMessage: "probe 로 feed_url 이 확정되지 않은 채널입니다.",
        nextCursor: channel.cursor,
        resolvedUrl: null,
      };
    }

    try {
      const response = await safeFetch(targetUrl, {
        timeoutMs: ctx.timeoutMs,
        maxResponseBytes: ctx.maxResponseBytes,
        userAgent: ctx.userAgent,
        fetchImpl: ctx.fetchImpl,
        allowedHosts: allowedHosts(channel),
        accept: "application/json",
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
          resolvedUrl: targetUrl,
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
          resolvedUrl: targetUrl,
        };
      }

      const payload = parseJsonSafely(response.body);
      if (payload === null) {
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
          errorCode: "invalid_json",
          errorMessage: "JSON 으로 해석할 수 없는 응답입니다.",
          nextCursor: channel.cursor,
          resolvedUrl: targetUrl,
        };
      }

      const items = parseDiscourseTopics(payload, baseUrl(channel), channel.title_only === 1);

      return {
        ok: true,
        status: response.status,
        latencyMs: response.latencyMs,
        contentType: response.contentType,
        responseBytes: response.bytes,
        parserOk: items.length > 0,
        items,
        etag: response.etag,
        lastModified: response.lastModified,
        notModified: false,
        errorCode: items.length > 0 ? null : "parser_empty",
        errorMessage: items.length > 0 ? null : "topic_list 가 비어 있습니다.",
        nextCursor: items[0]?.externalId ?? channel.cursor,
        resolvedUrl: targetUrl,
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
        resolvedUrl: targetUrl,
      };
    }
  },
};
