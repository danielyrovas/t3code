import type { GitHubNotificationItem } from "@t3tools/contracts/githubNotifications";
import * as Schema from "effect/Schema";

/**
 * What the leader window already announced: the newest `updatedAt` it delivered and the threads
 * delivered at exactly that time, so a thread that changes again is announced once more.
 */
export const DeliveryWatermark = Schema.Struct({
  updatedAt: Schema.String,
  ids: Schema.Array(Schema.String),
});
export type DeliveryWatermark = typeof DeliveryWatermark.Type;

export const DELIVERY_WATERMARK_KEY = "t3code:github-notifications:delivered";
export const DESKTOP_NOTIFICATIONS_KEY = "t3code:github-notifications:desktop";
export const TRAY_KEY = "t3code:github-notifications:tray";
/** Past this many new threads at once, one summary notification stands in for them. */
export const MAX_INDIVIDUAL_NOTIFICATIONS = 3;

/**
 * The threads to announce and the watermark after announcing them. Without a watermark nothing
 * is announced: the first snapshot after enabling, or on a new device, is the backlog. A thread
 * older than the watermark that appears later (it was past the first page) is not announced.
 */
export function selectNewNotifications(
  items: ReadonlyArray<GitHubNotificationItem>,
  watermark: DeliveryWatermark | null,
): {
  readonly deliver: ReadonlyArray<GitHubNotificationItem>;
  readonly watermark: DeliveryWatermark;
} {
  const deliver =
    watermark === null
      ? []
      : items.filter(
          (item) =>
            item.updatedAt > watermark.updatedAt ||
            (item.updatedAt === watermark.updatedAt && !watermark.ids.includes(item.id)),
        );
  const seen = watermark === null ? items : deliver;
  // An empty backlog still starts the watermark, so the next thread is announced.
  if (seen.length === 0) return { deliver, watermark: watermark ?? { updatedAt: "", ids: [] } };
  const newest = seen.reduce(
    (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
    watermark?.updatedAt ?? "",
  );
  const atNewest = seen.filter((item) => item.updatedAt === newest).map((item) => item.id);
  return {
    deliver,
    watermark: {
      updatedAt: newest,
      ids:
        watermark !== null && watermark.updatedAt === newest
          ? [...new Set([...watermark.ids, ...atNewest])]
          : atNewest,
    },
  };
}
