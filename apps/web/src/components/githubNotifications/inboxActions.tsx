import type { EnvironmentId, GitHubNotificationTrayAction } from "@t3tools/contracts";

type TrayOpenRequest = Extract<GitHubNotificationTrayAction, { kind: "open" }>;
import { useEffect, useEffectEvent, type MouseEvent } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import type { InboxActions } from "./NotificationInbox";
import { useOpenGitHubNotification, useOpenGitHubNotificationLink } from "./openNotification";
import {
  refreshGitHubNotifications,
  runGitHubNotificationAction,
  runGitHubNotificationsMarkAllRead,
} from "./state";

/** The inbox's actions, run in this window against the primary environment. */
export function useAppInboxActions(
  environmentId: EnvironmentId,
  onClose: () => void,
): InboxActions {
  const openNotification = useOpenGitHubNotification(environmentId);
  const openOnGitHub = useOpenGitHubNotificationLink();
  return {
    open: (event, item) => {
      onClose();
      void openNotification(event, item).catch((error: unknown) => console.error(error));
    },
    openOnGitHub: (url) => void openOnGitHub(url).catch(() => undefined),
    copy: (text) => void writeTextToClipboard(text).catch(() => undefined),
    act: (threadId, action) => void runGitHubNotificationAction(environmentId, threadId, action),
    markAllRead: (repository) => void runGitHubNotificationsMarkAllRead(environmentId, repository),
    refresh: () => refreshGitHubNotifications(environmentId),
  };
}

/**
 * Opens notifications picked in the desktop tray popup. The desktop host sends them only to the
 * window that delivers notifications; opening needs this window's router, so it runs here.
 */
export function TrayOpenRequests({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const openNotification = useOpenGitHubNotification(environmentId);
  const onOpen = useEffectEvent((request: TrayOpenRequest) => {
    const event = {
      metaKey: request.metaKey,
      ctrlKey: request.ctrlKey,
      button: request.button,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    } as unknown as MouseEvent<HTMLElement>;
    void openNotification(event, request.item).catch((error: unknown) => console.error(error));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- desktop bridge listener for tray requests
  useEffect(
    () =>
      window.desktopBridge?.onGitHubNotificationTrayAction?.((action) => {
        if (action.kind === "open") onOpen(action);
      }),
    [],
  );
  return null;
}
