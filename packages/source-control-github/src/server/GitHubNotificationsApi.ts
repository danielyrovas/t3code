import type {
  GitHubNotificationActor,
  GitHubNotificationItem,
  GitHubNotificationSubject,
} from "@t3tools/contracts/githubNotifications";
import {
  SourceControlNotificationsError,
  type SourceControlNotificationsApi,
} from "@t3tools/source-control-core/server/notifications";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RequestResolver from "effect/RequestResolver";
import * as Schema from "effect/Schema";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as GraphQLResolver from "effect/graphql/GraphQLResolver";

import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import { type GitHubCheckContext, pullRequestChecksFromContexts } from "./gitHubPullRequestJson.ts";
import * as GitHubRest from "./GitHubRest.ts";
import type * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import {
  NotificationsGraphQLGroup,
  type NotificationSubject,
  type PullRequestCommit,
} from "./notifications.graphql.ts";

const PAGE_SIZE = 50;

const NotificationJson = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  updated_at: Schema.String,
  subject: Schema.Struct({
    title: Schema.String,
    type: Schema.String,
    url: Schema.optional(Schema.NullOr(Schema.String)),
    latest_comment_url: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  repository: Schema.Struct({
    full_name: Schema.String,
    html_url: Schema.String,
    owner: Schema.optional(
      Schema.NullOr(Schema.Struct({ avatar_url: Schema.optional(Schema.NullOr(Schema.String)) })),
    ),
  }),
});
type NotificationJson = typeof NotificationJson.Type;

const decodeNotifications = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(NotificationJson)),
);
const decodeViewer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ login: Schema.String })),
);

/** The issue or pull request number at the end of a subject's API URL. */
export function subjectNumber(subjectUrl: string | null | undefined): number | null {
  const match = /\/(?:issues|pulls)\/(\d+)$/.exec(subjectUrl ?? "");
  return match === null ? null : Number(match[1]);
}

/**
 * The github.com page for a notification. The API names the subject by its REST URL; issues,
 * pull requests and commits map to their pages, a comment to its anchor, and anything else to
 * the repository's section for that kind of subject.
 */
export function notificationHtmlUrl(notification: NotificationJson): string {
  const repo = notification.repository.html_url.replace(/\/+$/, "");
  const { subject } = notification;
  const path = /\/repos\/[^/]+\/[^/]+\/(.+)$/.exec(subject.url ?? "")?.[1];
  const comment = subject.latest_comment_url ?? "";
  const issueComment = /\/issues\/comments\/(\d+)$/.exec(comment)?.[1];
  const reviewComment = /\/pulls\/comments\/(\d+)$/.exec(comment)?.[1];
  const review = /\/pulls\/\d+\/reviews\/(\d+)$/.exec(comment)?.[1];
  const anchor =
    issueComment !== undefined
      ? `#issuecomment-${issueComment}`
      : reviewComment !== undefined
        ? `#discussion_r${reviewComment}`
        : review !== undefined
          ? `#pullrequestreview-${review}`
          : "";
  if (path !== undefined) {
    const pull = /^pulls\/(\d+)$/.exec(path);
    if (pull) return `${repo}/pull/${pull[1]}${anchor}`;
    const issue = /^issues\/(\d+)$/.exec(path);
    if (issue) return `${repo}/issues/${issue[1]}${anchor}`;
    const commit = /^commits\/([0-9a-f]+)$/i.exec(path);
    if (commit) return `${repo}/commit/${commit[1]}`;
  }
  switch (subject.type) {
    case "Release":
      return `${repo}/releases`;
    case "Discussion":
      return `${repo}/discussions`;
    case "CheckSuite":
    case "WorkflowRun":
      return `${repo}/actions`;
    case "RepositoryVulnerabilityAlert":
    case "RepositoryDependabotAlertsThread":
      return `${repo}/security/dependabot`;
    default:
      return repo;
  }
}

export function toNotificationItem(notification: NotificationJson): GitHubNotificationItem {
  return {
    id: notification.id,
    repository: notification.repository.full_name,
    ownerAvatarUrl: notification.repository.owner?.avatar_url ?? null,
    title: notification.subject.title,
    type: notification.subject.type,
    reason: notification.reason,
    updatedAt: notification.updated_at,
    htmlUrl: notificationHtmlUrl(notification),
    number: subjectNumber(notification.subject.url),
  };
}

type SubjectNode = NonNullable<
  NonNullable<NotificationSubject.Result["repository"]>["issueOrPullRequest"]
>;
type ActorNode = { readonly login: string; readonly avatarUrl: string } | null;

const SUBJECT_ALIASES_PER_REQUEST = 25;

const toActor = (actor: ActorNode): GitHubNotificationActor | null =>
  actor === null ? null : { login: actor.login, avatarUrl: actor.avatarUrl };

type SubjectEvent = {
  readonly at: string | null;
  readonly author: ActorNode;
  readonly bodyText: string;
  readonly url: string;
} | null;

const EXCERPT_LENGTH = 200;

/** The latest dated event with an author, if any. */
function latestEvent(events: ReadonlyArray<SubjectEvent>): NonNullable<SubjectEvent> | undefined {
  return events
    .filter(
      (event): event is NonNullable<SubjectEvent> =>
        event !== null && event.at !== null && event.author !== null,
    )
    .toSorted((left, right) => (right.at ?? "").localeCompare(left.at ?? ""))[0];
}

/** The first `EXCERPT_LENGTH` characters of a body, on one line; null when it has no text. */
function toExcerpt(bodyText: string | undefined): string | null {
  const text = bodyText?.replace(/\s+/g, " ").trim() ?? "";
  if (text === "") return null;
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…` : text;
}

const PASSED_CHECK_RUNS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED_CHECK_RUNS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

function toChecks(
  commit: PullRequestCommit | null | undefined,
): GitHubNotificationSubject["checks"] {
  const rollup = commit?.commit.statusCheckRollup;
  if (rollup == null) return null;
  let passed = 0;
  let failed = 0;
  let total = 0;
  for (const { state, count } of rollup.contexts.checkRunCountsByState ?? []) {
    total += count;
    if (PASSED_CHECK_RUNS.has(state)) passed += count;
    else if (FAILED_CHECK_RUNS.has(state)) failed += count;
  }
  for (const { state, count } of rollup.contexts.statusContextCountsByState ?? []) {
    total += count;
    if (state === "SUCCESS") passed += count;
    else if (state === "FAILURE" || state === "ERROR") failed += count;
  }
  const state =
    rollup.state === "SUCCESS"
      ? "success"
      : rollup.state === "FAILURE" || rollup.state === "ERROR"
        ? "failure"
        : "pending";
  const contexts: Array<GitHubCheckContext> = [];
  for (const node of rollup.contexts.nodes ?? []) {
    if (node?.__typename === "CheckRun") {
      contexts.push({ ...node, workflowName: node.checkSuite.workflowRun?.workflow.name ?? null });
    } else if (node?.__typename === "StatusContext") {
      contexts.push(node);
    }
  }
  const { checks: items } = pullRequestChecksFromContexts(contexts);
  return { state, passed, failed, total, items };
}

/** A pull request's or issue's lookup, as the inbox shows it; null for anything else. */
export function toNotificationSubject(node: SubjectNode | null): GitHubNotificationSubject | null {
  if (node === null) return null;
  const lastComment =
    node.__typename === "Issue" || node.__typename === "PullRequest"
      ? (node.comments.nodes?.[0] ?? null)
      : null;
  const commentEvent: SubjectEvent =
    lastComment === null
      ? null
      : {
          at: lastComment.createdAt,
          author: lastComment.author,
          bodyText: lastComment.bodyText,
          url: lastComment.url,
        };
  if (node.__typename === "Issue") {
    const latest = latestEvent([commentEvent]);
    return {
      state:
        node.issueState === "OPEN"
          ? "open"
          : node.stateReason === "NOT_PLANNED" || node.stateReason === "DUPLICATE"
            ? "not-planned"
            : "closed",
      actor: toActor(latest?.author ?? node.author),
      excerpt: toExcerpt(latest?.bodyText),
      url: latest?.url ?? null,
      comments: node.comments.totalCount,
      checks: null,
      review: null,
    };
  }
  if (node.__typename === "PullRequest") {
    const lastReview = node.reviews?.nodes?.[0] ?? null;
    const latest = latestEvent([
      commentEvent,
      lastReview === null
        ? null
        : {
            at: lastReview.submittedAt,
            author: lastReview.author,
            bodyText: lastReview.bodyText,
            url: lastReview.url,
          },
    ]);
    return {
      state:
        node.pullRequestState === "MERGED"
          ? "merged"
          : node.pullRequestState === "CLOSED"
            ? "closed"
            : node.isDraft
              ? "draft"
              : "open",
      actor: toActor(latest?.author ?? node.author),
      excerpt: toExcerpt(latest?.bodyText),
      url: latest?.url ?? null,
      comments: node.comments.totalCount,
      checks: toChecks(node.commits.nodes?.at(-1) ?? undefined),
      review:
        node.reviewDecision === "APPROVED"
          ? "approved"
          : node.reviewDecision === "CHANGES_REQUESTED"
            ? "changes-requested"
            : node.reviewDecision === "REVIEW_REQUIRED"
              ? "review-required"
              : null,
    };
  }
  return null;
}

/** Whether a `Link` header names a next page. */
export function hasNextPage(link: string | undefined): boolean {
  return link !== undefined && /rel="?next"?/.test(link);
}

export function pollIntervalSeconds(header: string | undefined): number | null {
  const value = Number(header);
  return header !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

/** Folds GitHub's request failures into the three outcomes the poller acts on. */
export function toNotificationsError(
  error: GitHubRequestPolicy.GitHubApiError,
): SourceControlNotificationsError {
  switch (error._tag) {
    case "GitHubApiRateLimitError":
      return new SourceControlNotificationsError({
        reason: "rate-limited",
        detail: error.message,
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      });
    case "SourceControlRateLimitPausedError":
      return new SourceControlNotificationsError({
        reason: "rate-limited",
        detail: error.message,
        retryAt: error.retryAt,
      });
    case "GitHubApiAuthenticationError":
    case "GitHubCliMissingError":
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
      return new SourceControlNotificationsError({ reason: "unauthorized", detail: error.message });
    default:
      return new SourceControlNotificationsError({ reason: "failed", detail: error.message });
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const client = yield* GraphQLClient.make(
    NotificationsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  const subjectResolver = GraphQLResolver.aliased(client.NotificationSubject, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(SUBJECT_ALIASES_PER_REQUEST));

  /** App sign-in tokens cannot read notifications, so every request uses the user's own. */
  const rest = (input: GitHubRest.GitHubRestInput) =>
    api.rest({ ...input, personal: true }).pipe(Effect.mapError(toNotificationsError));

  const list: SourceControlNotificationsApi["list"] = Effect.fn("GitHubNotificationsApi.list")(
    function* (input) {
      const response = yield* rest({
        host: input.host,
        operation: "listNotifications",
        path: `notifications?per_page=${PAGE_SIZE}`,
        allowReserve: false,
        ...(input.ifModifiedSince === undefined ? {} : { ifModifiedSince: input.ifModifiedSince }),
      });
      const lastModified = response.headers["last-modified"] ?? input.ifModifiedSince ?? null;
      const interval = pollIntervalSeconds(response.headers["x-poll-interval"]);
      if (response.status === 304) {
        return {
          notModified: true,
          items: [],
          hasMore: false,
          lastModified,
          pollIntervalSeconds: interval,
        };
      }
      const decoded = decodeNotifications(response.body);
      if (Option.isNone(decoded)) {
        return yield* new SourceControlNotificationsError({
          reason: "failed",
          detail: "GitHub sent notifications T3 Code could not read.",
        });
      }
      return {
        notModified: false,
        items: decoded.value.map(toNotificationItem),
        hasMore: hasNextPage(response.headers["link"]),
        lastModified,
        pollIntervalSeconds: interval,
      };
    },
  );

  const threadPath = (threadId: string) => `notifications/threads/${encodeURIComponent(threadId)}`;

  const markRead: SourceControlNotificationsApi["markRead"] = (host, threadId) =>
    rest({
      host,
      operation: "markNotificationRead",
      method: "PATCH",
      path: threadPath(threadId),
      allowReserve: true,
    }).pipe(Effect.asVoid, Effect.withSpan("GitHubNotificationsApi.markRead"));

  const markDone: SourceControlNotificationsApi["markDone"] = (host, threadId) =>
    rest({
      host,
      operation: "markNotificationDone",
      method: "DELETE",
      path: threadPath(threadId),
      allowReserve: true,
    }).pipe(Effect.asVoid, Effect.withSpan("GitHubNotificationsApi.markDone"));

  const mute: SourceControlNotificationsApi["mute"] = (host, threadId) =>
    rest({
      host,
      operation: "muteNotificationThread",
      method: "PUT",
      path: `${threadPath(threadId)}/subscription`,
      body: { ignored: true },
      allowReserve: true,
    }).pipe(
      Effect.andThen(markRead(host, threadId)),
      Effect.withSpan("GitHubNotificationsApi.mute"),
    );

  const markAllRead: SourceControlNotificationsApi["markAllRead"] = (input) => {
    const repository = input.repository?.split("/").map(encodeURIComponent).join("/");
    return rest({
      host: input.host,
      operation: "markAllNotificationsRead",
      method: "PUT",
      path: repository === undefined ? "notifications" : `repos/${repository}/notifications`,
      body: { last_read_at: input.lastReadAt, read: true },
      allowReserve: true,
    }).pipe(Effect.asVoid, Effect.withSpan("GitHubNotificationsApi.markAllRead"));
  };

  const subjects: SourceControlNotificationsApi["subjects"] = (host, refs) =>
    Effect.forEach(
      refs,
      (ref) => {
        const [owner, name] = ref.repository.split("/");
        if (owner === undefined || name === undefined) return Effect.succeed(null);
        return GraphQLResolver.request({ owner, name, number: ref.number }, subjectResolver).pipe(
          Effect.map((result) =>
            toNotificationSubject(result.repository?.issueOrPullRequest ?? null),
          ),
          Effect.catchIf(GitHubGraphQlClient.isNotFoundOnly, () => Effect.succeed(null)),
        );
      },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
        host,
        operation: "notificationSubjects",
        allowReserve: false,
      }),
      Effect.mapError((error) =>
        GraphQLClientError.isGraphQLClientError(error)
          ? new SourceControlNotificationsError({ reason: "failed", detail: error.message })
          : toNotificationsError(error),
      ),
      Effect.withSpan("GitHubNotificationsApi.subjects"),
    );

  const viewer: SourceControlNotificationsApi["viewer"] = Effect.fn(
    "GitHubNotificationsApi.viewer",
  )(function* (host) {
    const credential = yield* api
      .credential(host, { personal: true })
      .pipe(Effect.mapError(toNotificationsError));
    const response = yield* rest({ host, operation: "notificationsViewer", path: "user" });
    return {
      login: Option.getOrNull(Option.map(decodeViewer(response.body), (user) => user.login)),
      source: credential.source ?? null,
    };
  });

  return {
    list,
    markRead,
    markDone,
    mute,
    markAllRead,
    subjects,
    viewer,
  } satisfies SourceControlNotificationsApi;
});
