import type {
  GitHubNotificationItem,
  GitHubNotificationsSnapshot,
} from "@t3tools/contracts/githubNotifications";
import { describe, expect, it } from "vite-plus/test";

import {
  filterNotifications,
  groupByRepository,
  hasNotificationProblem,
  unreadCountLabel,
} from "./inbox.logic";

const item = (
  id: string,
  overrides: Partial<GitHubNotificationItem> = {},
): GitHubNotificationItem => ({
  id,
  repository: "acme/app",
  ownerAvatarUrl: null,
  title: `Thread ${id}`,
  type: "PullRequest",
  reason: "subscribed",
  updatedAt: "2026-11-30T10:00:00Z",
  htmlUrl: "https://github.com/acme/app",
  number: null,
  ...overrides,
});

describe("filterNotifications", () => {
  const items = [
    item("1", { type: "PullRequest", reason: "review_requested" }),
    item("2", { type: "Issue", reason: "subscribed" }),
    item("3", { type: "Release", reason: "subscribed" }),
    item("4", { type: "CheckSuite", reason: "ci_activity" }),
    item("5", { type: "WorkflowRun", reason: "ci_activity" }),
    item("6", { type: "Discussion", reason: "mention" }),
    item("7", { type: "Issue", reason: "team_mention" }),
  ];
  const ids = (filtered: ReadonlyArray<GitHubNotificationItem>) => filtered.map(({ id }) => id);

  it("filters by subject type", () => {
    expect(ids(filterNotifications(items, { type: "all", participating: false }))).toHaveLength(7);
    expect(ids(filterNotifications(items, { type: "pr", participating: false }))).toEqual(["1"]);
    expect(ids(filterNotifications(items, { type: "issue", participating: false }))).toEqual([
      "2",
      "7",
    ]);
    expect(ids(filterNotifications(items, { type: "release", participating: false }))).toEqual([
      "3",
    ]);
    expect(ids(filterNotifications(items, { type: "discussion", participating: false }))).toEqual([
      "6",
    ]);
    expect(ids(filterNotifications(items, { type: "ci", participating: false }))).toEqual([
      "4",
      "5",
    ]);
  });

  it("keeps only participating reasons when asked", () => {
    expect(ids(filterNotifications(items, { type: "all", participating: true }))).toEqual([
      "1",
      "6",
      "7",
    ]);
    expect(ids(filterNotifications(items, { type: "issue", participating: true }))).toEqual(["7"]);
  });
});

describe("groupByRepository", () => {
  it("groups in first-appearance order and keeps item order", () => {
    const groups = groupByRepository([
      item("1", { repository: "acme/b" }),
      item("2", { repository: "acme/a" }),
      item("3", { repository: "acme/b" }),
    ]);
    expect(groups.map(({ repository, items }) => [repository, items.map(({ id }) => id)])).toEqual([
      ["acme/b", ["1", "3"]],
      ["acme/a", ["2"]],
    ]);
  });
});

describe("unreadCountLabel", () => {
  it("shows nothing when empty, the count, or 50+", () => {
    expect(unreadCountLabel(null)).toBeNull();
    expect(unreadCountLabel({ items: [], hasMore: false })).toBeNull();
    expect(unreadCountLabel({ items: [item("1"), item("2")], hasMore: false })).toBe("2");
    expect(
      unreadCountLabel({
        items: Array.from({ length: 50 }, (_, index) => item(String(index))),
        hasMore: true,
      }),
    ).toBe("50+");
  });
});

describe("hasNotificationProblem", () => {
  const snapshot = (
    status: GitHubNotificationsSnapshot["status"],
  ): GitHubNotificationsSnapshot => ({
    status,
    pollIntervalSeconds: 60,
    githubPollIntervalSeconds: 60,
    fastPoll: false,
    lastPolledAt: null,
    hasMore: false,
    account: null,
    items: [],
  });
  it("flags disconnected and error only", () => {
    expect(hasNotificationProblem(snapshot("disconnected"))).toBe(true);
    expect(hasNotificationProblem(snapshot("error"))).toBe(true);
    expect(hasNotificationProblem(snapshot("rate-limited"))).toBe(false);
    expect(hasNotificationProblem(snapshot("ok"))).toBe(false);
    expect(hasNotificationProblem(null)).toBe(false);
  });
});
