import type { GitHubNotificationItem, GitHubNotificationsSnapshot } from "@t3tools/contracts/githubNotifications";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  setLocalStorageItem,
  useLocalStorage,
} from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  DELIVERY_WATERMARK_KEY,
  DeliveryWatermark,
  DESKTOP_NOTIFICATIONS_KEY,
  MAX_INDIVIDUAL_NOTIFICATIONS,
  selectNewNotifications,
} from "./desktopDelivery.logic";
import {
  githubNotificationsEnvironmentIdAtom,
  githubNotificationsSnapshotAtom,
  openNotificationUrl,
  runGitHubNotificationAction,
} from "./state";

const LEADER_LOCK = "t3code:github-notifications:leader";
const DEFAULT_DESKTOP_NOTIFICATIONS = true;

/** This device's preferences: desktop notifications (on by default). */
export function useGitHubDeliveryPrefs() {
  const [desktopNotifications, setDesktopNotifications] = useLocalStorage(
    DESKTOP_NOTIFICATIONS_KEY,
    DEFAULT_DESKTOP_NOTIFICATIONS,
    Schema.Boolean,
  );
  return { desktopNotifications, setDesktopNotifications };
}

const readPref = (key: string, fallback: boolean) =>
  getLocalStorageItem(key, Schema.Boolean) ?? fallback;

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
 * Desktop notifications for GitHub notifications. Every window runs this, but
 * only the one holding the leader lock delivers, so several windows announce each thread once.
 */
export function startGitHubNotificationDelivery(): () => void {
  let leader = false;
  let stopped = false;
  let releaseLeader: (() => void) | undefined;
  let current: GitHubNotificationsSnapshot | null = null;

  const deliver = () => {
    if (!leader || stopped) return;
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

  return () => {
    stopped = true;
    stopSnapshots();
    leader = false;
    releaseLeader?.();
  };
}
