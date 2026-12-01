import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GitHubNotificationsSnapshot } from "@t3tools/contracts/githubNotifications";
import { BellIcon } from "lucide-react";
import { useState } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { hasNotificationProblem, unreadCountLabel } from "./inbox.logic";
import { useAppInboxActions } from "./inboxActions";
import { NotificationInbox } from "./NotificationInbox";
import { refreshGitHubNotifications, useGitHubNotifications } from "./state";

/** The sidebar footer's GitHub notifications item; hidden while the primary server has them off. */
export function NotificationBell({ hidden }: { readonly hidden: boolean }) {
  const { environmentId, snapshot, canWrite } = useGitHubNotifications();
  if (environmentId === null) return null;
  return (
    <>
      {hidden ? null : (
        <NotificationBellItem
          environmentId={environmentId}
          snapshot={snapshot}
          canWrite={canWrite}
        />
      )}
    </>
  );
}

function NotificationBellItem({
  environmentId,
  snapshot,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: GitHubNotificationsSnapshot | null;
  readonly canWrite: boolean;
}) {
  const [open, setOpen] = useState(false);
  const actions = useAppInboxActions(environmentId, () => setOpen(false));
  const count = unreadCountLabel(snapshot);
  const problem = hasNotificationProblem(snapshot);
  const label = count === null ? "Notifications" : `Notifications (${count})`;
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Opening the inbox asks for fresh notifications; the server floors this at 10 seconds.
          if (next) refreshGitHubNotifications(environmentId);
        }}
      >
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  aria-label={label}
                  data-github-notification-bell=""
                  size="icon"
                  className="relative overflow-visible"
                >
                  <BellIcon />
                  {count !== null ? (
                    <span className="pointer-events-none absolute top-0 right-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-4xs font-semibold leading-none text-primary-foreground tabular-nums">
                      {count}
                    </span>
                  ) : problem ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-muted-foreground"
                    />
                  ) : null}
                </SidebarMenuButton>
              }
            />
          }
          label={label}
        />
        <PopoverPopup side="right" align="end" width="lg" padding="none" sideOffset={8}>
          {open ? (
            <NotificationInbox snapshot={snapshot} canWrite={canWrite} actions={actions} />
          ) : null}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
