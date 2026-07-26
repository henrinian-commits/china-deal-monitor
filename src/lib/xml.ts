/**
 * 아주 작은 RSS/Atom 파서.
 *
 * Workers 런타임에는 DOMParser 가 없다. 외부 XML 라이브러리를 끌어오는 대신
 * 피드에서 필요한 필드만 뽑는 최소 파서를 둔다. 임의의 XML 을 처리하려는 목적이 아니며,
 * 파싱에 실패하면 예외 대신 빈 배열을 돌려주고 호출 측이 parser_ok=false 로 기록한다.
 */

export interface FeedEntry {
  title: string;
  link: string;
  id: string | null;
  author: string | null;
  published: string | null;
  summary: string | null;
  content: string | null;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? safeFromCodePoint(code, match) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? safeFromCodePoint(code, match) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  if (code < 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/** CDATA 를 벗기고 엔티티를 풀고 공백을 정리한다. */
export function cleanXmlText(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeXmlEntities(withoutCdata).replace(/\s+/g, " ").trim();
}

/**
 * 태그를 제거해 본문 텍스트만 남긴다.
 *
 * RSS 는 본문 HTML 을 `&lt;p&gt;` 처럼 이스케이프해서 담는 경우가 많다.
 * 그래서 엔티티를 먼저 풀어 실제 태그를 드러낸 뒤에 태그를 제거한다.
 * (여기서 나온 문자열은 절대 HTML 로 렌더링하지 않고, Telegram 출력 시 다시 이스케이프한다)
 */
export function stripTags(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const decoded = decodeXmlEntities(withoutCdata);
  const withoutScripts = decoded.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
  const withoutTags = withoutScripts.replace(/<[^>]*>/g, " ");
  return decodeXmlEntities(withoutTags).replace(/\s+/g, " ").trim();
}

/** 네임스페이스 접두사를 무시하고 첫 번째 자식 태그의 안쪽 내용을 뽑는다. */
function firstTagContent(block: string, tagName: string): string | null {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tagName}(\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tagName}>`, "i");
  const match = re.exec(block);
  if (match) return match[2] ?? null;

  // <link href="..."/> 처럼 self-closing 인 경우
  const selfClosing = new RegExp(`<(?:[\\w.-]+:)?${tagName}(\\s[^>]*)?/>`, "i");
  return selfClosing.test(block) ? "" : null;
}

function attributeValue(block: string, tagName: string, attribute: string): string | null {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tagName}\\s[^>]*${attribute}\\s*=\\s*["']([^"']*)["']`, "i");
  const match = re.exec(block);
  return match?.[1] ?? null;
}

function splitBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tagName}>`, "gi");
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

/**
 * RSS 2.0 의 <item> 과 Atom 의 <entry> 를 모두 처리한다.
 * 제목과 링크가 모두 없는 항목은 버린다.
 */
export function parseFeed(xml: string): FeedEntry[] {
  const blocks = [...splitBlocks(xml, "item"), ...splitBlocks(xml, "entry")];
  const entries: FeedEntry[] = [];

  for (const block of blocks) {
    const title = cleanXmlText(firstTagContent(block, "title") ?? "");

    // RSS 는 <link>텍스트</link>, Atom 은 <link href="..."/>
    const linkText = cleanXmlText(firstTagContent(block, "link") ?? "");
    const linkHref = attributeValue(block, "link", "href");
    const link = linkText || cleanXmlText(linkHref ?? "");

    if (!title && !link) continue;

    const rawId = firstTagContent(block, "guid") ?? firstTagContent(block, "id");
    const published =
      firstTagContent(block, "published") ??
      firstTagContent(block, "pubDate") ??
      firstTagContent(block, "updated") ??
      firstTagContent(block, "date");

    const authorBlock = firstTagContent(block, "author");
    const author = authorBlock ? cleanXmlText(firstTagContent(authorBlock, "name") ?? authorBlock) : null;

    const summaryRaw = firstTagContent(block, "summary") ?? firstTagContent(block, "description");
    const contentRaw = firstTagContent(block, "content") ?? firstTagContent(block, "encoded");

    entries.push({
      title,
      link,
      id: rawId ? cleanXmlText(rawId) || null : null,
      author: author || null,
      published: published ? cleanXmlText(published) || null : null,
      summary: summaryRaw ? stripTags(summaryRaw) || null : null,
      content: contentRaw ? stripTags(contentRaw) || null : null,
    });
  }

  return entries;
}

/** 피드의 날짜 문자열을 ISO 로 바꾼다. 실패하면 null (추측하지 않는다). */
export function parseFeedDate(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
}
