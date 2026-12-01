import { Effect, Schema } from "effect";

import { PullRequestCheck } from "./pullRequest.ts";

/** GitHub asks clients to poll `/notifications` no faster than this; T3 never goes below it. */
export const GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS = 20;
/** `/notifications` returns at most this many threads per page; only the first page is read. */
export const GITHUB_NOTIFICATIONS_PAGE_SIZE = 50;

/** Server settings for the GitHub notification poller. */
export const GitHubNotificationSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  intervalSeconds: Schema.Int.check(
    Schema.isBetween({ minimum: GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS, maximum: 3_600 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS))),
  /** Poll at `intervalSeconds` even when GitHub's `X-Poll-Interval` asks for longer. */
  ignorePollInterval: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type GitHubNotificationSettings = typeof GitHubNotificationSettings.Type;

export const GitHubNotificationSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  intervalSeconds: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS, maximum: 3_600 }),
    ),
  ),
  ignorePollInterval: Schema.optionalKey(Schema.Boolean),
});
export type GitHubNotificationSettingsPatch = typeof GitHubNotificationSettingsPatch.Type;

export const GitHubNotificationActor = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String),
});
export type GitHubNotificationActor = typeof GitHubNotificationActor.Type;

/** A pull request's or issue's state: pull requests add draft and merged, issues not-planned. */
export const GitHubNotificationSubjectState = Schema.Literals([
  "open",
  "draft",
  "merged",
  "closed",
  "not-planned",
]);
export type GitHubNotificationSubjectState = typeof GitHubNotificationSubjectState.Type;

/** What the pull request or issue a notification is about looks like now. */
export const GitHubNotificationSubject = Schema.Struct({
  state: GitHubNotificationSubjectState,
  /** Who acted last: the latest comment's or review's author, else the subject's author. */
  actor: Schema.NullOr(GitHubNotificationActor),
  /** The start of that comment's or review's text, up to 200 characters; null when it has none. */
  excerpt: Schema.NullOr(Schema.String),
  /** That comment's or review's page, anchored to it; null when there is neither. */
  url: Schema.NullOr(Schema.String),
  comments: Schema.Int,
  /** The head commit's checks; pull requests only, null when it has none. */
  checks: Schema.NullOr(
    Schema.Struct({
      state: Schema.Literals(["success", "failure", "pending"]),
      passed: Schema.Int,
      failed: Schema.Int,
      total: Schema.Int,
      /** Each check, up to the first 50, with its link (a CI run such as Buildkite's). */
      items: Schema.Array(PullRequestCheck),
    }),
  ),
  /** Pull requests only; null when the repository asks for no review. */
  review: Schema.NullOr(Schema.Literals(["approved", "changes-requested", "review-required"])),
});
export type GitHubNotificationSubject = typeof GitHubNotificationSubject.Type;

/** One unread notification thread, as the inbox shows it. */
export const GitHubNotificationItem = Schema.Struct({
  id: Schema.String,
  /** `owner/name`. */
  repository: Schema.String,
  ownerAvatarUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** GitHub's `subject.type`, such as `PullRequest`, `Issue`, `Release` or `CheckSuite`. */
  type: Schema.String,
  /** GitHub's `reason`, such as `review_requested` or `mention`. */
  reason: Schema.String,
  updatedAt: Schema.String,
  /** The page on github.com to open; falls back to the repository when the subject has none. */
  htmlUrl: Schema.String,
  /** The issue or pull request number, parsed from `subject.url`. */
  number: Schema.NullOr(Schema.Int),
  /** Pull requests and issues, once the server has looked them up. */
  subject: Schema.optionalKey(GitHubNotificationSubject),
});
export type GitHubNotificationItem = typeof GitHubNotificationItem.Type;

export const GitHubNotificationsStatus = Schema.Literals([
  "off",
  "loading",
  "ok",
  "disconnected",
  "error",
  "rate-limited",
]);
export type GitHubNotificationsStatus = typeof GitHubNotificationsStatus.Type;

export const GitHubNotificationsSnapshot = Schema.Struct({
  status: GitHubNotificationsStatus,
  error: Schema.optionalKey(Schema.String),
  /** Epoch millis of the next attempt after a rate limit or failure. */
  retryAt: Schema.optionalKey(Schema.Finite),
  /** The interval the poller is using now. */
  pollIntervalSeconds: Schema.Int,
  /** The latest `X-Poll-Interval` GitHub sent, when it sent one. */
  githubPollIntervalSeconds: Schema.NullOr(Schema.Int),
  /** Fast poll is on: the poller ignores `X-Poll-Interval`. */
  fastPoll: Schema.Boolean,
  lastPolledAt: Schema.NullOr(Schema.Finite),
  /** GitHub has more unread threads than the first page shows. */
  hasMore: Schema.Boolean,
  /** The account the server reads notifications as. */
  account: Schema.NullOr(
    Schema.Struct({ login: Schema.NullOr(Schema.String), source: Schema.NullOr(Schema.String) }),
  ),
  items: Schema.Array(GitHubNotificationItem),
});
export type GitHubNotificationsSnapshot = typeof GitHubNotificationsSnapshot.Type;

export const GitHubNotificationAction = Schema.Literals(["read", "done", "mute"]);
export type GitHubNotificationAction = typeof GitHubNotificationAction.Type;

export const GitHubNotificationsActionInput = Schema.Struct({
  threadId: Schema.String.check(Schema.isPattern(/^\d+$/)),
  action: GitHubNotificationAction,
});
export type GitHubNotificationsActionInput = typeof GitHubNotificationsActionInput.Type;

export const GitHubNotificationsMarkAllReadInput = Schema.Struct({
  /** `owner/name`; marks only that repository's threads as read. */
  repository: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^/\s]+\/[^/\s]+$/))),
});
export type GitHubNotificationsMarkAllReadInput = typeof GitHubNotificationsMarkAllReadInput.Type;

export const GitHubNotificationsRefreshInput = Schema.Struct({});

/** What the desktop tray inbox shows: the delivering window's snapshot and whether it may act. */
export const GitHubNotificationTrayInbox = Schema.Struct({
  snapshot: GitHubNotificationsSnapshot,
  canWrite: Schema.Boolean,
});
export type GitHubNotificationTrayInbox = typeof GitHubNotificationTrayInbox.Type;

/**
 * Requests from the desktop tray (its menu or its inbox popup) that the delivering window carries
 * out, since only that window holds the server connection.
 */
export const GitHubNotificationTrayAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mark-all-read"),
    repository: GitHubNotificationsMarkAllReadInput.fields.repository,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: GitHubNotificationsActionInput.fields.threadId,
    action: GitHubNotificationAction,
  }),
  Schema.Struct({
    kind: Schema.Literal("open"),
    item: GitHubNotificationItem,
    metaKey: Schema.Boolean,
    ctrlKey: Schema.Boolean,
    button: Schema.Int,
  }),
  Schema.Struct({ kind: Schema.Literal("refresh") }),
]);
export type GitHubNotificationTrayAction = typeof GitHubNotificationTrayAction.Type;

/** Requests from the tray inbox popup: a tray action, or one the desktop host handles itself. */
export const GitHubNotificationTrayPopupRequest = Schema.Union([
  GitHubNotificationTrayAction,
  Schema.Struct({ kind: Schema.Literal("open-external"), url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("copy"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("close") }),
  Schema.Struct({ kind: Schema.Literal("resize"), height: Schema.Number }),
]);
export type GitHubNotificationTrayPopupRequest = typeof GitHubNotificationTrayPopupRequest.Type;

export class GitHubNotificationsError extends Schema.TaggedError<GitHubNotificationsError>()(
  "GitHubNotificationsError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
