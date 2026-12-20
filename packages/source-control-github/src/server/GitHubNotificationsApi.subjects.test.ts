import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubNotificationsApi from "./GitHubNotificationsApi.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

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

const appSignedOut = Layer.succeed(
  GitHubAppSignIn.GitHubAppSignIn,
  GitHubAppSignIn.GitHubAppSignIn.of({
    enabled: false,
    token: () => Effect.succeedNone,
    invalidate: () => Effect.void,
    start: () => Effect.die("The test never starts a sign-in"),
    wait: () => Effect.void,
    cancel: () => Effect.void,
  }),
);

function harness(data: unknown) {
  const bodies: Array<{ readonly query: string; readonly variables: unknown }> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") {
        bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ data }), {
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );
  const layer = GitHubRest.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  return { bodies, layer };
}

const actor = (login: string) => ({
  __typename: "User",
  login,
  avatarUrl: `https://avatars/${login}`,
});

const pullRequest = {
  __typename: "PullRequest",
  pullRequestState: "OPEN",
  isDraft: false,
  reviewDecision: "CHANGES_REQUESTED",
  author: actor("author"),
  comments: {
    totalCount: 4,
    nodes: [
      {
        createdAt: "2026-11-30T10:00:00Z",
        bodyText: "Looks good",
        url: "https://github.com/acme/app/pull/1#issuecomment-7",
        author: actor("commenter"),
      },
    ],
  },
  reviews: {
    nodes: [
      {
        submittedAt: "2026-11-30T11:00:00Z",
        bodyText: "Please split\n\n  this up",
        url: "https://github.com/acme/app/pull/1#pullrequestreview-8",
        author: actor("reviewer"),
      },
    ],
  },
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            state: "FAILURE",
            contexts: {
              checkRunCountsByState: [
                { state: "SUCCESS", count: 3 },
                { state: "SKIPPED", count: 1 },
                { state: "FAILURE", count: 1 },
                { state: "IN_PROGRESS", count: 1 },
              ],
              statusContextCountsByState: [{ state: "SUCCESS", count: 1 }],
              nodes: [
                {
                  __typename: "StatusContext",
                  context: "buildkite/app",
                  state: "FAILURE",
                  targetUrl: "https://buildkite.com/acme/app/builds/42",
                  description: "Build #42 failed",
                  createdAt: "2026-11-30T10:00:00Z",
                },
                {
                  __typename: "CheckRun",
                  name: "lint",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                  detailsUrl: "https://github.com/acme/app/actions/runs/1/job/2",
                  startedAt: "2026-11-30T10:00:00Z",
                  completedAt: "2026-11-30T10:01:00Z",
                  checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                },
              ],
            },
          },
        },
      },
    ],
  },
};

const issue = {
  __typename: "Issue",
  issueState: "CLOSED",
  stateReason: "NOT_PLANNED",
  author: actor("author"),
  comments: { totalCount: 0, nodes: [] },
};

describe("GitHubNotificationsApi.subjects", () => {
  it.effect("looks up every subject in one request and maps each in order", () => {
    const { bodies, layer } = harness({
      _0_repository: { issueOrPullRequest: pullRequest },
      _1_repository: { issueOrPullRequest: issue },
      _2_repository: { issueOrPullRequest: null },
    });
    return Effect.gen(function* () {
      const api = yield* GitHubNotificationsApi.make;
      const subjects = yield* api.subjects("github.com", [
        { repository: "acme/app", number: 1 },
        { repository: "acme/app", number: 2 },
        { repository: "acme/other", number: 3 },
      ]);
      expect(bodies).toHaveLength(1);
      expect(subjects).toEqual([
        {
          state: "open",
          actor: { login: "reviewer", avatarUrl: "https://avatars/reviewer" },
          excerpt: "Please split this up",
          url: "https://github.com/acme/app/pull/1#pullrequestreview-8",
          comments: 4,
          checks: {
            state: "failure",
            passed: 5,
            failed: 1,
            total: 7,
            items: expect.arrayContaining([
              expect.objectContaining({
                name: "buildkite/app",
                status: "failure",
                url: "https://buildkite.com/acme/app/builds/42",
              }),
              expect.objectContaining({ status: "success" }),
            ]),
          },
          review: "changes-requested",
        },
        {
          state: "not-planned",
          actor: { login: "author", avatarUrl: "https://avatars/author" },
          excerpt: null,
          url: null,
          comments: 0,
          checks: null,
          review: null,
        },
        null,
      ]);
    }).pipe(Effect.provide(layer));
  });
});

describe("toNotificationSubject", () => {
  it("reads draft and merged pull requests", () => {
    expect(
      GitHubNotificationsApi.toNotificationSubject({ ...pullRequest, isDraft: true } as never)
        ?.state,
    ).toBe("draft");
    expect(
      GitHubNotificationsApi.toNotificationSubject({
        ...pullRequest,
        pullRequestState: "MERGED",
      } as never)?.state,
    ).toBe("merged");
  });

  it("keeps the latest comment's or review's first 200 characters", () => {
    const withReview = (bodyText: string) =>
      GitHubNotificationsApi.toNotificationSubject({
        ...pullRequest,
        reviews: { nodes: [{ ...pullRequest.reviews.nodes[0], bodyText }] },
      } as never)?.excerpt;
    const excerpt = withReview("word ".repeat(80));
    expect(excerpt).toHaveLength(200);
    expect(excerpt?.endsWith("…")).toBe(true);
    // An approval with no text shows none, not an older comment's.
    expect(withReview("  ")).toBeNull();
  });
});
