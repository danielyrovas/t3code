/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import type {
  GitHubNotificationItem,
  GitHubNotificationsSnapshot,
  GitHubNotificationTrayAction,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  DELIVERY_WATERMARK_KEY,
  DeliveryWatermark,
  DESKTOP_NOTIFICATIONS_KEY,
  MAX_INDIVIDUAL_NOTIFICATIONS,
  selectNewNotifications,
  TRAY_KEY,
} from "./desktopDelivery.logic";
import { unreadCountLabel } from "./inbox.logic";
import {
  githubNotificationsActionCommand,
  githubNotificationsEnvironmentIdAtom,
  githubNotificationsSnapshotAtom,
  openNotificationUrl,
  refreshGitHubNotifications,
  runGitHubNotificationAction,
  runGitHubNotificationsMarkAllRead,
} from "./state";

const LEADER_LOCK = "t3code:github-notifications:leader";
const DEFAULT_DESKTOP_NOTIFICATIONS = true;
const DEFAULT_TRAY = false;

/** This device's preferences: desktop notifications (on by default) and the tray count (off). */
export function useGitHubDeliveryPrefs() {
  const [desktopNotifications, setDesktopNotifications] = useLocalStorage(
    DESKTOP_NOTIFICATIONS_KEY,
    DEFAULT_DESKTOP_NOTIFICATIONS,
    Schema.Boolean,
  );
  const [tray, setTray] = useLocalStorage(TRAY_KEY, DEFAULT_TRAY, Schema.Boolean);
  return { desktopNotifications, setDesktopNotifications, tray, setTray };
}

const readPref = (key: string, fallback: boolean) =>
  getLocalStorageItem(key, Schema.Boolean) ?? fallback;

// Octicons' mark-github (MIT), in its 16-unit viewBox.
const GITHUB_MARK_PATH =
  "M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z";

/** A 32 px (16 pt at 2x) GitHub mark. macOS tints it as a template; elsewhere it carries the count. */
function drawTrayImage(macOS: boolean, count: string | null): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.save();
  context.translate(3, 3);
  context.scale(26 / 16, 26 / 16);
  context.fillStyle = macOS ? "#000000" : "#d4d4d4";
  context.fill(new Path2D(GITHUB_MARK_PATH));
  context.restore();
  if (!macOS && count !== null) {
    context.fillStyle = "#e5484d";
    context.beginPath();
    context.arc(22, 10, 10, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = "white";
    context.font = `600 ${count.length > 2 ? 9 : 13}px "Segoe UI", sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(count, 22, 11);
  }
  return canvas.toDataURL("image/png");
}

function updateTray(snapshot: GitHubNotificationsSnapshot | null) {
  const bridge = window.desktopBridge;
  if (!bridge?.setGitHubNotificationTray) return;
  if (snapshot === null || !readPref(TRAY_KEY, DEFAULT_TRAY)) {
    void bridge.setGitHubNotificationTray(null).catch(() => undefined);
    return;
  }
  const macOS = bridge.getClientPlatform() === "darwin";
  const count = unreadCountLabel(snapshot);
  const image = drawTrayImage(macOS, count);
  if (image === null) return;
  void bridge
    .setGitHubNotificationTray({
      title: count ?? "",
      tooltip:
        count === null ? "No unread GitHub notifications" : `${count} unread GitHub notifications`,
      image,
      inbox: { snapshot, canWrite: canWriteNotifications() },
    })
    .catch(() => undefined);
}

function canWriteNotifications(): boolean {
  const environmentId = appAtomRegistry.get(githubNotificationsEnvironmentIdAtom);
  return (
    environmentId !== null &&
    appAtomRegistry.get(githubNotificationsActionCommand.permissionAtom(environmentId))
  );
}

/** Tray menu and popup requests; opening a notification is left to `TrayOpenRequests`. */
function runTrayAction(action: GitHubNotificationTrayAction) {
  const environmentId = appAtomRegistry.get(githubNotificationsEnvironmentIdAtom);
  if (environmentId === null) return;
  switch (action.kind) {
    case "mark-all-read":
      void runGitHubNotificationsMarkAllRead(environmentId, action.repository);
      return;
    case "thread":
      void runGitHubNotificationAction(environmentId, action.threadId, action.action);
      return;
    case "refresh":
      refreshGitHubNotifications(environmentId);
      return;
    case "open":
      return;
  }
}

function showNotification(title: string, body: string, onClick: () => void) {
  try {
    const notification = new Notification(title, { body, silent: false });
    notification.addEventListener("click", () => {
      notification.close();
      onClick();
    });
  } catch {
    // Some browsers expose Notification but refuse to show one.
  }
}

function announce(items: ReadonlyArray<GitHubNotificationItem>) {
  if (
    items.length === 0 ||
    !readPref(DESKTOP_NOTIFICATIONS_KEY, DEFAULT_DESKTOP_NOTIFICATIONS) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  ) {
    return;
  }
  const environmentId = appAtomRegistry.get(githubNotificationsEnvironmentIdAtom);
  if (items.length > MAX_INDIVIDUAL_NOTIFICATIONS) {
    showNotification(
      `${items.length} new GitHub notifications`,
      [...new Set(items.map((item) => item.repository))].join(", "),
      () => {
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
      },
    );
    return;
  }
  for (const item of items) {
    showNotification(item.repository, item.title, () => {
      openNotificationUrl(item.htmlUrl);
      if (environmentId !== null) void runGitHubNotificationAction(environmentId, item.id, "read");
    });
  }
}

/**
 * Desktop notifications and the tray count for GitHub notifications. Every window runs this, but
 * only the one holding the leader lock delivers, so several windows announce each thread once.
 */
export function startGitHubNotificationDelivery(): () => void {
  let leader = false;
  let stopped = false;
  let releaseLeader: (() => void) | undefined;
  let current: GitHubNotificationsSnapshot | null = null;

  const deliver = () => {
    if (!leader || stopped) return;
    updateTray(current);
    if (current === null || current.status !== "ok") return;
    const watermark = getLocalStorageItem(DELIVERY_WATERMARK_KEY, DeliveryWatermark);
    const result = selectNewNotifications(current.items, watermark);
    setLocalStorageItem(DELIVERY_WATERMARK_KEY, result.watermark, DeliveryWatermark);
    announce(result.deliver);
  };

  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) {
    leader = true;
  } else {
    void locks
      .request(
        LEADER_LOCK,
        () =>
          new Promise<void>((resolve) => {
            if (stopped) return resolve();
            leader = true;
            releaseLeader = resolve;
            deliver();
          }),
      )
      .catch(() => undefined);
  }

  const stopSnapshots = appAtomRegistry.subscribe(
    githubNotificationsSnapshotAtom,
    (snapshot) => {
      current = snapshot;
      deliver();
    },
    { immediate: true },
  );
  const stopTrayPref = subscribeLocalStorageKey(TRAY_KEY, () => {
    if (leader) updateTray(current);
  });
  const stopTrayActions = window.desktopBridge?.onGitHubNotificationTrayAction?.(runTrayAction);

  return () => {
    stopped = true;
    stopSnapshots();
    stopTrayPref();
    stopTrayActions?.();
    if (leader) void window.desktopBridge?.setGitHubNotificationTray?.(null).catch(() => undefined);
    leader = false;
    releaseLeader?.();
  };
}
