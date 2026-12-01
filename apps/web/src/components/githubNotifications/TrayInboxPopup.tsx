import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useState } from "react";

import { Popover, PopoverPopup } from "../ui/popover";
import { useAppInboxActions } from "./inboxActions";
import { NotificationInbox } from "./NotificationInbox";
import { refreshGitHubNotifications, useGitHubNotifications } from "./state";

const CORNER_INSET = 8;

/** The sidebar bell, or the window's bottom left corner while the bell is not on screen. */
function inboxAnchor() {
  const bell = document.querySelector("[data-github-notification-bell]");
  if (bell !== null && bell.closest("[inert]") === null) return bell;
  return {
    getBoundingClientRect: () => new DOMRect(CORNER_INSET, window.innerHeight - CORNER_INSET, 0, 0),
  };
}

/**
 * The inbox a click on the desktop tray item opens. Apart from the sidebar bell's own popover,
 * since the bell may be hidden, collapsed with the sidebar, or absent from the current page.
 */
export function TrayInboxPopup() {
  const { environmentId } = useGitHubNotifications();
  return environmentId === null ? null : <TrayInbox environmentId={environmentId} />;
}

function TrayInbox({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { snapshot, canWrite } = useGitHubNotifications();
  const [open, setOpen] = useState(false);
  const actions = useAppInboxActions(environmentId, () => setOpen(false));
  const onTrayClick = useEffectEvent(() => {
    setOpen(true);
    // Opening the inbox asks for fresh notifications; the server floors this at 10 seconds.
    refreshGitHubNotifications(environmentId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- desktop bridge listener for tray clicks
  useEffect(() => window.desktopBridge?.onGitHubNotificationTrayClick?.(() => onTrayClick()), []);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverPopup
        anchor={inboxAnchor}
        side="right"
        align="end"
        width="lg"
        padding="none"
        sideOffset={8}
      >
        {open ? (
          <NotificationInbox snapshot={snapshot} canWrite={canWrite} actions={actions} />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
