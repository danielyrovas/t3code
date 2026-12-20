import { assert, describe, it } from "@effect/vitest";
import type {
  GitHubNotificationItem,
  GitHubNotificationSettings,
  GitHubNotificationsSnapshot,
} from "@t3tools/contracts/githubNotifications";
import {
  SourceControlNotificationsError,
  type SourceControlNotificationsApi,
  type SourceControlNotificationsPage,
} from "@t3tools/source-control-core/server/notifications";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GitHubNotificationsService from "./GitHubNotificationsService.ts";

const item = (id: string, repository = "acme/app"): GitHubNotificationItem => ({
  id,
  repository,
  ownerAvatarUrl: null,
  title: `Thread ${id}`,
  type: "PullRequest",
  reason: "mention",
  updatedAt: `2026-11-30T10:00:0${id}Z`,
  htmlUrl: `https://github.com/${repository}/pull/${id}`,
  number: Number(id),
});

const page = (
  items: ReadonlyArray<GitHubNotificationItem>,
  pollIntervalSeconds: number | null = 60,
): SourceControlNotificationsPage => ({
  notModified: false,
  items,
  hasMore: false,
  lastModified: "Mon, 30 Nov 2026 10:00:00 GMT",
  pollIntervalSeconds,
});

type ListAnswer = Effect.Effect<SourceControlNotificationsPage, SourceControlNotificationsError>;

/** A fake inbox: `answer` decides each list; calls record when each started. */
function fakeApi(answer: (call: number) => ListAnswer) {
  const listCalls: Array<{ readonly at: number; readonly ifModifiedSince?: string }> = [];
  const actions: Array<string> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let failActions = false;
  const act = (name: string) =>
    Effect.suspend(() => {
      actions.push(name);
      return failActions
        ? Effect.fail(new SourceControlNotificationsError({ reason: "failed", detail: "boom" }))
        : Effect.void;
    });
  const api: SourceControlNotificationsApi = {
    list: (input) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        listCalls.push({
          at,
          ...(input.ifModifiedSince === undefined
            ? {}
            : { ifModifiedSince: input.ifModifiedSince }),
        });
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return yield* answer(listCalls.length).pipe(Effect.ensuring(Effect.sync(() => inFlight--)));
      }),
    markRead: (_host, id) => act(`read:${id}`),
    markDone: (_host, id) => act(`done:${id}`),
    mute: (_host, id) => act(`mute:${id}`),
    markAllRead: (input) => act(`all:${input.repository ?? "*"}`),
    subjects: (_host, refs) => Effect.succeed(refs.map(() => null)),
    viewer: () => Effect.succeed({ login: "octocat", source: "gh" }),
  };
  return {
    api,
    listCalls,
    actions,
    maxInFlight: () => maxInFlight,
    failActions: () => {
      failActions = true;
    },
  };
}

const settingsOf = (overrides: Partial<GitHubNotificationSettings> = {}) => ({
  enabled: true,
  intervalSeconds: 20,
  ignorePollInterval: false,
  ...overrides,
});

const harness = Effect.fn(function* (
  api: SourceControlNotificationsApi,
  initial: GitHubNotificationSettings,
) {
  let settings = initial;
  const changes = yield* PubSub.unbounded<GitHubNotificationSettings>();
  const service = yield* GitHubNotificationsService.makeWith({
    api,
    settings: Effect.sync(() => settings),
    settingsChanges: Stream.fromPubSub(changes),
  });
  let latest: GitHubNotificationsSnapshot | undefined;
  const subscribe = service.snapshots.pipe(
    Stream.runForEach((snapshot) =>
      Effect.sync(() => {
        latest = snapshot;
      }),
    ),
    Effect.forkScoped,
  );
  return {
    service,
    subscribe,
    latest: () => latest!,
    setSettings: (next: GitHubNotificationSettings) =>
      Effect.gen(function* () {
        settings = next;
        yield* PubSub.publish(changes, next);
        yield* settle;
      }),
  };
});

const settle = Effect.gen(function* () {
  for (let index = 0; index < 20; index++) yield* Effect.yieldNow;
});
const advance = (seconds: number) =>
  TestClock.adjust(`${seconds} seconds`).pipe(Effect.andThen(settle));

describe("GitHubNotificationsService polling", () => {
  it.effect("polls only while a client subscribes", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.succeed(page([item("1")])));
      const { subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* advance(120);
      assert.strictEqual(fake.listCalls.length, 0);

      const fiber = yield* subscribe;
      yield* settle;
      assert.strictEqual(fake.listCalls.length, 1);
      assert.strictEqual(latest().status, "ok");
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1"],
      );
      assert.deepStrictEqual(latest().account, { login: "octocat", source: "gh" });

      yield* Fiber.interrupt(fiber);
      yield* advance(600);
      assert.strictEqual(fake.listCalls.length, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("waits max(setting, X-Poll-Interval) and revalidates with Last-Modified", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.succeed(page([item("1")], 60)));
      const { subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().pollIntervalSeconds, 60);
      yield* advance(59);
      assert.strictEqual(fake.listCalls.length, 1);
      yield* advance(1);
      assert.strictEqual(fake.listCalls.length, 2);
      assert.strictEqual(fake.listCalls[1]!.ifModifiedSince, "Mon, 30 Nov 2026 10:00:00 GMT");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the snapshot on a 304", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        Effect.succeed(call === 1 ? page([item("1")], 20) : { ...page([], 20), notModified: true }),
      );
      const { subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      yield* advance(20);
      assert.strictEqual(fake.listCalls.length, 2);
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("fast poll ignores X-Poll-Interval until a rate limit", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        call === 2
          ? Effect.fail(
              new SourceControlNotificationsError({ reason: "rate-limited", detail: "slow down" }),
            )
          : Effect.succeed(page([], 60)),
      );
      const { subscribe, latest } = yield* harness(
        fake.api,
        settingsOf({ ignorePollInterval: true }),
      );
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().pollIntervalSeconds, 20);
      assert.strictEqual(latest().fastPoll, true);
      yield* advance(20);
      assert.strictEqual(fake.listCalls.length, 2);
      assert.strictEqual(latest().status, "rate-limited");
      assert.strictEqual(latest().fastPoll, false);
      // Back on GitHub's 60 s interval.
      yield* advance(59);
      assert.strictEqual(fake.listCalls.length, 2);
      yield* advance(1);
      assert.strictEqual(fake.listCalls.length, 3);
      assert.strictEqual(latest().status, "ok");
    }).pipe(Effect.scoped),
  );

  it.effect("never overlaps polls when refreshed mid-request, and floors refreshes at 10 s", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.sleep("5 seconds").pipe(Effect.as(page([], 60))));
      const { service, subscribe } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.strictEqual(fake.listCalls.length, 1);
      yield* service.refresh;
      yield* service.refresh;
      yield* advance(5);
      // The refresh waits for the floor: 10 s after the first poll started.
      assert.strictEqual(fake.listCalls.length, 1);
      yield* advance(5);
      assert.strictEqual(fake.listCalls.length, 2);
      assert.strictEqual(fake.listCalls[1]!.at - fake.listCalls[0]!.at, 10_000);
      yield* advance(30);
      assert.strictEqual(fake.maxInFlight(), 1);
    }).pipe(Effect.scoped),
  );
});

describe("GitHubNotificationsService failures", () => {
  it.effect("backs off exponentially and resets after a success", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        call <= 3
          ? Effect.fail(new SourceControlNotificationsError({ reason: "failed", detail: "500" }))
          : Effect.succeed(page([], 20)),
      );
      const { subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().status, "error");
      yield* advance(20);
      assert.strictEqual(fake.listCalls.length, 2);
      yield* advance(39);
      assert.strictEqual(fake.listCalls.length, 2);
      yield* advance(1);
      assert.strictEqual(fake.listCalls.length, 3);
      yield* advance(80);
      assert.strictEqual(fake.listCalls.length, 4);
      assert.strictEqual(latest().status, "ok");
      assert.strictEqual(latest().error, undefined);
      yield* advance(20);
      assert.strictEqual(fake.listCalls.length, 5);
    }).pipe(Effect.scoped),
  );

  it.effect("waits until a rate limit's retryAt", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        call === 1
          ? Effect.fail(
              new SourceControlNotificationsError({
                reason: "rate-limited",
                detail: "limit",
                retryAt: 300_000,
              }),
            )
          : Effect.succeed(page([], 20)),
      );
      const { subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().status, "rate-limited");
      assert.strictEqual(latest().retryAt, 300_000);
      yield* advance(299);
      assert.strictEqual(fake.listCalls.length, 1);
      yield* advance(1);
      assert.strictEqual(fake.listCalls.length, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("parks on a refused credential until a refresh", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        call === 1
          ? Effect.fail(
              new SourceControlNotificationsError({ reason: "unauthorized", detail: "gh auth" }),
            )
          : Effect.succeed(page([item("1")], 20)),
      );
      const { service, subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().status, "disconnected");
      assert.strictEqual(latest().error, "gh auth");
      yield* advance(3_600);
      assert.strictEqual(fake.listCalls.length, 1);
      yield* service.refresh;
      yield* settle;
      assert.strictEqual(fake.listCalls.length, 2);
      assert.strictEqual(latest().status, "ok");
    }).pipe(Effect.scoped),
  );

  it.effect("turns off and back on with the setting", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.succeed(page([item("1")], 20)));
      const { subscribe, latest, setSettings } = yield* harness(
        fake.api,
        settingsOf({ enabled: false }),
      );
      yield* subscribe;
      yield* settle;
      assert.strictEqual(latest().status, "off");
      yield* advance(600);
      assert.strictEqual(fake.listCalls.length, 0);
      yield* setSettings(settingsOf());
      assert.strictEqual(fake.listCalls.length, 1);
      assert.strictEqual(latest().status, "ok");
      yield* setSettings(settingsOf({ enabled: false }));
      assert.strictEqual(latest().status, "off");
      assert.deepStrictEqual(latest().items, []);
    }).pipe(Effect.scoped),
  );

  it.effect("asks for the full list again after turning off and on", () =>
    Effect.gen(function* () {
      // GitHub answers 304 to any revalidation: nothing changed upstream meanwhile.
      const fake = fakeApi((call) =>
        Effect.succeed(
          fake.listCalls[call - 1]!.ifModifiedSince === undefined
            ? page([item("1")], 20)
            : { ...page([], 20), notModified: true },
        ),
      );
      const { subscribe, latest, setSettings } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1"],
      );
      yield* setSettings(settingsOf({ enabled: false }));
      assert.deepStrictEqual(latest().items, []);
      yield* setSettings(settingsOf());
      yield* advance(10);
      assert.strictEqual(fake.listCalls.length, 2);
      assert.strictEqual(fake.listCalls[1]!.ifModifiedSince, undefined);
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1"],
      );
    }).pipe(Effect.scoped),
  );
});

describe("GitHubNotificationsService actions", () => {
  it.effect("removes a thread at once, then polls again", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.succeed(page([item("1"), item("2")], 60)));
      const { service, subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      yield* service.action({ threadId: "1", action: "done" });
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["2"],
      );
      assert.deepStrictEqual(fake.actions, ["done:1"]);
      yield* advance(10);
      assert.strictEqual(fake.listCalls.length, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a removed thread out of a poll that was already in flight", () =>
    Effect.gen(function* () {
      const fake = fakeApi((call) =>
        call === 2
          ? // Fetched before the action reached GitHub.
            Effect.sleep("5 seconds").pipe(Effect.as(page([item("1"), item("2")], 60)))
          : call === 3
            ? Effect.succeed(page([item("2")], 60))
            : Effect.succeed(page([item("1"), item("2")], 60)),
      );
      const { service, subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      yield* advance(60);
      assert.strictEqual(fake.listCalls.length, 2);
      yield* service.action({ threadId: "1", action: "done" });
      yield* advance(5);
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["2"],
      );
      // The poll the action asked for started after it, so it clears the hold.
      yield* advance(5);
      assert.strictEqual(fake.listCalls.length, 3);
      yield* advance(60);
      assert.strictEqual(fake.listCalls.length, 4);
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1", "2"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("puts threads back when GitHub refuses the action", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() =>
        Effect.succeed(page([item("1"), item("2"), item("3", "acme/other")], 60)),
      );
      const { service, subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      fake.failActions();
      const failure = yield* Effect.flip(service.action({ threadId: "2", action: "read" }));
      assert.strictEqual(failure.detail, "boom");
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["3", "2", "1"],
      );
      yield* Effect.flip(service.markAllRead({ repository: "acme/app" }));
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["3", "2", "1"],
      );
      assert.deepStrictEqual(fake.actions, ["read:2", "all:acme/app"]);
    }).pipe(Effect.scoped),
  );

  it.effect("marks one repository or everything read", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => Effect.succeed(page([item("1"), item("2", "acme/other")], 60)));
      const { service, subscribe, latest } = yield* harness(fake.api, settingsOf());
      yield* subscribe;
      yield* settle;
      yield* service.markAllRead({ repository: "acme/other" });
      assert.deepStrictEqual(
        latest().items.map(({ id }) => id),
        ["1"],
      );
      yield* service.markAllRead({});
      assert.deepStrictEqual(latest().items, []);
      assert.deepStrictEqual(fake.actions, ["all:acme/other", "all:*"]);
    }).pipe(Effect.scoped),
  );
});
