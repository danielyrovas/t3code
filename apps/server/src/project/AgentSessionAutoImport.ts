/**
 * Fork: imports Claude Code, Codex and Pi sessions run outside T3 Code, on startup and then every
 * few minutes, into projects T3 Code already has. Off unless `autoImportAgentSessions` is set.
 */
import type { AgentSessionProjectCandidate } from "@t3tools/contracts/agentSessions";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";

export const AUTO_IMPORT_INTERVAL = "5 minutes";
/** A session written to more recently than this may still be in use, so a later pass takes it. */
const AUTO_IMPORT_QUIET_MS = 5 * 60_000;

const CODEX_THREAD_ID =
  /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl(?:\.zst)?$/i;

/** The ID a provider thread stores for a transcript, read from its path alone. */
function nativeSessionId(
  transcript: Pick<AgentSessionScanner.TranscriptRef, "source" | "filePath">,
): string | undefined {
  switch (transcript.source) {
    case "claudeAgent":
      return /([^/\\]+)\.jsonl$/.exec(transcript.filePath)?.[1];
    case "codex":
      return CODEX_THREAD_ID.exec(transcript.filePath)?.[1];
    case "pi":
      return transcript.filePath;
  }
}

const sessionKey = (providerInstanceId: string, nativeId: string) =>
  `${providerInstanceId}\0${nativeId}`;

interface AutoImportDependencies {
  readonly scan: AgentSessionScanner.AgentSessionScanner["Service"]["scan"];
  readonly importThreads: AgentSessionImporter.AgentSessionImporter["Service"]["importRecentAgentThreads"];
  readonly shouldRun: Effect.Effect<boolean>;
}

export const makeWith = Effect.fn("AgentSessionAutoImport.make")(function* (
  deps: AutoImportDependencies,
) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;

  /**
   * Sessions a T3 Code thread already holds. An imported thread that is live and has no runs is
   * left out, so it keeps taking messages added in the terminal. Deleted threads stay in: the
   * importer restores a deleted thread, which only an import the user asked for should do.
   */
  const ownedSessions = sql<{ readonly instanceId: string; readonly nativeId: string }>`
    SELECT provider_thread.provider_instance_id AS "instanceId",
      json_extract(provider_thread.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId"
    FROM orchestration_v2_projection_provider_threads AS provider_thread
    LEFT JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = provider_thread.thread_id
    WHERE json_valid(provider_thread.payload_json)
      AND json_extract(provider_thread.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
      AND NOT (
        provider_thread.thread_id IS NOT NULL
        AND provider_thread.thread_id LIKE 'import:%'
        AND thread.thread_id IS NOT NULL
        AND thread.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = provider_thread.thread_id
        )
      )
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Set(rows.map((row) => sessionKey(row.instanceId, row.nativeId)))),
  );

  /** Each project's activity when a pass last found nothing more to import there. */
  const settled = new Map<ProjectId, string>();
  const activityOf = (candidate: AgentSessionProjectCandidate) =>
    `${candidate.threadCount}:${candidate.lastActiveAt}`;

  const pass = Effect.gen(function* () {
    if (!(yield* deps.shouldRun)) return;
    const startedAt = yield* Clock.currentTimeMillis;
    // Imports reuse the last scan's transcripts, so without this one they would miss new sessions.
    const { candidates } = yield* deps.scan;
    const due = candidates.flatMap((candidate) =>
      candidate.projectId !== undefined &&
      settled.get(candidate.projectId) !== activityOf(candidate)
        ? [{ projectId: candidate.projectId, activity: activityOf(candidate) }]
        : [],
    );
    if (due.length === 0) return;
    const owned = yield* ownedSessions;
    for (const { projectId, activity } of due) {
      let waiting = false;
      const skip = (transcript: AgentSessionScanner.TranscriptRef) => {
        const nativeId = nativeSessionId(transcript);
        if (
          nativeId !== undefined &&
          owned.has(sessionKey(transcript.providerInstanceId, nativeId))
        ) {
          return true;
        }
        if (startedAt - transcript.mtimeMs >= AUTO_IMPORT_QUIET_MS) return false;
        waiting = true;
        return true;
      };
      const result = yield* deps
        .importThreads({ projectId }, { skip })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Automatic session import failed", { projectId, cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
      if (result === null) continue;
      if (result.importedCount > 0) {
        yield* Effect.logInfo("Imported agent sessions", { projectId, ...result });
      }
      // One import takes a limited batch, so a project is done only when a pass adds nothing.
      if (!waiting && result.importedCount === 0) settled.set(projectId, activity);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Automatic session import failed", { cause })),
    Effect.withSpan("AgentSessionAutoImport.pass"),
  );

  const enabled = Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      const current = yield* settings.getSettings.pipe(
        Effect.map((value) => value.autoImportAgentSessions),
        Effect.orElseSucceed(() => false),
      );
      return Stream.concat(
        Stream.succeed(current),
        Stream.map(changes, (value) => value.autoImportAgentSessions),
      );
    }),
  ).pipe(Stream.changes);

  yield* enabled.pipe(
    Stream.switchMap((on) =>
      on
        ? Stream.fromEffect(pass.pipe(Effect.repeat(Schedule.spaced(AUTO_IMPORT_INTERVAL))))
        : Stream.empty,
    ),
    Stream.runDrain,
    forkParked,
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scanner = yield* AgentSessionScanner.AgentSessionScanner;
    const importer = yield* AgentSessionImporter.AgentSessionImporter;
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* makeWith({
      scan: scanner.scan,
      importThreads: importer.importRecentAgentThreads,
      shouldRun: policy.shouldRunHostWork,
    });
  }),
);
