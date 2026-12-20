import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { GitHubNotificationItem } from "@t3tools/contracts/githubNotifications";
import { useNavigate } from "@tanstack/react-router";
import type { MouseEvent } from "react";

import { useOpenLink } from "../../browser/useOpenLink";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { useClientSettings } from "../../hooks/useSettings";
import { pullRequestLinkPanelTarget } from "../../lib/openPullRequestLink";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { useOpenIssueLink } from "../../lib/openIssueLink";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  useRightPanelStore,
} from "../../rightPanelStore";
import { readProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { issueEnvironment } from "../../state/issues";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";

type LinkedThreads = {
  readonly threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly archivedAt: string | null;
    readonly settled?: boolean | undefined;
  }>;
};

/** Asks the pull request panel to scroll to and mark the comment or review the link points at. */
const revealProps = (url: string): { readonly revealUrl?: string } =>
  parsePullRequestAnchor(url) === null ? {} : { revealUrl: url };

/**
 * The thread to open: the most recent unsettled one, else the most recent settled one. Archived
 * threads are skipped. The server lists the most recently updated first.
 */
const pickThread = (result: {
  readonly _tag: string;
  readonly value?: LinkedThreads;
}): ThreadId | null => {
  if (result._tag !== "Success" || result.value === undefined) return null;
  const open = result.value.threads.filter((thread) => thread.archivedAt === null);
  return (open.find((thread) => thread.settled !== true) ?? open[0])?.id ?? null;
};

/**
 * Opens a notification inside the app: the thread linked to its pull request or issue, else that
 * pull request or issue on its own page. Anything else, or a modified click, opens the link where
 * the browser setting says.
 */
export function useOpenGitHubNotification(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  const routeThreadRef = useThreadRouteRef();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const pullRequestsInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const openIssue = useOpenIssueLink(undefined, ISSUES_PANEL_REF);
  const openLink = useOpenLink(routeThreadRef);
  const readPullRequestThreads = useAtomQueryRunner(pullRequestEnvironment.linkedThreadsUncached, {
    reportFailure: false,
  });
  const readIssueThreads = useAtomQueryRunner(issueEnvironment.linkedThreads, {
    reportFailure: false,
    refresh: true,
  });

  /** Opens the thread linked to the notification's pull request or issue, with it beside the chat. */
  const openLinkedThread = async (item: GitHubNotificationItem): Promise<boolean> => {
    const show = (thread: ScopedThreadRef, reveal: () => void) => {
      reveal();
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
      return true;
    };
    if (item.type === "PullRequest") {
      const target = pullRequestLinkPanelTarget({
        url: item.htmlUrl,
        environmentId,
        projectId: undefined,
        primaryEnvironmentId,
        lendHostProject: true,
      });
      if (target === null) return false;
      const threadId = pickThread(
        await readPullRequestThreads({
          environmentId: target.project.environmentId,
          input: {
            projectId: target.project.id,
            ...(target.host === undefined ? {} : { host: target.host }),
            repository: target.repository,
            number: target.number,
          },
        }),
      );
      if (threadId === null) return false;
      const thread = scopeThreadRef(target.project.environmentId, threadId);
      return show(thread, () =>
        useRightPanelStore.getState().openPullRequest(thread, {
          projectId: target.project.id,
          ...(target.host === undefined ? {} : { host: target.host }),
          repository: target.repository,
          number: target.number,
          url: item.htmlUrl,
          ...revealProps(item.htmlUrl),
        }),
      );
    }
    if (item.type === "Issue") {
      const target = resolveIssueLinkTarget({
        url: item.htmlUrl,
        projects: readProjects().filter((project) => project.environmentId === environmentId),
      });
      const host = target?.ref.host;
      if (target === null || host === undefined) return false;
      const threadId = pickThread(
        await readIssueThreads({
          environmentId,
          input: {
            tracker: target.ref.tracker,
            host,
            scope: target.ref.scope,
            key: target.ref.key,
          },
        }),
      );
      if (threadId === null) return false;
      const thread = scopeThreadRef(environmentId, threadId);
      return show(thread, () =>
        useRightPanelStore.getState().openIssue(thread, {
          projectId: target.ref.projectId,
          tracker: target.ref.tracker,
          host,
          scope: target.ref.scope,
          key: target.ref.key,
          url: item.htmlUrl,
        }),
      );
    }
    return false;
  };

  /**
   * The pull request beside the Pull requests list. The list keeps its saved filters: chat links
   * open it on every state and involvement, which is GitHub's heaviest listing.
   */
  const openPullRequestPage = (item: GitHubNotificationItem): boolean => {
    const target = pullRequestLinkPanelTarget({
      url: item.htmlUrl,
      environmentId,
      projectId: undefined,
      primaryEnvironmentId,
      lendHostProject: true,
    });
    if (target === null) return false;
    const { project, repository, number, host } = target;
    useRightPanelStore.getState().openPullRequest(PULL_REQUESTS_PANEL_REF, {
      ...(PULL_REQUESTS_PANEL_REF.environmentId === project.environmentId
        ? {}
        : { environmentId: project.environmentId }),
      projectId: project.id,
      ...(host === undefined ? {} : { host }),
      repository,
      number,
      url: item.htmlUrl,
      ...revealProps(item.htmlUrl),
    });
    void navigate({
      to: "/pull-requests",
      search: {
        ...readPullRequestListPreferences(),
        repository,
        number,
        ...(host === undefined ? {} : { selectedHost: host }),
        selectedProjectId: project.id,
        selectedEnvironmentId: project.environmentId,
      },
    });
    return true;
  };

  /** Opens the notification where it belongs. */
  return async (event: MouseEvent<HTMLElement>, item: GitHubNotificationItem): Promise<void> => {
    const modifiers = { metaKey: event.metaKey, ctrlKey: event.ctrlKey, button: event.button };
    event.preventDefault();
    if (!modifiers.metaKey && !modifiers.ctrlKey && modifiers.button !== 1) {
      if (await openLinkedThread(item).catch(() => false)) return;
      if (item.type === "PullRequest" && pullRequestsInApp && openPullRequestPage(item)) return;
      if (item.type === "Issue" && openIssue(event, item.htmlUrl, environmentId)) return;
    }
    await openLink(item.htmlUrl, { event: modifiers });
  };
}

/** Opens a notification's page on GitHub where the browser setting says. */
export function useOpenGitHubNotificationLink() {
  const openLink = useOpenLink(useThreadRouteRef());
  return (url: string) => openLink(url);
}
