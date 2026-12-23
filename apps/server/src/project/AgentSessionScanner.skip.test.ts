import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";

it.effect("recentThreads passes over the transcripts `skip` names", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scanner-skip-" });
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "claude");
    const folder = path.join(home, "projects", "workspace");
    yield* fileSystem.makeDirectory(workspace, { recursive: true });
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    yield* TestClock.setTime(now);
    for (const id of ["keep", "skip"]) {
      const file = path.join(folder, `${id}.jsonl`);
      yield* fileSystem.writeFileString(
        file,
        `${JSON.stringify({
          type: "user",
          sessionId: id,
          cwd: workspace,
          timestamp: "2026-11-30T00:00:00.000Z",
          message: { role: "user", content: `Prompt ${id}` },
        })}\n`,
      );
      yield* fileSystem.utimes(file, (now - 60_000) / 1000, (now - 60_000) / 1000);
    }
    const seen: Array<AgentSessionScanner.TranscriptRef> = [];
    const outcomes = yield* Effect.gen(function* () {
      const scanner = yield* AgentSessionScanner.AgentSessionScanner;
      return yield* scanner
        .recentThreads(workspace, [], (transcript) => {
          seen.push(transcript);
          return transcript.filePath.endsWith("skip.jsonl");
        })
        .pipe(Stream.runCollect);
    }).pipe(
      Effect.provide(
        AgentSessionScanner.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: {
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: home },
                  },
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    config: { homePath: path.join(root, "codex") },
                  },
                },
              }),
              ServerConfig.layerTest(home, { prefix: "t3-scanner-skip-config-" }),
              ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        ),
      ),
    );
    expect(
      Array.from(outcomes).map((outcome) =>
        outcome._tag === "Importable" ? outcome.source.providerSessionId : outcome._tag,
      ),
    ).toEqual(["keep"]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      source: "claudeAgent",
      providerInstanceId: "claudeAgent",
      mtimeMs: now - 60_000,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
