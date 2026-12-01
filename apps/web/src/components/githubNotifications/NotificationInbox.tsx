/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import type {
  GitHubNotificationAction,
  GitHubNotificationItem,
  GitHubNotificationsSnapshot,
} from "@t3tools/contracts";
import {
  BellOffIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  HashIcon,
  LayersIcon,
  LinkIcon,
  MailOpenIcon,
} from "lucide-react";
import { createContext, use, useState, type MouseEvent, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Toggle } from "../ui/toggle";
import {
  DEFAULT_INBOX_VIEW_PREFS,
  filterNotifications,
  groupByRepository,
  INBOX_VIEW_PREFS_KEY,
  InboxViewPrefs,
  type NotificationTypeFilter,
} from "./inbox.logic";
import { ActorAvatar, githubAvatarUrl, SubjectIcon, SubjectPills } from "./notificationSubject";

/**
 * What the inbox does when used: the sidebar bell runs these in its own window, the desktop tray
 * popup forwards them to the window that delivers notifications.
 */
export interface InboxActions {
  /** Opens a notification where it belongs and closes the inbox. */
  readonly open: (event: MouseEvent<HTMLElement>, item: GitHubNotificationItem) => void;
  readonly openOnGitHub: (url: string) => void;
  readonly copy: (text: string) => void;
  readonly act: (threadId: string, action: GitHubNotificationAction) => void;
  readonly markAllRead: (repository?: string) => void;
  readonly refresh: () => void;
}

const InboxActionsContext = createContext<InboxActions | null>(null);

function useInboxActions(): InboxActions {
  const actions = use(InboxActionsContext);
  if (actions === null) throw new Error("NotificationInbox actions are missing");
  return actions;
}

function notificationTypeLabel(type: string): string {
  switch (type) {
    case "PullRequest":
      return "PR";
    case "Issue":
      return "Issue";
    case "Release":
      return "Release";
    case "Discussion":
      return "Discussion";
    case "CheckSuite":
    case "WorkflowRun":
      return "CI";
    case "Commit":
      return "Commit";
    default:
      return type.replace(/([a-z])([A-Z])/g, "$1 $2");
  }
}

function notificationReasonLabel(reason: string): string {
  switch (reason) {
    case "approval_requested":
      return "Approval requested";
    case "assign":
      return "Assigned";
    case "author":
      return "Authored";
    case "comment":
      return "Commented";
    case "ci_activity":
      return "CI activity";
    case "invitation":
      return "Invited";
    case "mention":
      return "Mentioned";
    case "team_mention":
      return "Team mentioned";
    case "review_requested":
      return "Review requested";
    case "state_change":
      return "State changed";
    case "subscribed":
      return "Watching";
    case "manual":
      return "Subscribed";
    case "security_alert":
      return "Security alert";
    default: {
      const words = reason.replace(/_/g, " ");
      return words.charAt(0).toUpperCase() + words.slice(1);
    }
  }
}

function RelativeTime({ iso }: { readonly iso: string }) {
  const state = useRelativeTimeState(iso);
  if (state.status !== "relative") return null;
  return (
    <SharedTooltipTrigger
      render={<span className="shrink-0" />}
      label={new Date(iso).toLocaleString()}
    >
      {state.label}
    </SharedTooltipTrigger>
  );
}

function UpdatedAgo({ at }: { readonly at: number }) {
  const state = useRelativeTimeState(new Date(at).toISOString());
  return state.status === "relative" ? <span>{state.label}</span> : null;
}

function RowAction({
  label,
  onClick,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button size="icon-xs" variant="ghost-muted" aria-label={label} onClick={onClick}>
          {children}
        </Button>
      }
      label={label}
    />
  );
}

/** Copies `text`, showing a tick for a moment after. */
function CopyAction({
  label,
  text,
  children,
}: {
  readonly label: string;
  readonly text: string;
  readonly children: ReactNode;
}) {
  const actions = useInboxActions();
  const [copied, setCopied] = useState(false);
  return (
    <RowAction
      label={label}
      onClick={() => {
        actions.copy(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1_500);
      }}
    >
      {copied ? <CheckIcon className="text-success-foreground" /> : children}
    </RowAction>
  );
}

function OwnerAvatar({ url }: { readonly url: string | null }) {
  if (!url) return null;
  return (
    <img
      src={githubAvatarUrl(url, 32)}
      alt=""
      className="size-4 shrink-0 rounded-sm"
      loading="lazy"
    />
  );
}

function NotificationRow({
  item,
  showRepository,
  canWrite,
}: {
  readonly item: GitHubNotificationItem;
  readonly showRepository: boolean;
  readonly canWrite: boolean;
}) {
  const actions = useInboxActions();
  const open = (event: MouseEvent<HTMLElement>) => {
    actions.open(event, item);
    if (canWrite) actions.act(item.id, "read");
  };
  return (
    <li className="group/row relative cursor-pointer rounded-md hover:bg-accent focus-within:bg-accent">
      <button
        type="button"
        className="flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={open}
        onAuxClick={(event) => {
          if (event.button === 1) open(event);
        }}
      >
        <SubjectIcon item={item} typeLabel={notificationTypeLabel(item.type)} className="mt-0.5" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          {showRepository ? (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <OwnerAvatar url={item.ownerAvatarUrl} />
              <span className="truncate">{item.repository}</span>
            </span>
          ) : null}
          <span className="flex min-w-0 items-start gap-2">
            <span className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug break-words text-foreground">
              {item.title}
            </span>
            {item.number === null ? null : (
              <span className="shrink-0 pt-px text-xs text-muted-foreground tabular-nums">
                #{item.number}
              </span>
            )}
          </span>
          {item.subject?.excerpt ? (
            <span className="line-clamp-3 text-xs leading-snug break-words text-muted-foreground">
              {item.subject.excerpt}
            </span>
          ) : null}
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <ActorAvatar subject={item.subject} />
            <span className="min-w-0 truncate">{notificationReasonLabel(item.reason)}</span>
            <RelativeTime iso={item.updatedAt} />
            <SubjectPills subject={item.subject} onOpenUrl={actions.openOnGitHub} />
          </span>
        </span>
      </button>
      <span className="pointer-events-none absolute top-1.5 right-1.5 flex flex-col items-end opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100">
        {canWrite ? (
          <span className="flex items-center rounded-md bg-accent">
            <RowAction label="Open on GitHub" onClick={() => actions.openOnGitHub(item.htmlUrl)}>
              <ExternalLinkIcon />
            </RowAction>
            <RowAction label="Mark as read" onClick={() => actions.act(item.id, "read")}>
              <MailOpenIcon />
            </RowAction>
            <RowAction label="Mark as done" onClick={() => actions.act(item.id, "done")}>
              <CheckIcon />
            </RowAction>
            <RowAction label="Unsubscribe" onClick={() => actions.act(item.id, "mute")}>
              <BellOffIcon />
            </RowAction>
          </span>
        ) : null}
        <span className="flex items-center rounded-md bg-accent">
          {item.number === null ? null : (
            <CopyAction label={`Copy #${item.number}`} text={`#${item.number}`}>
              <HashIcon />
            </CopyAction>
          )}
          <CopyAction label="Copy link" text={item.htmlUrl.split("#")[0] ?? item.htmlUrl}>
            <LinkIcon />
          </CopyAction>
        </span>
      </span>
    </li>
  );
}

function MarkRepositoryReadButton({ repository }: { readonly repository: string }) {
  const actions = useInboxActions();
  const label = `Mark ${repository} as read`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={() => actions.markAllRead(repository)}
        >
          <CheckIcon />
        </Button>
      }
      label={label}
    />
  );
}

function InboxBody({
  snapshot,
  prefs,
  canWrite,
}: {
  readonly snapshot: GitHubNotificationsSnapshot | null;
  readonly prefs: InboxViewPrefs;
  readonly canWrite: boolean;
}): ReactNode {
  const actions = useInboxActions();
  if (snapshot === null || (snapshot.status === "loading" && snapshot.items.length === 0)) {
    return (
      <div className="grid gap-3 px-3 py-3">
        {[0, 1, 2].map((index) => (
          <div key={index} className="flex items-center gap-2">
            <Skeleton shape="pill" className="size-5" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (snapshot.status === "disconnected") {
    return (
      <div className="grid justify-items-start gap-2 px-3 py-4 text-sm">
        <p className="text-foreground">GitHub refused the credential, or none is set.</p>
        <p className="text-muted-foreground">
          Sign in with <code>gh auth login</code> on the server, or pick an account in Settings →
          Source control & issues.
        </p>
        <Button size="xs" variant="outline" onClick={actions.refresh}>
          Retry
        </Button>
      </div>
    );
  }
  const filtered = filterNotifications(snapshot.items, prefs);
  if (filtered.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        {snapshot.items.length === 0
          ? "No unread notifications"
          : "No notifications match these filters"}
      </p>
    );
  }
  if (!prefs.groupByRepository) {
    return (
      <ul className="flex flex-col px-1 py-1">
        {filtered.map((item) => (
          <NotificationRow key={item.id} item={item} showRepository canWrite={canWrite} />
        ))}
      </ul>
    );
  }
  return (
    <div className="flex flex-col gap-1 px-1 py-1">
      {groupByRepository(filtered).map((group) => (
        <section key={group.repository}>
          <div className="flex min-h-7 items-center gap-1.5 px-2 pt-1 text-xs font-medium text-muted-foreground">
            <OwnerAvatar url={group.items[0]?.ownerAvatarUrl ?? null} />
            <h3 className="min-w-0 flex-1 truncate">{group.repository}</h3>
            <span className="shrink-0 tabular-nums">{group.items.length}</span>
            {canWrite ? <MarkRepositoryReadButton repository={group.repository} /> : null}
          </div>
          <ul className="flex flex-col">
            {group.items.map((item) => (
              <NotificationRow
                key={item.id}
                item={item}
                showRepository={false}
                canWrite={canWrite}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function StatusLine({ snapshot }: { readonly snapshot: GitHubNotificationsSnapshot }) {
  const retry =
    snapshot.retryAt === undefined ? null : new Date(snapshot.retryAt).toLocaleTimeString();
  if (snapshot.status === "rate-limited") {
    return (
      <p className="border-t px-3 py-1.5 text-xs text-warning-foreground">
        {retry === null
          ? "GitHub's rate limit was reached."
          : `GitHub's rate limit was reached. Retrying at ${retry}.`}
      </p>
    );
  }
  if (snapshot.status === "error") {
    return (
      <p className="border-t px-3 py-1.5 text-xs text-destructive-foreground">
        {snapshot.error ?? "Could not load notifications."}
        {retry === null ? null : ` ${`Retrying at ${retry}.`}`}
      </p>
    );
  }
  return null;
}

export function NotificationInbox({
  snapshot,
  canWrite,
  actions,
  className,
}: {
  readonly snapshot: GitHubNotificationsSnapshot | null;
  readonly canWrite: boolean;
  readonly actions: InboxActions;
  readonly className?: string;
}) {
  return (
    <InboxActionsContext value={actions}>
      <InboxView snapshot={snapshot} canWrite={canWrite} className={className} />
    </InboxActionsContext>
  );
}

function InboxView({
  snapshot,
  canWrite,
  className,
}: {
  readonly snapshot: GitHubNotificationsSnapshot | null;
  readonly canWrite: boolean;
  readonly className: string | undefined;
}) {
  const actions = useInboxActions();
  const [prefs, setPrefs] = useLocalStorage(
    INBOX_VIEW_PREFS_KEY,
    DEFAULT_INBOX_VIEW_PREFS,
    InboxViewPrefs,
  );
  // The poll time when Refresh was pressed; spinning until the next poll lands.
  const [refreshFrom, setRefreshFrom] = useState<number | null | undefined>(undefined);
  const refreshing = refreshFrom !== undefined && (snapshot?.lastPolledAt ?? null) === refreshFrom;

  const typeLabels: Record<NotificationTypeFilter, string> = {
    all: "All types",
    pr: "Pull requests",
    issue: "Issues",
    release: "Releases",
    discussion: "Discussions",
    ci: "CI",
  };
  const count = snapshot?.items.length ?? 0;
  const githubInterval = snapshot?.githubPollIntervalSeconds ?? null;

  return (
    <div className={cn("flex max-h-[min(36rem,80vh)] w-full min-w-0 flex-col", className)}>
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h2 className="truncate text-sm font-medium">GitHub notifications</h2>
          {count > 0 ? (
            <Badge variant="secondary" size="sm">
              {snapshot?.hasMore ? `${count}+` : count}
            </Badge>
          ) : null}
          {snapshot?.lastPolledAt ? (
            <span className="truncate text-xs text-muted-foreground">
              <UpdatedAgo at={snapshot.lastPolledAt} />
            </span>
          ) : null}
        </div>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label="Refresh"
              onClick={() => {
                setRefreshFrom(snapshot?.lastPolledAt ?? null);
                actions.refresh();
              }}
            >
              <RefreshIcon refreshing={refreshing} />
            </Button>
          }
          label="Refresh"
        />
        {canWrite ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label="Mark all as read"
                disabled={count === 0}
                onClick={() => actions.markAllRead()}
              >
                <CheckCheckIcon />
              </Button>
            }
            label="Mark all as read"
          />
        ) : null}
      </header>
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            {typeLabels[prefs.type]}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              value={prefs.type}
              onValueChange={(value) =>
                setPrefs((current) => ({ ...current, type: value as NotificationTypeFilter }))
              }
            >
              {(Object.keys(typeLabels) as Array<NotificationTypeFilter>).map((type) => (
                <MenuRadioItem key={type} value={type}>
                  {typeLabels[type]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
        <Toggle
          size="xs"
          variant="pill"
          pressed={prefs.participating}
          onPressedChange={(participating) =>
            setPrefs((current) => ({ ...current, participating }))
          }
        >
          Participating
        </Toggle>
        <span className="flex-1" />
        <SharedTooltipTrigger
          render={
            <Toggle
              size="xs"
              pressed={prefs.groupByRepository}
              aria-label="Group by repository"
              onPressedChange={(groupByRepository) =>
                setPrefs((current) => ({ ...current, groupByRepository }))
              }
            >
              <LayersIcon />
            </Toggle>
          }
          label="Group by repository"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" data-github-inbox-scroll>
        <div data-github-inbox-content>
          <InboxBody snapshot={snapshot} prefs={prefs} canWrite={canWrite} />
        </div>
      </div>
      {snapshot ? <StatusLine snapshot={snapshot} /> : null}
      {snapshot?.hasMore || snapshot?.fastPoll ? (
        <footer className="grid gap-0.5 border-t px-3 py-1.5 text-xs text-muted-foreground">
          {snapshot.hasMore ? <p>{`Showing the ${snapshot.items.length} most recent`}</p> : null}
          {snapshot.fastPoll &&
          githubInterval !== null &&
          githubInterval > snapshot.pollIntervalSeconds ? (
            <p>
              {`Polling every ${snapshot.pollIntervalSeconds}s (faster than GitHub's ${githubInterval}s)`}
            </p>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}
