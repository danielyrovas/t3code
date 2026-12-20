/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import type {
  GitHubNotificationItem,
  GitHubNotificationSubject,
} from "@t3tools/contracts/githubNotifications";
import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import {
  BellIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  EyeIcon,
  FileDiffIcon,
  GitCommitIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  PlayIcon,
  ShieldAlertIcon,
  TagIcon,
  UserCheckIcon,
  XIcon,
} from "lucide-react";
import { useMessages } from "gt-react";
import { useState, type ReactNode, type SyntheticEvent } from "react";

import { cn } from "../../lib/utils";
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  PullRequestCheckStatusIcon,
  pullRequestCheckStatusLabel,
  pullRequestChecksStatePresentation,
} from "../pullRequest/pullRequestPresentation";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const TYPE_ICONS: Record<string, typeof BellIcon> = {
  PullRequest: PullRequestGlyph.pullRequest,
  Issue: CircleDotIcon,
  Release: TagIcon,
  Discussion: MessagesSquareIcon,
  CheckSuite: PlayIcon,
  WorkflowRun: PlayIcon,
  Commit: GitCommitIcon,
  RepositoryVulnerabilityAlert: ShieldAlertIcon,
  RepositoryDependabotAlertsThread: ShieldAlertIcon,
};

const MUTED = "text-muted-foreground";

/** The subject's icon in the colour of its state, as GitHub shows it; muted until looked up. */
function subjectGlyph(item: GitHubNotificationItem): {
  readonly Icon: typeof BellIcon;
  readonly tone: string;
} {
  const state = item.subject?.state;
  if (item.type === "PullRequest" && state !== undefined) {
    const presentation =
      state === "not-planned"
        ? PULL_REQUEST_STATE_PRESENTATION.closed
        : PULL_REQUEST_STATE_PRESENTATION[state];
    return { Icon: presentation.Icon, tone: presentation.toneClassName };
  }
  if (item.type === "Issue" && state !== undefined) {
    // Open and completed borrow the pull request's open and merged ink; not planned is grey.
    if (state === "open") {
      return { Icon: CircleDotIcon, tone: PULL_REQUEST_STATE_PRESENTATION.open.toneClassName };
    }
    if (state === "not-planned") {
      return { Icon: CircleSlashIcon, tone: PULL_REQUEST_STATE_PRESENTATION.draft.toneClassName };
    }
    return { Icon: CircleCheckIcon, tone: PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName };
  }
  return { Icon: TYPE_ICONS[item.type] ?? BellIcon, tone: MUTED };
}

function notificationStateLabel(item: GitHubNotificationItem): string | null {
  switch (item.subject?.state) {
    case "open":
      return "Open";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "closed":
      return item.type === "Issue" ? "Completed" : "Closed";
    case "not-planned":
      return "Not planned";
    default:
      return null;
  }
}

export function SubjectIcon({
  item,
  typeLabel,
  className,
}: {
  readonly item: GitHubNotificationItem;
  readonly typeLabel: string;
  readonly className?: string;
}) {
  const { Icon, tone } = subjectGlyph(item);
  const state = notificationStateLabel(item);
  return (
    <SharedTooltipTrigger
      render={<span className={cn("inline-flex shrink-0", className)} />}
      label={state === null ? typeLabel : `${typeLabel} · ${state}`}
    >
      <Icon aria-hidden className={cn("size-4", tone)} />
    </SharedTooltipTrigger>
  );
}

export function githubAvatarUrl(url: string, size: number): string {
  return `${url}${url.includes("?") ? "&" : "?"}s=${size}`;
}

export function ActorAvatar({
  subject,
}: {
  readonly subject: GitHubNotificationSubject | undefined;
}) {
  const actor = subject?.actor;
  if (!actor?.avatarUrl) return null;
  return (
    <SharedTooltipTrigger render={<span className="inline-flex shrink-0" />} label={actor.login}>
      <img
        src={githubAvatarUrl(actor.avatarUrl, 32)}
        alt={actor.login}
        className="size-4 rounded-full"
        loading="lazy"
      />
    </SharedTooltipTrigger>
  );
}

function Pill({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <SharedTooltipTrigger render={<span className={PILL_CLASS_NAME} />} label={label}>
      {children}
    </SharedTooltipTrigger>
  );
}

const PILL_CLASS_NAME =
  "inline-flex h-4.5 shrink-0 items-center gap-0.5 rounded-full bg-muted px-1.5 text-2xs leading-none tabular-nums [&>svg]:size-3";

type NotificationChecks = NonNullable<GitHubNotificationSubject["checks"]>;

const CHECK_ORDER: Record<PullRequestCheck["status"], number> = {
  failure: 0,
  cancelled: 1,
  "action-required": 2,
  pending: 3,
  success: 4,
  neutral: 5,
  skipped: 6,
};

/** The checks pill; opens each check with a link to its run, failures first. */
function ChecksMenu({
  checks,
  onOpenUrl,
}: {
  readonly checks: NotificationChecks;
  readonly onOpenUrl: (url: string) => void;
}) {
  const resolve = useMessages();
  const [open, setOpen] = useState(false);
  const presentation = pullRequestChecksStatePresentation(
    checks.state === "success" ? "passing" : checks.state === "failure" ? "failing" : "pending",
    resolve,
  );
  // Check names can repeat, so each row's key carries its place.
  const items = checks.items
    .toSorted((left, right) => CHECK_ORDER[left.status] - CHECK_ORDER[right.status])
    .map((check, place) => ({ check, key: `${place}:${check.name}` }));
  const summary =
    checks.state === "failure"
      ? `${checks.failed} of ${checks.total} checks failed`
      : checks.state === "pending"
        ? `${checks.passed} of ${checks.total} checks passed, others running`
        : `${checks.passed} of ${checks.total} checks passed`;
  // The row is a button, so the trigger is a span and keeps its clicks from opening the row.
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        nativeButton={false}
        aria-label={`Checks: ${summary}`}
        render={
          <span
            role="button"
            tabIndex={0}
            className={cn(PILL_CLASS_NAME, "cursor-pointer hover:bg-input")}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }}
          />
        }
        onClick={stop}
      >
        {checks.state === "success" ? (
          <CheckIcon className="text-success-foreground" />
        ) : checks.state === "failure" ? (
          <XIcon className="text-destructive-foreground" />
        ) : (
          <CircleDashedIcon className="text-warning-foreground" />
        )}
        {checks.state === "failure"
          ? `${checks.failed}/${checks.total}`
          : `${checks.passed}/${checks.total}`}
      </PopoverTrigger>
      <PopoverPopup align="start" side="bottom" width="md" onClick={stop}>
        <p className="mb-1 font-medium text-sm">{presentation.label}</p>
        <p className="mb-2 text-muted-foreground text-xs">{summary}</p>
        {items.length === 0 ? (
          <p className="text-muted-foreground text-xs">No check details reported</p>
        ) : (
          <ScrollArea className="-me-3 max-h-64 w-auto">
            <ul className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-2 gap-y-1 pe-3">
              {items.map(({ check, key }) => (
                <li key={key} className="col-span-full grid grid-cols-subgrid items-center text-xs">
                  <PullRequestCheckStatusIcon status={check.status} />
                  <SharedTooltipTrigger
                    render={<span className="min-w-0 truncate">{check.name}</span>}
                    label={check.description ?? check.name}
                  />
                  <span className="justify-self-end whitespace-nowrap text-muted-foreground">
                    {pullRequestCheckStatusLabel(check, resolve)}
                  </span>
                  {check.url === null ? (
                    <span />
                  ) : (
                    <button
                      type="button"
                      className="cursor-pointer text-primary hover:underline"
                      onClick={() => {
                        if (check.url === null) return;
                        setOpen(false);
                        onOpenUrl(check.url);
                      }}
                    >
                      Details
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
        {checks.total > items.length ? (
          <p className="mt-2 text-muted-foreground text-xs">
            {`Showing ${items.length} of ${checks.total} checks`}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

/** Checks, review decision and comments, as pills after the reason. */
export function SubjectPills({
  subject,
  onOpenUrl,
}: {
  readonly subject: GitHubNotificationSubject | undefined;
  readonly onOpenUrl: (url: string) => void;
}) {
  if (subject === undefined) return null;
  const { checks, review, comments } = subject;
  return (
    <>
      {checks !== null && checks.total > 0 ? (
        <ChecksMenu checks={checks} onOpenUrl={onOpenUrl} />
      ) : null}
      {review === "approved" ? (
        <Pill label="Approved">
          <UserCheckIcon className="text-success-foreground" />
        </Pill>
      ) : review === "changes-requested" ? (
        <Pill label="Changes requested">
          <FileDiffIcon className="text-destructive-foreground" />
        </Pill>
      ) : review === "review-required" ? (
        <Pill label="Review required">
          <EyeIcon className="text-warning-foreground" />
        </Pill>
      ) : null}
      {comments > 0 ? (
        <Pill label={`${comments} comments`}>
          <MessageSquareIcon className="text-muted-foreground" />
          {comments}
        </Pill>
      ) : null}
    </>
  );
}
