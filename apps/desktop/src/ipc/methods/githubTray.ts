import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  GITHUB_NOTIFICATION_TRAY_CLICK_CHANNEL,
  SET_GITHUB_NOTIFICATION_TRAY_CHANNEL,
} from "../githubTrayChannels.ts";

const TrayState = Schema.NullOr(
  Schema.Struct({
    /** Menu-bar text beside the icon on macOS, such as the unread count. */
    title: Schema.String.check(Schema.isMaxLength(8)),
    tooltip: Schema.String.check(Schema.isMaxLength(128)),
    /** A 32 px PNG drawn at 2x; macOS shows it as a template image. */
    image: Schema.String.check(
      Schema.isMaxLength(32_768),
      Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
    ),
  }),
);

/**
 * One tray item for the window that delivers GitHub notifications. It goes away when that window
 * does; the next leader window sets it again. Clicking it focuses that window, which opens its
 * inbox.
 */
export const installGitHubTray = Effect.fn("desktop.ipc.installGitHubTray")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const platform = yield* HostProcess.Platform;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  let tray: Electron.Tray | null = null;
  let ownerId: number | null = null;

  const destroy = () => {
    tray?.destroy();
    tray = null;
    ownerId = null;
  };

  const openInbox = () => {
    const owner = ownerId === null ? undefined : Electron.webContents.fromId(ownerId);
    if (!owner || owner.isDestroyed()) return;
    const window = Electron.BrowserWindow.fromWebContents(owner);
    if (window !== null) runFork(electronWindow.reveal(window));
    owner.send(GITHUB_NOTIFICATION_TRAY_CLICK_CHANNEL);
  };

  const apply = (state: typeof TrayState.Type, senderId: number | undefined) => {
    try {
      if (state === null) {
        if (senderId === undefined || senderId === ownerId) destroy();
        return;
      }
      const image = Electron.nativeImage.createEmpty();
      image.addRepresentation({ scaleFactor: 2, dataURL: state.image });
      if (platform === "darwin") image.setTemplateImage(true);
      if (tray === null || tray.isDestroyed()) {
        tray = new Electron.Tray(image);
        tray.on("click", openInbox);
      } else {
        tray.setImage(image);
      }
      if (platform === "darwin") tray.setTitle(state.title, { fontType: "monospacedDigit" });
      tray.setToolTip(state.tooltip);
      if (senderId !== undefined && senderId !== ownerId) {
        ownerId = senderId;
        const owner = Electron.webContents.fromId(senderId);
        owner?.once("destroyed", () => {
          if (ownerId === senderId) destroy();
        });
      }
    } catch (error) {
      runFork(Effect.logWarning("Could not update the GitHub notifications tray", error));
    }
  };

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SET_GITHUB_NOTIFICATION_TRAY_CHANNEL,
      payload: TrayState,
      result: Schema.Void,
      handler: (state, event) => Effect.sync(() => apply(state, event?.sender.id)),
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(destroy));
});
