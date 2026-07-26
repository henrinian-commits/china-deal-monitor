/**
 * Outbox 전송기.
 *
 * DB 에 넣는 것과 실제로 보내는 것을 분리한다:
 *   - enqueue 는 dedupe_key UNIQUE 로 "한 번만 만들어진다"를 보장한다.
 *   - deliver 는 claim(=상태 잠금) 에 성공한 경우에만 보내므로 "한 번만 보낸다"를 보장한다.
 * 이미 sent 인 행은 claim 이 실패하므로 재전송되지 않는다.
 */

import type { AppConfig } from "../env";
import type { Repo } from "../db/repo";
import type { TelegramTransport } from "./telegram";
import { backoffMinutes } from "../lib/time";

const MAX_ATTEMPTS = 6;

export interface DeliverResult {
  outboxId: number;
  delivered: boolean;
  skipped: boolean;
  reason: string;
}

export async function deliverOutboxEntry(
  repo: Repo,
  transport: TelegramTransport,
  config: AppConfig,
  outboxId: number,
  now: Date,
): Promise<DeliverResult> {
  // 원자적으로 잠근다. 실패하면 이미 다른 실행이 처리했거나 이미 보낸 것이다.
  const claimed = await repo.claimOutbox(outboxId, now);
  if (!claimed) {
    return { outboxId, delivered: false, skipped: true, reason: "이미 처리되었거나 아직 시도할 시각이 아님" };
  }

  const row = await repo.getOutbox(outboxId);
  if (!row) {
    return { outboxId, delivered: false, skipped: true, reason: "행을 찾을 수 없음" };
  }

  // 일일 전송 한도
  const usage = await repo.getUsage(now);
  if (usage.telegram_sends >= config.maxTelegramSendsPerDay) {
    await repo.markOutboxFailed(outboxId, now, "일일 Telegram 전송 한도 초과", 60, false);
    return { outboxId, delivered: false, skipped: true, reason: "일일 전송 한도 초과" };
  }

  const attempts = Number(row.attempts ?? 1);
  const payload = parsePayload(String(row.payload ?? ""));
  if (!payload) {
    await repo.markOutboxFailed(outboxId, now, "payload 를 해석할 수 없음", 0, true);
    return { outboxId, delivered: false, skipped: false, reason: "payload 손상" };
  }

  const outcome = await transport.send({ text: payload.text, disableWebPagePreview: false });

  if (outcome.ok) {
    await repo.markOutboxSent(outboxId, now, outcome.dryRun);
    if (!outcome.dryRun) await repo.bumpUsage(now, { telegramSends: 1 });
    return {
      outboxId,
      delivered: !outcome.dryRun,
      skipped: false,
      reason: outcome.dryRun ? "dry-run 이라 실제 전송하지 않음" : "전송 완료",
    };
  }

  const abandon = outcome.permanent || attempts >= MAX_ATTEMPTS;
  const delay = backoffMinutes(attempts, config.backoffBaseMinutes, config.backoffMaxMinutes);
  await repo.markOutboxFailed(
    outboxId,
    now,
    `${outcome.errorCode ?? "unknown"}: ${outcome.errorMessage ?? ""}`,
    delay,
    abandon,
  );

  return {
    outboxId,
    delivered: false,
    skipped: false,
    reason: abandon ? `전송 포기 (${outcome.errorCode})` : `전송 실패, ${delay}분 후 재시도`,
  };
}

/** cron 에서 밀린 알림을 정리한다. 큐가 유실돼도 여기서 복구된다. */
export async function drainOutbox(
  repo: Repo,
  transport: TelegramTransport,
  config: AppConfig,
  now: Date,
  limit = 10,
): Promise<DeliverResult[]> {
  const due = await repo.findDueOutbox(now, limit);
  const results: DeliverResult[] = [];

  for (const row of due) {
    const id = Number(row.id);
    try {
      results.push(await deliverOutboxEntry(repo, transport, config, id, now));
    } catch (error) {
      // 한 건의 실패가 나머지를 막지 않게 한다.
      results.push({
        outboxId: id,
        delivered: false,
        skipped: false,
        reason: `예외 발생: ${error instanceof Error ? error.message : "unknown"}`,
      });
    }
  }

  return results;
}

interface OutboxPayload {
  text: string;
}

function parsePayload(raw: string): OutboxPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<OutboxPayload>;
    if (typeof parsed.text === "string" && parsed.text.length > 0) return { text: parsed.text };
    return null;
  } catch {
    return null;
  }
}

/**
 * 알림 중복 방지 키.
 * 같은 글의 같은 버전은 채널당 한 번만 알린다.
 * 내용이 실제로 바뀌어 새 버전이 생기면 다시 알릴 수 있다.
 */
export function buildDedupeKey(params: {
  itemId: number;
  itemVersionId: number;
  destination: string;
  kind: string;
}): string {
  return `${params.destination}:${params.kind}:item${params.itemId}:v${params.itemVersionId}`;
}
