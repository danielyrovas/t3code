import type { GitHubNotificationItem } from "@t3tools/contracts/githubNotifications";
import { describe, expect, it } from "vite-plus/test";

import { type DeliveryWatermark, selectNewNotifications } from "./desktopDelivery.logic";

const item = (id: string, updatedAt: string): GitHubNotificationItem => ({
  id,
  repository: "acme/app",
  ownerAvatarUrl: null,
  title: `Thread ${id}`,
  type: "Issue",
  reason: "mention",
  updatedAt,
  htmlUrl: "https://github.com/acme/app",
  number: null,
});

const T1 = "2026-11-30T10:00:00Z";
const T2 = "2026-11-30T11:00:00Z";
const T3 = "2026-11-30T12:00:00Z";

/** Feeds snapshots through the selector the way the leader window does, collecting deliveries. */
function deliverAll(
  snapshots: ReadonlyArray<ReadonlyArray<GitHubNotificationItem>>,
  start: DeliveryWatermark | null = null,
) {
  let watermark = start;
  const delivered: Array<string> = [];
  for (const items of snapshots) {
    const result = selectNewNotifications(items, watermark);
    delivered.push(...result.deliver.map(({ id, updatedAt }) => `${id}@${updatedAt}`));
    watermark = result.watermark;
  }
  return { delivered, watermark };
}

describe("selectNewNotifications", () => {
  it("announces nothing for the first snapshot, only what arrives after", () => {
    const { delivered, watermark } = deliverAll([
      [item("1", T1), item("2", T1)],
      [item("3", T2), item("1", T1), item("2", T1)],
    ]);
    expect(delivered).toEqual(["3@" + T2]);
    expect(watermark).toEqual({ updatedAt: T2, ids: ["3"] });
  });

  it("announces each thread once across repeated snapshots", () => {
    const { delivered } = deliverAll([
      [],
      [item("1", T1)],
      [item("1", T1)],
      [item("2", T1), item("1", T1)],
      [item("2", T1), item("1", T1)],
    ]);
    expect(delivered).toEqual(["1@" + T1, "2@" + T1]);
  });

  it("does not repeat after a restart that kept the watermark", () => {
    const first = deliverAll([[], [item("1", T1), item("2", T2)]]);
    expect(first.delivered).toEqual(["1@" + T1, "2@" + T2]);
    const restarted = deliverAll([[item("1", T1), item("2", T2)]], first.watermark);
    expect(restarted.delivered).toEqual([]);
  });

  it("announces a known thread again when it updates", () => {
    const { delivered } = deliverAll([[item("1", T1)], [item("1", T3)], [item("1", T3)]]);
    expect(delivered).toEqual(["1@" + T3]);
  });

  it("ignores threads older than the watermark that show up late", () => {
    const { delivered } = deliverAll([[item("1", T2)], [item("1", T2), item("0", T1)]]);
    expect(delivered).toEqual([]);
  });

  it("keeps the watermark when a snapshot empties", () => {
    const { watermark, delivered } = deliverAll([[item("1", T1)], [], [item("1", T1)]]);
    expect(delivered).toEqual([]);
    expect(watermark).toEqual({ updatedAt: T1, ids: ["1"] });
  });
});
