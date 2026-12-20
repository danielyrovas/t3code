import {
  GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS,
  GitHubNotificationsError,
  type GitHubNotificationItem,
  type GitHubNotificationSettings,
  type GitHubNotificationSubject,
  type GitHubNotificationsActionInput,
  type GitHubNotificationsMarkAllReadInput,
  type GitHubNotificationsSnapshot,
} from "@t3tools/contracts/githubNotifications";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  SourceControlNotificationsApi,
  SourceControlNotificationsError,
} from "@t3tools/source-control-core/server/notifications";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";

const HOST = "github.com";
/** A refresh or action polls at once, but never sooner than this after the last poll. */
export const IMMEDIATE_POLL_FLOOR_MS = 10_000;
export const MAX_BACKOFF_SECONDS = 15 * 60;
/** A subject unchanged since its notification is looked up again after this, for its checks. */
export const SUBJECT_TTL_MS = 5 * 60_000;
/** How long a poll waits for subject lookups before showing the list without them. */
const SUBJECT_LOOKUP_TIMEOUT = "8 seconds";

/** The GitHub account's unread notifications, polled while any client watches. */
export class GitHubNotificationsService extends Context.Service<
  GitHubNotificationsService,
  {
    /** The latest snapshot, then each change. Polling runs while at least one stream is open. */
    readonly snapshots: Stream.Stream<GitHubNotificationsSnapshot>;
    readonly action: (
      input: GitHubNotificationsActionInput,
    ) => Effect.Effect<void, GitHubNotificationsError>;
    readonly markAllRead: (
      input: GitHubNotificationsMarkAllReadInput,
    ) => Effect.Effect<void, GitHubNotificationsError>;
    /** Polls at once (within the floor) when the poller is running. */
    readonly refresh: Effect.Effect<void>;
  }
>()("t3/githubNotifications/GitHubNotificationsService") {}

export interface GitHubNotificationsDependencies {
  /** Absent when this build has no GitHub driver. */
  readonly api: SourceControlNotificationsApi | undefined;
  readonly settings: Effect.Effect<GitHubNotificationSettings>;
  readonly settingsChanges: Stream.Stream<GitHubNotificationSettings>;
}

type NextPoll =
  | { readonly _tag: "now" }
  | { readonly _tag: "wait"; readonly ms: number }
  /** Wait for a refresh or a settings change, as after a refused credential. */
  | { readonly _tag: "park" };

const byUpdatedAtDesc = (left: GitHubNotificationItem, right: GitHubNotificationItem) =>
  right.updatedAt.localeCompare(left.updatedAt);

/** Puts back threads an optimistic action removed, unless a poll brought them back already. */
const restoreItems = (
  items: ReadonlyArray<GitHubNotificationItem>,
  removed: ReadonlyArray<GitHubNotificationItem>,
): ReadonlyArray<GitHubNotificationItem> => {
  const present = new Set(items.map((item) => item.id));
  return [...items, ...removed.filter((item) => !present.has(item.id))].toSorted(byUpdatedAtDesc);
};

export const makeWith = Effect.fn("GitHubNotificationsService.make")(function* (
  deps: GitHubNotificationsDependencies,
) {
  const scope = yield* Effect.scope;
  const initialSettings = yield* deps.settings;
  const enabled = (settings: GitHubNotificationSettings) =>
    settings.enabled && deps.api !== undefined;

  // Poll state the snapshot does not carry. Only the poller fiber writes these, except
  // `headerIntervalOnly`, which a settings change clears.
  let lastModified: string | null = null;
  let githubInterval: number | null = null;
  let failures = 0;
  /** After a rate limit, fast poll steps aside for GitHub's interval until settings change. */
  let headerIntervalOnly = false;
  let lastPollAt: number | null = null;
  /** Bumped when the feature turns off, so a poll still in flight drops its result. */
  let generation = 0;
  let pollsStarted = 0;
  /**
   * Threads an optimistic action removed. Poll results leave them out while the call runs
   * (`null`) and until a poll that started after it finished (its number is past the value).
   */
  const pendingRemoved = new Map<string, number | null>();
  /** Each thread's last subject lookup; a new `updatedAt` or the TTL sends it again. */
  const subjectCache = new Map<
    string,
    {
      readonly updatedAt: string;
      readonly fetchedAt: number;
      readonly subject: GitHubNotificationSubject | null;
    }
  >();

  const withSubjects = (
    items: ReadonlyArray<GitHubNotificationItem>,
  ): ReadonlyArray<GitHubNotificationItem> =>
    items.map((item) => {
      const subject = subjectCache.get(item.id)?.subject;
      if (subject == null) return item;
      // GitHub names no comment for a review, so it opens at the latest comment or review
      // looked up, unless GitHub's own link already points at one.
      const htmlUrl =
        item.htmlUrl.includes("#") || subject.url === null ? item.htmlUrl : subject.url;
      return { ...item, subject, htmlUrl };
    });

  /** Looks up the pull requests and issues whose cached state is missing or stale. */
  const lookUpSubjects = Effect.fn("GitHubNotificationsService.lookUpSubjects")(function* (
    api: SourceControlNotificationsApi,
    items: ReadonlyArray<GitHubNotificationItem>,
    now: number,
  ) {
    const ids = new Set(items.map((item) => item.id));
    for (const id of subjectCache.keys()) if (!ids.has(id)) subjectCache.delete(id);
    const stale = items.filter((item): item is GitHubNotificationItem & { number: number } => {
      if (item.number === null || (item.type !== "PullRequest" && item.type !== "Issue")) {
        return false;
      }
      const cached = subjectCache.get(item.id);
      return (
        cached === undefined ||
        cached.updatedAt !== item.updatedAt ||
        now - cached.fetchedAt >= SUBJECT_TTL_MS
      );
    });
    if (stale.length === 0) return;
    const subjects = yield* api.subjects(
      HOST,
      stale.map((item) => ({ repository: item.repository, number: item.number })),
    );
    stale.forEach((item, index) => {
      subjectCache.set(item.id, {
        updatedAt: item.updatedAt,
        fetchedAt: now,
        subject: subjects[index] ?? null,
      });
    });
  });

  const intervalSeconds = (settings: GitHubNotificationSettings) => {
    const base = Math.max(GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS, settings.intervalSeconds);
    if (settings.ignorePollInterval && !headerIntervalOnly) return base;
    return Math.max(base, githubInterval ?? 0);
  };
  const intervalFields = (settings: GitHubNotificationSettings) => ({
    pollIntervalSeconds: intervalSeconds(settings),
    githubPollIntervalSeconds: githubInterval,
    fastPoll: settings.ignorePollInterval && !headerIntervalOnly,
  });

  const snapshot = yield* SubscriptionRef.make<GitHubNotificationsSnapshot>({
    status: enabled(initialSettings) ? "loading" : "off",
    ...intervalFields(initialSettings),
    lastPolledAt: null,
    hasMore: false,
    account: null,
    items: [],
  });
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

  const publish = (
    settings: GitHubNotificationSettings,
    update: (current: GitHubNotificationsSnapshot) => GitHubNotificationsSnapshot,
  ) =>
    SubscriptionRef.update(snapshot, (current) => ({
      ...update(current),
      ...intervalFields(settings),
    }));
  /** The snapshot without the last failure's message and retry time. */
  const settled = ({
    error: _error,
    retryAt: _retryAt,
    ...rest
  }: GitHubNotificationsSnapshot): GitHubNotificationsSnapshot => rest;

  const pollOnce = Effect.fn("GitHubNotificationsService.poll")(function* (
    api: SourceControlNotificationsApi,
    settings: GitHubNotificationSettings,
  ) {
    const now = yield* Clock.currentTimeMillis;
    lastPollAt = now;
    const startedIn = generation;
    const pollNumber = ++pollsStarted;
    const result = yield* Effect.result(
      api.list({ host: HOST, ...(lastModified === null ? {} : { ifModifiedSince: lastModified }) }),
    );
    // Turned off meanwhile: keep none of this poll's state, so the next one starts afresh.
    if (generation !== startedIn) return { _tag: "now" } satisfies NextPoll;
    if (result._tag === "Success") {
      const page = result.success;
      failures = 0;
      lastModified = page.lastModified;
      if (page.pollIntervalSeconds !== null) githubInterval = page.pollIntervalSeconds;
      const current = yield* SubscriptionRef.get(snapshot);
      const account =
        current.account ?? (yield* api.viewer(HOST).pipe(Effect.orElseSucceed(() => null)));
      const listed = page.notModified
        ? current.items
        : page.items.filter((item) => !pendingRemoved.has(item.id));
      // A failed or slow lookup shows the list with what is cached; the next poll tries again.
      yield* lookUpSubjects(api, listed, now).pipe(
        Effect.timeout(SUBJECT_LOOKUP_TIMEOUT),
        Effect.catch((error) =>
          Effect.logWarning("GitHub notification subjects lookup failed", error),
        ),
      );
      yield* publish(settings, (previous) => ({
        status: "ok",
        pollIntervalSeconds: previous.pollIntervalSeconds,
        githubPollIntervalSeconds: previous.githubPollIntervalSeconds,
        fastPoll: previous.fastPoll,
        lastPolledAt: now,
        hasMore: page.notModified ? previous.hasMore : page.hasMore,
        account,
        items: withSubjects(
          page.notModified ? previous.items : listed.filter((item) => !pendingRemoved.has(item.id)),
        ),
      }));
      for (const [id, settledBefore] of pendingRemoved) {
        if (settledBefore !== null && pollNumber > settledBefore) pendingRemoved.delete(id);
      }
      return { _tag: "wait", ms: intervalSeconds(settings) * 1_000 } satisfies NextPoll;
    }
    const error: SourceControlNotificationsError = result.failure;
    switch (error.reason) {
      case "unauthorized": {
        lastModified = null;
        yield* publish(settings, (previous) => ({
          ...settled(previous),
          status: "disconnected",
          error: error.detail,
          account: null,
          items: [],
          hasMore: false,
          lastPolledAt: now,
        }));
        return { _tag: "park" } satisfies NextPoll;
      }
      case "rate-limited": {
        failures++;
        headerIntervalOnly = true;
        const waitMs = Math.max(
          intervalSeconds(settings) * 1_000,
          error.retryAt === undefined ? 0 : error.retryAt - now,
        );
        yield* publish(settings, (previous) => ({
          ...previous,
          status: "rate-limited",
          error: error.detail,
          retryAt: now + waitMs,
          lastPolledAt: now,
        }));
        return { _tag: "wait", ms: waitMs } satisfies NextPoll;
      }
      case "failed": {
        failures++;
        const waitMs =
          Math.min(intervalSeconds(settings) * 2 ** (failures - 1), MAX_BACKOFF_SECONDS) * 1_000;
        yield* publish(settings, (previous) => ({
          ...previous,
          status: "error",
          error: error.detail,
          retryAt: now + waitMs,
          lastPolledAt: now,
        }));
        return { _tag: "wait", ms: waitMs } satisfies NextPoll;
      }
    }
  });

  /** Holds a woken poll until the floor since the last poll has passed. */
  const awaitFloor = Effect.gen(function* () {
    if (lastPollAt === null) return;
    const since = (yield* Clock.currentTimeMillis) - lastPollAt;
    if (since < IMMEDIATE_POLL_FLOOR_MS) yield* Effect.sleep(IMMEDIATE_POLL_FLOOR_MS - since);
  });

  /** One fiber runs every poll, so a refresh during a poll queues behind it instead of overlapping. */
  const pollLoop = Effect.gen(function* () {
    const settings = yield* deps.settings;
    const now = yield* Clock.currentTimeMillis;
    const sinceLast = lastPollAt === null ? Infinity : now - lastPollAt;
    let next: NextPoll =
      sinceLast >= intervalSeconds(settings) * 1_000
        ? { _tag: "now" }
        : { _tag: "wait", ms: intervalSeconds(settings) * 1_000 - sinceLast };
    while (true) {
      const current = yield* deps.settings;
      if (!enabled(current) || deps.api === undefined) {
        yield* Queue.take(wake);
        next = { _tag: "now" };
        continue;
      }
      if (next._tag === "wait") {
        const woken = yield* Effect.race(
          Effect.sleep(next.ms).pipe(Effect.as(false)),
          Queue.take(wake).pipe(Effect.as(true)),
        );
        if (woken) yield* awaitFloor;
      } else if (next._tag === "park") {
        yield* Queue.take(wake);
        yield* awaitFloor;
      }
      // Settings may have changed while waiting.
      const latest = yield* deps.settings;
      if (!enabled(latest)) continue;
      next = yield* pollOnce(deps.api, latest);
    }
  });

  // Settings changes reach the snapshot even while nobody polls, and wake a running poller.
  yield* deps.settingsChanges.pipe(
    Stream.runForEach((settings) =>
      Effect.gen(function* () {
        headerIntervalOnly = false;
        if (!enabled(settings)) {
          // Turning back on starts from a full list, not a 304 against the cleared one.
          generation++;
          lastModified = null;
          subjectCache.clear();
          pendingRemoved.clear();
        }
        yield* publish(settings, (previous) =>
          enabled(settings)
            ? { ...previous, status: previous.status === "off" ? "loading" : previous.status }
            : { ...previous, status: "off", items: [], hasMore: false },
        );
        yield* signal;
      }),
    ),
    Effect.forkIn(scope),
  );

  const lock = yield* Semaphore.make(1);
  let subscribers = 0;
  let poller: Fiber.Fiber<never> | undefined;
  const retain = lock.withPermit(
    Effect.gen(function* () {
      subscribers++;
      if (poller === undefined) poller = yield* Effect.forkIn(pollLoop, scope);
    }),
  );
  const release = lock.withPermit(
    Effect.gen(function* () {
      subscribers--;
      if (subscribers === 0 && poller !== undefined) {
        const running = poller;
        poller = undefined;
        yield* Fiber.interrupt(running);
      }
    }),
  );

  const snapshots: GitHubNotificationsService["Service"]["snapshots"] = Stream.unwrap(
    Effect.acquireRelease(retain, () => release).pipe(Effect.as(SubscriptionRef.changes(snapshot))),
  );

  const requireApi = Effect.suspend(() =>
    deps.api === undefined
      ? Effect.fail(new GitHubNotificationsError({ detail: "GitHub is not available." }))
      : Effect.succeed(deps.api),
  );
  const toError = (error: SourceControlNotificationsError) =>
    new GitHubNotificationsError({ detail: error.detail });

  /** Removes threads from the snapshot, runs `call`, and puts them back if it fails. */
  const optimistically = Effect.fn("GitHubNotificationsService.optimistically")(function* (
    remove: (item: GitHubNotificationItem) => boolean,
    call: Effect.Effect<void, SourceControlNotificationsError>,
  ) {
    const removed = yield* SubscriptionRef.modify(snapshot, (current) => [
      current.items.filter(remove),
      { ...current, items: current.items.filter((item) => !remove(item)) },
    ]);
    for (const item of removed) pendingRemoved.set(item.id, null);
    yield* call.pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          for (const item of removed) pendingRemoved.delete(item.id);
          yield* SubscriptionRef.update(snapshot, (current) => ({
            ...current,
            items: restoreItems(current.items, removed),
          }));
        }),
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          for (const item of removed) pendingRemoved.delete(item.id);
        }),
      ),
      Effect.mapError(toError),
    );
    // Polls started from here on see the change on GitHub.
    for (const item of removed) {
      if (pendingRemoved.get(item.id) === null) pendingRemoved.set(item.id, pollsStarted);
    }
    yield* signal;
  });

  const action: GitHubNotificationsService["Service"]["action"] = Effect.fn(
    "GitHubNotificationsService.action",
  )(function* (input) {
    const api = yield* requireApi;
    const call =
      input.action === "read"
        ? api.markRead(HOST, input.threadId)
        : input.action === "done"
          ? api.markDone(HOST, input.threadId)
          : api.mute(HOST, input.threadId);
    yield* optimistically((item) => item.id === input.threadId, call);
  });

  const markAllRead: GitHubNotificationsService["Service"]["markAllRead"] = Effect.fn(
    "GitHubNotificationsService.markAllRead",
  )(function* (input) {
    const api = yield* requireApi;
    const lastReadAt = DateTime.formatIso(yield* DateTime.now);
    yield* optimistically(
      (item) => input.repository === undefined || item.repository === input.repository,
      api.markAllRead({
        host: HOST,
        lastReadAt,
        ...(input.repository === undefined ? {} : { repository: input.repository }),
      }),
    );
  });

  return GitHubNotificationsService.of({ snapshots, action, markAllRead, refresh: signal });
});

/** Stands in where the server was built without the poller. */
export const unavailable: GitHubNotificationsService["Service"] = {
  snapshots: Stream.make({
    status: "off",
    pollIntervalSeconds: GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS,
    githubPollIntervalSeconds: null,
    fastPoll: false,
    lastPolledAt: null,
    hasMore: false,
    account: null,
    items: [],
  }),
  action: () => Effect.fail(new GitHubNotificationsError({ detail: "GitHub is not available." })),
  markAllRead: () =>
    Effect.fail(new GitHubNotificationsError({ detail: "GitHub is not available." })),
  refresh: Effect.void,
};

export const make = Effect.gen(function* () {
  const drivers = yield* SourceControlBuiltInDrivers.SourceControlDrivers;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const api = (yield* drivers.get(SourceControlProviderKind.make("github")))?.notifications;
  const fallback = DEFAULT_SERVER_SETTINGS.githubNotifications;
  return yield* makeWith({
    api,
    settings: serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.githubNotifications),
      Effect.orElseSucceed(() => fallback),
    ),
    settingsChanges: serverSettings.streamChanges.pipe(
      Stream.map((settings) => settings.githubNotifications),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    ),
  });
});

export const layer = Layer.effect(GitHubNotificationsService, make);
