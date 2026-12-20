/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GitHubNotificationAction,
  GitHubNotificationsSnapshot,
} from "@t3tools/contracts/githubNotifications";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { primaryServerSettingsAtom } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { toastManager } from "../ui/toast";

const githubNotificationsSnapshots = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:github-notifications",
    tag: WS_METHODS.subscribeGitHubNotifications,
    idleTtlMs: 0,
  },
);

export const githubNotificationsActionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:github-notifications:action",
  tag: WS_METHODS.githubNotificationsAction,
});

export const githubNotificationsMarkAllReadCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "environment-data:github-notifications:mark-all-read",
    tag: WS_METHODS.githubNotificationsMarkAllRead,
  },
);

const githubNotificationsRefreshCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:github-notifications:refresh",
  tag: WS_METHODS.githubNotificationsRefresh,
});

/** The primary environment, when it has notifications turned on and this client may read them. */
export const githubNotificationsEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  if (!get(primaryServerSettingsAtom).githubNotifications.enabled) return null;
  const session = get(environmentSession.sessionStateAtom(environmentId));
  return sessionHasScope(session, AuthOrchestrationReadScope) ? environmentId : null;
}).pipe(Atom.withLabel("github-notifications-environment"));

/** The primary environment's snapshot; null while the feature is off or before the first one. */
export const githubNotificationsSnapshotAtom = Atom.make(
  (get): GitHubNotificationsSnapshot | null => {
    const environmentId = get(githubNotificationsEnvironmentIdAtom);
    if (environmentId === null) return null;
    return AsyncResult.getOrElse(
      get(githubNotificationsSnapshots({ environmentId, input: {} })),
      () => null,
    );
  },
).pipe(Atom.withLabel("github-notifications-snapshot"));

export function useGitHubNotifications() {
  const environmentId = useAtomValue(githubNotificationsEnvironmentIdAtom);
  const snapshot = useAtomValue(githubNotificationsSnapshotAtom);
  const canWrite = useAtomValue(githubNotificationsActionCommand.permissionAtom(environmentId));
  return { environmentId, snapshot, canWrite };
}

function reportFailure(title: string, cause: unknown) {
  toastManager.add({
    type: "error",
    title,
    description: cause instanceof Error ? cause.message : "An error occurred.",
  });
}

export async function runGitHubNotificationAction(
  environmentId: EnvironmentId,
  threadId: string,
  action: GitHubNotificationAction,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    githubNotificationsActionCommand,
    { environmentId, input: { threadId, action } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  reportFailure(
    action === "done"
      ? "Could not mark the notification as done"
      : action === "mute"
        ? "Could not mute the thread"
        : "Could not mark the notification as read",
    squashAtomCommandFailure(result),
  );
  return false;
}

export async function runGitHubNotificationsMarkAllRead(
  environmentId: EnvironmentId,
  repository?: string,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    githubNotificationsMarkAllReadCommand,
    { environmentId, input: repository === undefined ? {} : { repository } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  reportFailure("Could not mark notifications as read", squashAtomCommandFailure(result));
  return false;
}

export function openNotificationUrl(url: string) {
  const api = readLocalApi();
  if (api) {
    void api.shell.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function refreshGitHubNotifications(environmentId: EnvironmentId) {
  void runAtomCommand(
    appAtomRegistry,
    githubNotificationsRefreshCommand,
    { environmentId, input: {} },
    { reportFailure: false },
  );
}
