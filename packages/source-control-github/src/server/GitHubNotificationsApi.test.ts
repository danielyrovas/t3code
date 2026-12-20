import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubNotificationsApi from "./GitHubNotificationsApi.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

// The app is signed in, so a request that carries the gh token proves `personal` skipped it.
const appSignedIn = Layer.succeed(
  GitHubAppSignIn.GitHubAppSignIn,
  GitHubAppSignIn.GitHubAppSignIn.of({
    enabled: true,
    token: () => Effect.succeedSome("app-token"),
    invalidate: () => Effect.void,
    start: () => Effect.die("The test never starts a sign-in"),
    wait: () => Effect.void,
    cancel: () => Effect.void,
  }),
);

const credentials = Layer.succeed(
  GitHubCredentials.GitHubCredentials,
  GitHubCredentials.GitHubCredentials.of({
    get: (host) =>
      Effect.succeed({
        host,
        token: Redacted.make("gho_personal"),
        source: "gh" as const,
        fingerprint: `${host}:personal`,
      }),
    saved: () => Effect.succeedNone,
    fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
    invalidate: () => Effect.void,
  }),
);

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

function harness(respond: (request: HttpClientRequest.HttpClientRequest) => Response) {
  const sent: Array<Sent> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      sent.push({ method: request.method, url: request.url, headers: request.headers, body });
      return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)));
    }),
  );
  const layer = GitHubRest.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedIn)),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  return { sent, layer };
}

const notification = (overrides: {
  readonly id: string;
  readonly type?: string;
  readonly url?: string | null;
  readonly latestCommentUrl?: string | null;
}) => ({
  id: overrides.id,
  reason: "review_requested",
  updated_at: "2026-11-30T10:00:00Z",
  unread: true,
  subject: {
    title: `Thread ${overrides.id}`,
    type: overrides.type ?? "PullRequest",
    url:
      overrides.url === undefined
        ? `https://api.github.com/repos/acme/app/pulls/${overrides.id}`
        : overrides.url,
    latest_comment_url: overrides.latestCommentUrl ?? null,
  },
  repository: {
    full_name: "acme/app",
    html_url: "https://github.com/acme/app",
    owner: { avatar_url: "https://avatars.githubusercontent.com/u/1" },
  },
});

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });

describe("GitHubNotificationsApi.list", () => {
  it.effect("reads the first page with the personal credential", () => {
    const { sent, layer } = harness(() =>
      json([notification({ id: "12" })], {
        "last-modified": "Mon, 30 Nov 2026 10:00:00 GMT",
        "x-poll-interval": "60",
        link: '<https://api.github.com/notifications?page=2>; rel="next"',
      }),
    );
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      const page = yield* api.list({ host: "github.com" });
      expect(page.notModified).toBe(false);
      expect(page.hasMore).toBe(true);
      expect(page.lastModified).toBe("Mon, 30 Nov 2026 10:00:00 GMT");
      expect(page.pollIntervalSeconds).toBe(60);
      expect(page.items).toEqual([
        {
          id: "12",
          repository: "acme/app",
          ownerAvatarUrl: "https://avatars.githubusercontent.com/u/1",
          title: "Thread 12",
          type: "PullRequest",
          reason: "review_requested",
          updatedAt: "2026-11-30T10:00:00Z",
          htmlUrl: "https://github.com/acme/app/pull/12",
          number: 12,
        },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe("https://api.github.com/notifications?per_page=50");
      expect(sent[0]!.headers["authorization"]).toBe("Bearer gho_personal");
      expect(sent[0]!.headers["if-modified-since"]).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends If-Modified-Since and accepts a 304", () => {
    const { sent, layer } = harness(
      () => new Response(null, { status: 304, headers: { "x-poll-interval": "120" } }),
    );
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      const page = yield* api.list({
        host: "github.com",
        ifModifiedSince: "Mon, 30 Nov 2026 10:00:00 GMT",
      });
      expect(page).toEqual({
        notModified: true,
        items: [],
        hasMore: false,
        lastModified: "Mon, 30 Nov 2026 10:00:00 GMT",
        pollIntervalSeconds: 120,
      });
      expect(sent[0]!.headers["if-modified-since"]).toBe("Mon, 30 Nov 2026 10:00:00 GMT");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports no next page without a Link header", () => {
    const { layer } = harness(() => json([]));
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      const page = yield* api.list({ host: "github.com" });
      expect(page.hasMore).toBe(false);
      expect(page.lastModified).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps a 401 to unauthorized and a 429 to rate-limited", () => {
    let status = 401;
    const { layer } = harness(
      () =>
        new Response(JSON.stringify({ message: "nope" }), {
          status,
          headers: status === 429 ? { "retry-after": "30" } : {},
        }),
    );
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      const unauthorized = yield* Effect.flip(api.list({ host: "github.com" }));
      expect(unauthorized.reason).toBe("unauthorized");
      status = 429;
      const limited = yield* Effect.flip(api.list({ host: "github.com" }));
      expect(limited.reason).toBe("rate-limited");
      expect(limited.retryAt).toBeTypeOf("number");
    }).pipe(Effect.provide(layer));
  });
});

describe("GitHubNotificationsApi actions", () => {
  it.effect("uses each action's endpoint and method", () => {
    const { sent, layer } = harness(() => new Response(null, { status: 205 }));
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      yield* api.markRead("github.com", "7");
      yield* api.markDone("github.com", "8");
      yield* api.mute("github.com", "9");
      yield* api.markAllRead({ host: "github.com", lastReadAt: "2026-11-30T10:00:00Z" });
      yield* api.markAllRead({
        host: "github.com",
        repository: "acme/app",
        lastReadAt: "2026-11-30T10:00:00Z",
      });
      expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "PATCH https://api.github.com/notifications/threads/7",
        "DELETE https://api.github.com/notifications/threads/8",
        "PUT https://api.github.com/notifications/threads/9/subscription",
        "PATCH https://api.github.com/notifications/threads/9",
        "PUT https://api.github.com/notifications",
        "PUT https://api.github.com/repos/acme/app/notifications",
      ]);
      expect(sent[2]!.body).toEqual({ ignored: true });
      expect(sent[4]!.body).toEqual({ last_read_at: "2026-11-30T10:00:00Z", read: true });
      expect(
        sent.every((request) => request.headers["authorization"] === "Bearer gho_personal"),
      ).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});

describe("notificationHtmlUrl", () => {
  const url = (input: Parameters<typeof notification>[0]) =>
    GitHubNotificationsApi.toNotificationItem(notification(input)).htmlUrl;

  it("maps API subjects to their pages", () => {
    expect(url({ id: "3" })).toBe("https://github.com/acme/app/pull/3");
    expect(
      url({ id: "4", type: "Issue", url: "https://api.github.com/repos/acme/app/issues/4" }),
    ).toBe("https://github.com/acme/app/issues/4");
    expect(
      url({
        id: "5",
        type: "Issue",
        url: "https://api.github.com/repos/acme/app/issues/5",
        latestCommentUrl: "https://api.github.com/repos/acme/app/issues/comments/99",
      }),
    ).toBe("https://github.com/acme/app/issues/5#issuecomment-99");
    expect(
      url({
        id: "6",
        latestCommentUrl: "https://api.github.com/repos/acme/app/pulls/comments/42",
        url: "https://api.github.com/repos/acme/app/pulls/6",
      }),
    ).toBe("https://github.com/acme/app/pull/6#discussion_r42");
    expect(
      url({
        id: "6",
        latestCommentUrl: "https://api.github.com/repos/acme/app/pulls/6/reviews/77",
        url: "https://api.github.com/repos/acme/app/pulls/6",
      }),
    ).toBe("https://github.com/acme/app/pull/6#pullrequestreview-77");
    expect(
      url({ id: "7", type: "Commit", url: "https://api.github.com/repos/acme/app/commits/abc123" }),
    ).toBe("https://github.com/acme/app/commit/abc123");
  });

  it("falls back to the repository section without a subject URL", () => {
    expect(
      url({ id: "8", type: "Release", url: "https://api.github.com/repos/acme/app/releases/1" }),
    ).toBe("https://github.com/acme/app/releases");
    expect(url({ id: "9", type: "Discussion", url: null })).toBe(
      "https://github.com/acme/app/discussions",
    );
    expect(url({ id: "10", type: "CheckSuite", url: null })).toBe(
      "https://github.com/acme/app/actions",
    );
    expect(url({ id: "11", type: "Unknown", url: null })).toBe("https://github.com/acme/app");
  });

  it("parses the subject number", () => {
    expect(GitHubNotificationsApi.subjectNumber("https://x/repos/a/b/issues/15")).toBe(15);
    expect(GitHubNotificationsApi.subjectNumber(null)).toBeNull();
  });
});
