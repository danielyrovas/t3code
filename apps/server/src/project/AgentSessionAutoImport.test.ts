import { expect, it } from "@effect/vitest";
import type {
  AgentSessionSource,
  AgentSessionImportResult,
} from "@t3tools/contracts/agentSessions";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionAutoImport from "./AgentSessionAutoImport.ts";
import type * as AgentSessionScanner from "./AgentSessionScanner.ts";

const projectId = ProjectId.make("project-1");
const START = Date.parse("2026-12-01T00:00:00.000Z");
const HOUR = 60 * 60_000;
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const transcript = (
  filePath: string,
  mtimeMs = START - HOUR,
  source: AgentSessionSource = "claudeAgent",
): AgentSessionScanner.TranscriptRef => ({
  source,
  providerInstanceId: ProviderInstanceId.make(source),
  filePath,
  mtimeMs,
});

interface World {
  transcripts: Array<AgentSessionScanner.TranscriptRef>;
  result: AgentSessionImportResult;
  scans: number;
  /** The files each import would have read. */
  imports: Array<{ readonly projectId: ProjectId; readonly read: ReadonlyArray<string> }>;
  canRun: boolean;
}

const makeWorld = (transcripts: Array<AgentSessionScanner.TranscriptRef>): World => ({
  transcripts,
  result: { importedCount: 0, skippedCount: 0 },
  scans: 0,
  imports: [],
  canRun: true,
});

const layerTest = (world: World, autoImportAgentSessions: boolean) =>
  Layer.effectDiscard(
    AgentSessionAutoImport.makeWith({
      shouldRun: Effect.sync(() => world.canRun),
      scan: Effect.sync(() => {
        world.scans++;
        const base = {
          title: "Project",
          sources: ["claudeAgent" as const],
          threadCount: world.transcripts.length,
          lastActiveAt: isoAt(Math.max(...world.transcripts.map((entry) => entry.mtimeMs))),
        };
        return {
          candidates: [
            { ...base, path: "/known", projectId, alreadyImported: true },
            { ...base, path: "/unknown", alreadyImported: false },
          ],
          scannedAt: isoAt(START),
        };
      }),
      importThreads: (input, options) =>
        Effect.sync(() => {
          world.imports.push({
            projectId: input.projectId,
            read: world.transcripts
              .filter((entry) => !options?.skip?.(entry))
              .map((entry) => entry.filePath),
          });
          return world.result;
        }),
    }),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSettings.layerTest({ autoImportAgentSessions }),
      ),
    ),
  );

/** Runs the forked importer up to where it waits for its next pass. */
const settle = TestClock.adjust("1 millis");

const seedThread = Effect.fn(function* (input: {
  readonly threadId: string;
  readonly instanceId: string;
  readonly nativeId: string;
  readonly deleted?: boolean;
  readonly run?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-11-30T00:00:00.000Z";
  const insert = (table: string, values: Record<string, string | number | null>) =>
    Effect.gen(function* () {
      const columns = yield* sql<{ name: string; type: string; notnull: number; dflt: unknown }>`
        SELECT name, type, "notnull", dflt_value AS dflt FROM pragma_table_info(${table})
      `;
      const row = Object.fromEntries(
        columns
          .filter((column) => column.name in values || (column.notnull && column.dflt === null))
          .map((column) => [
            column.name,
            column.name in values
              ? values[column.name]
              : column.type === "INTEGER"
                ? 0
                : column.name.endsWith("_json")
                  ? "{}"
                  : at,
          ]),
      );
      yield* sql`INSERT INTO ${sql(table)} ${sql.insert(row)}`;
    });
  yield* insert("orchestration_v2_projection_threads", {
    thread_id: input.threadId,
    deleted_at: input.deleted ? at : null,
  });
  yield* insert("orchestration_v2_projection_provider_threads", {
    provider_thread_id: `provider:${input.threadId}`,
    thread_id: input.threadId,
    driver: input.instanceId,
    provider_instance_id: input.instanceId,
    payload_json: JSON.stringify({ nativeThreadRef: { nativeId: input.nativeId } }),
  });
  if (input.run) {
    yield* insert("orchestration_v2_projection_runs", {
      run_id: `run:${input.threadId}`,
      thread_id: input.threadId,
    });
  }
});

it.effect("does nothing until it is turned on, and stops when it is turned off", () => {
  const world = makeWorld([transcript(`/c/${uuid(1)}.jsonl`)]);
  return Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* settle;
    expect(world.scans).toBe(0);

    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ autoImportAgentSessions: true });
    yield* settle;
    expect(world.imports).toEqual([{ projectId, read: [`/c/${uuid(1)}.jsonl`] }]);

    yield* settings.updateSettings({ autoImportAgentSessions: false });
    yield* settle;
    yield* TestClock.adjust("1 hour");
    expect(world.scans).toBe(1);
  }).pipe(Effect.provide(layerTest(world, false)));
});

it.effect("imports on startup, then only when a project has new activity or a backlog", () => {
  const world = makeWorld([transcript(`/c/${uuid(1)}.jsonl`)]);
  world.result = { importedCount: 1, skippedCount: 0 };
  return Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* settle;
    expect(world.imports).toHaveLength(1);

    // The last pass added a thread, so there may be more than one batch.
    world.result = { importedCount: 0, skippedCount: 0 };
    yield* TestClock.adjust(AgentSessionAutoImport.AUTO_IMPORT_INTERVAL);
    expect(world.imports).toHaveLength(2);

    yield* TestClock.adjust(AgentSessionAutoImport.AUTO_IMPORT_INTERVAL);
    expect(world.scans).toBe(3);
    expect(world.imports).toHaveLength(2);

    world.transcripts.push(transcript(`/c/${uuid(2)}.jsonl`));
    yield* TestClock.adjust(AgentSessionAutoImport.AUTO_IMPORT_INTERVAL);
    expect(world.imports).toHaveLength(3);
  }).pipe(Effect.provide(layerTest(world, true)));
});

it.effect("waits for a session that is still being written", () => {
  const world = makeWorld([transcript(`/c/${uuid(1)}.jsonl`, START - 60_000)]);
  return Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* settle;
    expect(world.imports).toEqual([{ projectId, read: [] }]);
    yield* TestClock.adjust(AgentSessionAutoImport.AUTO_IMPORT_INTERVAL);
    expect(world.imports.at(-1)?.read).toEqual([`/c/${uuid(1)}.jsonl`]);
  }).pipe(Effect.provide(layerTest(world, true)));
});

it.effect("leaves the host alone when background work is paused", () => {
  const world = makeWorld([transcript(`/c/${uuid(1)}.jsonl`)]);
  world.canRun = false;
  return Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* settle;
    expect(world.scans).toBe(0);
  }).pipe(Effect.provide(layerTest(world, true)));
});

it.effect("skips sessions T3 Code owns and deleted imports, but refreshes unused imports", () => {
  const codex = (n: number, suffix = "") =>
    `/x/rollout-2026-11-30T00-00-00-${uuid(n)}${suffix}.jsonl`;
  const world = makeWorld([
    transcript(`/c/${uuid(1)}.jsonl`),
    transcript(`/c/${uuid(2)}.jsonl`),
    transcript(`/c/${uuid(3)}.jsonl`),
    transcript(`/c/${uuid(4)}.jsonl`),
    transcript(`/c/${uuid(5)}.jsonl`),
    transcript(`/c/${uuid(6)}.jsonl`),
    transcript(codex(7), START - HOUR, "codex"),
    transcript(codex(7, `_${uuid(70)}`), START - HOUR, "codex"),
    transcript("/pi/owned.jsonl", START - HOUR, "pi"),
    transcript("/pi/new.jsonl", START - HOUR, "pi"),
  ]);
  const claude = (n: number) => ({ instanceId: "claudeAgent", nativeId: uuid(n) });
  const imported = (n: number) => ({ threadId: `import:claudeAgent:${uuid(n)}`, ...claude(n) });
  return Effect.gen(function* () {
    yield* seedThread({ threadId: "native", ...claude(1) });
    yield* seedThread({ threadId: "native-deleted", ...claude(2), deleted: true });
    yield* seedThread(imported(3));
    yield* seedThread({ ...imported(4), run: true });
    yield* seedThread({ ...imported(5), deleted: true });
    yield* seedThread({ threadId: "codex", instanceId: "codex", nativeId: uuid(7) });
    yield* seedThread({ threadId: "pi", instanceId: "pi", nativeId: "/pi/owned.jsonl" });
    yield* TestClock.setTime(START);
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ autoImportAgentSessions: true });
    yield* settle;
    expect(world.imports).toEqual([
      { projectId, read: [`/c/${uuid(3)}.jsonl`, `/c/${uuid(6)}.jsonl`, "/pi/new.jsonl"] },
    ]);
  }).pipe(Effect.provide(layerTest(world, false)));
});
