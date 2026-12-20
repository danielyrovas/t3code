import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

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
