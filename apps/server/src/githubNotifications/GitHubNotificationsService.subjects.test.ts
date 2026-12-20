import { assert, describe, it } from "@effect/vitest";
import type {
  GitHubNotificationItem,
  GitHubNotificationSubject,
} from "@t3tools/contracts/githubNotifications";
import {
  SourceControlNotificationsError,
  type SourceControlNotificationSubjectRef,
  type SourceControlNotificationsApi,
} from "@t3tools/source-control-core/server/notifications";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GitHubNotificationsService from "./GitHubNotificationsService.ts";

const item = (
  id: string,
  overrides: Partial<GitHubNotificationItem> = {},
): GitHubNotificationItem => ({
  id,
  repository: "acme/app",
  ownerAvatarUrl: null,
  title: `Thread ${id}`,
  type: "PullRequest",
  reason: "mention",
  updatedAt: "2026-11-30T10:00:00Z",
  htmlUrl: `https://github.com/acme/app/pull/${id}`,
  number: Number(id),
  ...overrides,
});

const subject = (comments: number): GitHubNotificationSubject => ({
  state: "open",
  actor: { login: "alice", avatarUrl: null },
  excerpt: null,
  url: `https://github.com/acme/app/pull/${comments}#pullrequestreview-${comments}`,
  comments,
  checks: { state: "success", passed: 2, failed: 0, total: 2, items: [] },
  review: "approved",
});

function fakeApi(listed: () => ReadonlyArray<GitHubNotificationItem>) {
  const lookups: Array<ReadonlyArray<SourceControlNotificationSubjectRef>> = [];
  let failLookups = false;
  const api: SourceControlNotificationsApi = {
    list: () =>
      Effect.sync(() => ({
        notModified: false,
        items: listed(),
        hasMore: false,
        lastModified: null,
        pollIntervalSeconds: 20,
      })),
    markRead: () => Effect.void,
    markDone: () => Effect.void,
    mute: () => Effect.void,
    markAllRead: () => Effect.void,
    subjects: (_host, refs) =>
      Effect.suspend(() => {
        lookups.push(refs);
        return failLookups
          ? Effect.fail(new SourceControlNotificationsError({ reason: "failed", detail: "boom" }))
          : Effect.succeed(refs.map((ref) => subject(ref.number)));
      }),
    viewer: () => Effect.succeed({ login: "octocat", source: "gh" }),
  };
  return {
    api,
    lookups,
    failLookups: () => {
      failLookups = true;
    },
  };
}

const settle = Effect.gen(function* () {
  for (let index = 0; index < 20; index++) yield* Effect.yieldNow;
});
const advance = (seconds: number) =>
  TestClock.adjust(`${seconds} seconds`).pipe(Effect.andThen(settle));

const start = Effect.fn(function* (api: SourceControlNotificationsApi) {
  const service = yield* GitHubNotificationsService.makeWith({
    api,
    settings: Effect.succeed({ enabled: true, intervalSeconds: 20, ignorePollInterval: false }),
    settingsChanges: Stream.empty,
  });
  let latest: ReadonlyArray<GitHubNotificationItem> = [];
  yield* service.snapshots.pipe(
    Stream.runForEach((snapshot) =>
      Effect.sync(() => {
        latest = snapshot.items;
      }),
    ),
    Effect.forkScoped,
  );
  yield* settle;
  return { items: () => latest };
});

describe("GitHubNotificationsService subjects", () => {
  it.effect("looks up pull requests and issues once, and shows them with the first list", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => [
        item("1"),
        item("2", { type: "Issue" }),
        item("3", { type: "Release", number: null }),
      ]);
      const { items } = yield* start(fake.api);
      assert.deepStrictEqual(fake.lookups, [
        [
          { repository: "acme/app", number: 1 },
          { repository: "acme/app", number: 2 },
        ],
      ]);
      assert.deepStrictEqual(
        items().map((entry) => entry.subject?.comments),
        [1, 2, undefined],
      );

      // Unchanged threads stay cached until the TTL.
      yield* advance(20);
      assert.strictEqual(fake.lookups.length, 1);
      assert.strictEqual(items()[0]!.subject?.comments, 1);
      yield* advance(GitHubNotificationsService.SUBJECT_TTL_MS / 1_000);
      assert.strictEqual(fake.lookups.length, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("looks up again only the threads that changed", () =>
    Effect.gen(function* () {
      let updatedAt = "2026-11-30T10:00:00Z";
      const fake = fakeApi(() => [item("1", { updatedAt }), item("2")]);
      yield* start(fake.api);
      updatedAt = "2026-11-30T11:00:00Z";
      yield* advance(20);
      assert.deepStrictEqual(fake.lookups.at(-1), [{ repository: "acme/app", number: 1 }]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens at the latest comment or review unless GitHub named a comment", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => [
        item("1"),
        item("2", { htmlUrl: "https://github.com/acme/app/pull/2#issuecomment-5" }),
      ]);
      const { items } = yield* start(fake.api);
      assert.deepStrictEqual(
        items().map((entry) => entry.htmlUrl),
        [
          "https://github.com/acme/app/pull/1#pullrequestreview-1",
          "https://github.com/acme/app/pull/2#issuecomment-5",
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("shows the list without subjects when the lookup fails", () =>
    Effect.gen(function* () {
      const fake = fakeApi(() => [item("1")]);
      fake.failLookups();
      const { items } = yield* start(fake.api);
      assert.deepStrictEqual(
        items().map((entry) => [entry.id, entry.subject]),
        [["1", undefined]],
      );
    }).pipe(Effect.scoped),
  );
});
