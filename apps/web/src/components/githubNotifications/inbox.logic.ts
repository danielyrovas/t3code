import type {
  GitHubNotificationItem,
  GitHubNotificationsSnapshot,
} from "@t3tools/contracts/githubNotifications";
import * as Schema from "effect/Schema";

export const NotificationTypeFilter = Schema.Literals([
  "all",
  "pr",
  "issue",
  "release",
  "discussion",
  "ci",
]);
export type NotificationTypeFilter = typeof NotificationTypeFilter.Type;

export const InboxViewPrefs = Schema.Struct({
  type: NotificationTypeFilter,
  participating: Schema.Boolean,
  groupByRepository: Schema.Boolean,
});
export type InboxViewPrefs = typeof InboxViewPrefs.Type;

export const INBOX_VIEW_PREFS_KEY = "t3code:github-notifications:view";
export const DEFAULT_INBOX_VIEW_PREFS: InboxViewPrefs = {
  type: "all",
  participating: false,
  groupByRepository: true,
};

/** Reasons where the account took part, rather than only watching the repository. */
export const PARTICIPATING_REASONS: ReadonlySet<string> = new Set([
  "author",
  "mention",
  "review_requested",
  "assign",
  "comment",
  "team_mention",
  "state_change",
]);

const TYPE_FILTER_SUBJECTS: Record<Exclude<NotificationTypeFilter, "all">, ReadonlySet<string>> = {
  pr: new Set(["PullRequest"]),
  issue: new Set(["Issue"]),
  release: new Set(["Release"]),
  discussion: new Set(["Discussion"]),
  ci: new Set(["CheckSuite", "WorkflowRun"]),
};

export function matchesTypeFilter(item: GitHubNotificationItem, filter: NotificationTypeFilter) {
  return filter === "all" || TYPE_FILTER_SUBJECTS[filter].has(item.type);
}

export function filterNotifications(
  items: ReadonlyArray<GitHubNotificationItem>,
  prefs: Pick<InboxViewPrefs, "type" | "participating">,
): ReadonlyArray<GitHubNotificationItem> {
  return items.filter(
    (item) =>
      matchesTypeFilter(item, prefs.type) &&
      (!prefs.participating || PARTICIPATING_REASONS.has(item.reason)),
  );
}

export interface RepositoryGroup {
  readonly repository: string;
  readonly items: ReadonlyArray<GitHubNotificationItem>;
}

/** Groups in the order each repository first appears, so the newest thread's repository leads. */
export function groupByRepository(
  items: ReadonlyArray<GitHubNotificationItem>,
): ReadonlyArray<RepositoryGroup> {
  const groups = new Map<string, Array<GitHubNotificationItem>>();
  for (const item of items) {
    const group = groups.get(item.repository);
    if (group) group.push(item);
    else groups.set(item.repository, [item]);
  }
  return [...groups].map(([repository, grouped]) => ({ repository, items: grouped }));
}

/** The bell's count: null when empty, `50+` when GitHub has more than the first page. */
export function unreadCountLabel(
  snapshot: Pick<GitHubNotificationsSnapshot, "items" | "hasMore"> | null,
): string | null {
  if (snapshot === null) return null;
  if (snapshot.hasMore) return `${snapshot.items.length}+`;
  return snapshot.items.length === 0 ? null : String(snapshot.items.length);
}

/** The state the bell shows a muted dot for. */
export function hasNotificationProblem(snapshot: GitHubNotificationsSnapshot | null): boolean {
  return snapshot !== null && (snapshot.status === "disconnected" || snapshot.status === "error");
}
