import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  GitHubNotificationTrayInbox,
  GitHubNotificationTrayPopupRequest,
  type GitHubNotificationTrayAction,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  GITHUB_NOTIFICATION_TRAY_ACTION_CHANNEL,
  GITHUB_NOTIFICATION_TRAY_POPUP_INBOX_CHANNEL,
  GITHUB_NOTIFICATION_TRAY_POPUP_REQUEST_CHANNEL,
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
    /** What the inbox popup shows. */
    inbox: GitHubNotificationTrayInbox,
  }),
);

const decodePopupRequest = Schema.decodeUnknownSync(GitHubNotificationTrayPopupRequest);

/** Sizes in CSS pixels, before the page's zoom. */
const POPUP_WIDTH = 384;
const POPUP_MIN_HEIGHT = 120;
const POPUP_DEFAULT_HEIGHT = 420;
const POPUP_GAP = 4;
const POPUP_EDGE = 8;
/** A tray click that lands this soon after the popup hid on blur is the click that hid it. */
const REOPEN_GUARD_MS = 250;

/**
 * One tray item for the window that delivers GitHub notifications. It goes away when that window
 * does; the next leader window sets it again. Clicking it opens the inbox in a popup under the
 * icon (macOS and Windows); Linux keeps the menu, since its trays may not report clicks.
 */
export const installGitHubTray = Effect.fn("desktop.ipc.installGitHubTray")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const platform = yield* HostProcess.Platform;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);
  const reveal = () =>
    runFork(
      electronWindow.main.pipe(
        Effect.flatMap((window) =>
          Option.isSome(window) ? electronWindow.reveal(window.value) : Effect.void,
        ),
      ),
    );

  let tray: Electron.Tray | null = null;
  let ownerId: number | null = null;
  let popup: Electron.BrowserWindow | null = null;
  let popupHeight = POPUP_DEFAULT_HEIGHT;
  let popupHiddenAt = 0;
  let popupAnchor: Electron.Rectangle | null = null;
  let inbox: GitHubNotificationTrayInbox | null = null;

  const livePopup = () => (popup !== null && !popup.isDestroyed() ? popup : null);
  const destroyPopup = () => {
    livePopup()?.destroy();
    popup = null;
  };
  const destroy = () => {
    destroyPopup();
    tray?.destroy();
    tray = null;
    ownerId = null;
    inbox = null;
  };
  const sendAction = (action: GitHubNotificationTrayAction) => {
    const owner = ownerId === null ? undefined : Electron.webContents.fromId(ownerId);
    if (owner && !owner.isDestroyed()) owner.send(GITHUB_NOTIFICATION_TRAY_ACTION_CHANNEL, action);
  };
  const menu = () =>
    Electron.Menu.buildFromTemplate([
      { label: "Open T3 Code", click: reveal },
      { label: "Mark all as read", click: () => sendAction({ kind: "mark-all-read" }) },
    ]);

  const sendInbox = () => {
    const window = livePopup();
    if (window !== null && inbox !== null) {
      window.webContents.send(GITHUB_NOTIFICATION_TRAY_POPUP_INBOX_CHANNEL, inbox);
    }
  };

  /**
   * Under the icon when the tray is at the top of the screen, above it when at the bottom. With a
   * menu bar on each display, macOS moves the one status item between them, so the icon's bounds
   * can be on another display than the click; the cursor's display wins then.
   */
  const placePopup = () => {
    const window = livePopup();
    if (window === null || tray === null || tray.isDestroyed()) return;
    const cursor = Electron.screen.getCursorScreenPoint();
    const display = Electron.screen.getDisplayNearestPoint(cursor);
    let anchor = popupAnchor ?? tray.getBounds();
    if (
      (anchor.width === 0 && anchor.height === 0) ||
      Electron.screen.getDisplayMatching(anchor).id !== display.id
    ) {
      anchor = { x: cursor.x, y: cursor.y, width: 0, height: 0 };
    }
    const area = display.workArea;
    // The page shares the app's zoom and sizes itself in CSS pixels; the window is in points.
    const zoom = window.webContents.getZoomFactor();
    const width = Math.round(POPUP_WIDTH * zoom);
    const height = Math.round(
      Math.min(Math.max(popupHeight, POPUP_MIN_HEIGHT) * zoom, area.height - 2 * POPUP_EDGE),
    );
    const x = Math.round(
      Math.min(
        Math.max(anchor.x + anchor.width / 2 - width / 2, area.x + POPUP_EDGE),
        area.x + area.width - width - POPUP_EDGE,
      ),
    );
    const below = anchor.y + anchor.height / 2 < area.y + area.height / 2;
    const y = below
      ? Math.max(anchor.y + anchor.height, area.y) + POPUP_GAP
      : Math.min(anchor.y, area.y + area.height) - height - POPUP_GAP;
    window.setBounds({ x, y: Math.round(y), width, height });
  };

  const hidePopup = () => {
    const window = livePopup();
    if (window === null || !window.isVisible()) return;
    window.hide();
    popupHiddenAt = performance.now();
  };

  const createPopup = () => {
    // Auxiliary, so it never stands in for the main window.
    const window = runSync(
      electronWindow.create(
        {
          width: POPUP_WIDTH,
          height: popupHeight,
          show: false,
          frame: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          // A non-activating panel, so opening it does not bring the main window forward.
          ...(platform === "darwin" ? { type: "panel" } : {}),
          webPreferences: {
            preload: environment.preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
        { auxiliary: true },
      ),
    );
    // Without skipTransformProcessType, Electron hides the dock icon to float over full screen
    // apps, which deactivates the app and hands focus to some other window.
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    window.on("blur", () => {
      if (!window.webContents.isDevToolsOpened()) hidePopup();
    });
    window.webContents.on("did-finish-load", sendInbox);
    // Links never navigate the popup; the inbox asks the main process to open them instead.
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    void window.loadURL(
      `${getDesktopUrl(environment.isDevelopment)}github-notifications-tray.html`,
    );
    return window;
  };

  const showPopup = () => {
    const window = livePopup() ?? (popup = createPopup());
    sendInbox();
    placePopup();
    // Opening the inbox asks for fresh notifications; the server floors this at 10 seconds.
    sendAction({ kind: "refresh" });
    const show = () => {
      if (window.isDestroyed()) return;
      window.show();
      window.focus();
    };
    if (window.webContents.isLoading()) window.once("ready-to-show", show);
    else show();
  };

  const togglePopup = (_event: Electron.KeyboardEvent, bounds: Electron.Rectangle) => {
    if (livePopup()?.isVisible()) return hidePopup();
    if (performance.now() - popupHiddenAt < REOPEN_GUARD_MS) return;
    popupAnchor = bounds;
    showPopup();
  };

  const handlePopupRequest = (request: GitHubNotificationTrayPopupRequest) => {
    switch (request.kind) {
      case "close":
        return hidePopup();
      case "resize":
        popupHeight = request.height;
        return placePopup();
      case "open-external": {
        const url = new URL(request.url);
        if (url.protocol === "https:") void Electron.shell.openExternal(url.href);
        return hidePopup();
      }
      // The popup never takes focus, so the page's own clipboard may refuse to write.
      case "copy":
        return Electron.clipboard.writeText(request.text);
      case "open":
        hidePopup();
        reveal();
        return sendAction(request);
      default:
        return sendAction(request);
    }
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
        // Linux shows the menu on click and may never send click events.
        if (platform === "linux") {
          tray.on("click", reveal);
          tray.setContextMenu(menu());
        } else {
          tray.on("click", togglePopup);
          tray.on("right-click", () => {
            hidePopup();
            tray?.popUpContextMenu(menu());
          });
        }
      } else {
        tray.setImage(image);
      }
      if (platform === "darwin") tray.setTitle(state.title, { fontType: "monospacedDigit" });
      tray.setToolTip(state.tooltip);
      inbox = state.inbox;
      sendInbox();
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

  // The desktop IPC guard trusts only the main window; this channel trusts only the popup.
  Electron.ipcMain.handle(GITHUB_NOTIFICATION_TRAY_POPUP_REQUEST_CHANNEL, (event, raw) => {
    const window = livePopup();
    if (
      window === null ||
      event.sender.id !== window.webContents.id ||
      // Only the page itself, never a frame inside it.
      event.senderFrame?.parent !== null
    ) {
      throw new Error("Untrusted sender");
    }
    handlePopupRequest(decodePopupRequest(raw));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Electron.ipcMain.removeHandler(GITHUB_NOTIFICATION_TRAY_POPUP_REQUEST_CHANNEL);
      destroy();
    }),
  );
});
