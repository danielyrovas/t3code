import type {
  GitHubNotificationItem,
  GitHubNotificationSubject,
} from "@t3tools/contracts/githubNotifications";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Why a notification request failed: `unauthorized` covers a refused or missing credential,
 * `rate-limited` a quota or secondary limit with the time it lifts when the host sent one.
 */
export class SourceControlNotificationsError extends Schema.TaggedError<SourceControlNotificationsError>()(
  "SourceControlNotificationsError",
  {
    reason: Schema.Literals(["unauthorized", "rate-limited", "failed"]),
    detail: Schema.String,
    retryAt: Schema.optionalKey(Schema.Finite),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface SourceControlNotificationsPage {
  /** The host answered 304 to `ifModifiedSince`: nothing changed, and `items` is empty. */
  readonly notModified: boolean;
  readonly items: ReadonlyArray<GitHubNotificationItem>;
  /** The host has more unread threads than this page holds. */
  readonly hasMore: boolean;
  /** Send back as `ifModifiedSince` on the next list. */
  readonly lastModified: string | null;
  /** The poll interval the host asked for, in seconds. */
  readonly pollIntervalSeconds: number | null;
}

/** A pull request or issue a notification is about. */
export interface SourceControlNotificationSubjectRef {
  /** `owner/name`. */
  readonly repository: string;
  readonly number: number;
}

/** The signed-in account's notification inbox on a host. */
export interface SourceControlNotificationsApi {
  /** The first page of unread threads. */
  readonly list: (input: {
    readonly host: string;
    readonly ifModifiedSince?: string | undefined;
  }) => Effect.Effect<SourceControlNotificationsPage, SourceControlNotificationsError>;
  readonly markRead: (
    host: string,
    threadId: string,
  ) => Effect.Effect<void, SourceControlNotificationsError>;
  /** Removes the thread from the inbox. */
  readonly markDone: (
    host: string,
    threadId: string,
  ) => Effect.Effect<void, SourceControlNotificationsError>;
  /** Unsubscribes from the thread, then marks it read. */
  readonly mute: (
    host: string,
    threadId: string,
  ) => Effect.Effect<void, SourceControlNotificationsError>;
  /** Marks every thread, or one repository's (`owner/name`), read up to `lastReadAt`. */
  readonly markAllRead: (input: {
    readonly host: string;
    readonly repository?: string | undefined;
    readonly lastReadAt: string;
  }) => Effect.Effect<void, SourceControlNotificationsError>;
  /**
   * The current state of each subject, in `refs` order; null where the host has none, or it is
   * neither a pull request nor an issue.
   */
  readonly subjects: (
    host: string,
    refs: ReadonlyArray<SourceControlNotificationSubjectRef>,
  ) => Effect.Effect<
    ReadonlyArray<GitHubNotificationSubject | null>,
    SourceControlNotificationsError
  >;
  /** The account the notifications belong to, and where its credential comes from. */
  readonly viewer: (
    host: string,
  ) => Effect.Effect<
    { readonly login: string | null; readonly source: string | null },
    SourceControlNotificationsError
  >;
}
