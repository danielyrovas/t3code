// oxlint-disable effecttsgo/node-builtin-import -- a fake Neovim on a unix socket and real scripts.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import * as ExternalLauncher from "../process/externalLauncher.ts";
import {
  decodeMsgpackValue,
  defaultNeovimSocketDir,
  encodeMsgpackValue,
  homePrefix,
  launchNeovimEditor,
} from "./neovim.ts";

const windows = HostProcess.Platform.defaultValue() === "win32";
let root: string;
let log: string;

beforeEach(async () => {
  root = await NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-nvt-")));
  log = NodePath.join(root, "log");
  for (const name of ["herdr-nvim", "rex-nvim", "cursor"]) {
    await NodeFSP.writeFile(
      NodePath.join(root, name),
      `#!/bin/sh\necho "${name} $T3_NEOVIM_TERMINAL $*" >> '${log}'\n`,
      { mode: 0o755 },
    );
  }
  vi.stubEnv("PATH", `${root}:/usr/bin:/bin`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await NodeFSP.rm(root, { recursive: true, force: true });
});

const readLog = () => NodeFSP.readFile(log, "utf8").catch(() => "");

/** A Neovim that `<terminal>-nvim` started; counts its RPC opens. */
const fakeNeovim = (terminal: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const neovim = { opens: 0, server: NodeNet.createServer() };
      neovim.server.on("connection", (connection) => {
        connection.on("data", (chunk) => {
          const [, msgid, , [lua]] = decodeMsgpackValue(chunk).value as [
            number,
            number,
            string,
            [string, unknown[]],
          ];
          const isCwd = lua.includes("getcwd");
          if (!isCwd) neovim.opens += 1;
          connection.write(encodeMsgpackValue([1, msgid, null, isCwd ? root : true]));
        });
      });
      const socketDir = defaultNeovimSocketDir("linux")!;
      await NodeFSP.mkdir(socketDir, { recursive: true, mode: 0o700 });
      const socket = NodePath.join(socketDir, `${homePrefix(root)}${terminal}-test.sock`);
      await new Promise<void>((resolve) => neovim.server.listen(socket, resolve));
      return neovim;
    }),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

const open = (terminal: "herdr" | "rex") =>
  launchNeovimEditor(
    { editor: "neovim", cwd: NodePath.join(root, "a.ts"), position: { line: 3 } },
    { baseDir: root, terminal },
  );

for (const terminal of ["herdr", "rex"] as const) {
  it.effect.skipIf(windows)(`opens through ${terminal}-nvim`, () =>
    Effect.gen(function* () {
      const neovim = yield* fakeNeovim(terminal);
      yield* open(terminal);
      expect(neovim.opens).toBe(0);
      expect(yield* Effect.promise(readLog)).toBe(`${terminal}-nvim  ${root}/a.ts:3\n`);
    }).pipe(Effect.scoped),
  );
}

it.effect.skipIf(windows)("opens over RPC in a Neovim of the other terminal", () =>
  Effect.gen(function* () {
    const neovim = yield* fakeNeovim("herdr");
    yield* open("rex");
    expect(neovim.opens).toBe(1);
    expect(yield* Effect.promise(readLog)).toBe("");
  }).pipe(Effect.scoped),
);

it.effect.skipIf(windows)("gives editor commands the terminal", () =>
  Effect.gen(function* () {
    const launcher = yield* ExternalLauncher.ExternalLauncher;
    yield* launcher.launchEditor({ editor: "cursor", cwd: root }, "rex");
    yield* Effect.promise(() =>
      vi.waitFor(async () => expect(await readLog()).toMatch(/^cursor rex /m), 5000),
    );
  }).pipe(
    Effect.provide(
      ExternalLauncher.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(Layer.succeed(ExternalLauncher.WindowsNativeProbes, null)),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.sync(() =>
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { PATH: `${root}:/usr/bin:/bin` } }),
              ),
            ),
          ),
        ),
      ),
    ),
  ),
);
