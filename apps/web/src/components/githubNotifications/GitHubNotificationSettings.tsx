/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import { useAtomValue } from "@effect/atom-react";
import {
  GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS,
  type GitHubNotificationSettingsPatch,
} from "@t3tools/contracts/githubNotifications";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { IntervalSecondsField } from "../settings/IntervalSecondsField";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useGitHubDeliveryPrefs } from "./desktopDelivery";
import { useGitHubNotifications } from "./state";

const CREDENTIAL_SOURCE_LABELS: Record<string, string> = {
  gh: "gh",
  env: "GH_TOKEN",
  settings: "a saved token",
};

/** Settings → Source control & issues: the primary server's GitHub notification poller. */
export function GitHubNotificationSettings() {
  const prefs = useGitHubDeliveryPrefs();
  const hasTray = window.desktopBridge?.setGitHubNotificationTray !== undefined;
  const environmentId = usePrimaryEnvironmentId();
  const settings = useAtomValue(primaryServerSettingsAtom).githubNotifications;
  const { snapshot } = useGitHubNotifications();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save GitHub notification settings",
  });
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  if (environmentId === null) return null;

  const save = async (patch: GitHubNotificationSettingsPatch) => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { githubNotifications: patch } },
    });
    return result._tag === "Success";
  };

  const account = snapshot?.account ?? null;
  const accountLine =
    account === null
      ? null
      : account.login === null
        ? `Using the account from ${CREDENTIAL_SOURCE_LABELS[account.source ?? ""] ?? account.source ?? "gh"}`
        : `Using ${account.login} from ${CREDENTIAL_SOURCE_LABELS[account.source ?? ""] ?? account.source ?? "gh"}`;

  return (
    <SettingsSection title="GitHub notifications">
      <SettingsRow
        serverScoped
        title="Enable GitHub notifications"
        description={
          accountLine ??
          "Show unread github.com notifications in the sidebar. Reads them with your own GitHub credential, not the app sign-in."
        }
        control={
          <Switch
            checked={settings.enabled}
            disabled={!canUpdate}
            onCheckedChange={(enabled) => void save({ enabled })}
            aria-label="Enable GitHub notifications"
          />
        }
      />
      {settings.enabled ? (
        <>
          <SettingsRow
            serverScoped
            title="Polling interval"
            description={
              snapshot !== null && snapshot.pollIntervalSeconds !== settings.intervalSeconds
                ? `Polling every ${snapshot.pollIntervalSeconds}s: GitHub asks for at least ${snapshot.githubPollIntervalSeconds ?? snapshot.pollIntervalSeconds}s.`
                : `Seconds between checks, at least ${GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS}.`
            }
            control={
              <IntervalSecondsField
                labels={{
                  decrease: "Poll less often",
                  input: "Polling interval in seconds",
                  increase: "Poll more often",
                }}
                value={settings.intervalSeconds}
                min={GITHUB_NOTIFICATIONS_MIN_INTERVAL_SECONDS}
                step={10}
                onCommit={(intervalSeconds, { onFailed }) => {
                  void save({ intervalSeconds }).then((saved) => {
                    if (!saved) onFailed();
                  });
                }}
              />
            }
          />
          <SettingsRow
            serverScoped
            title="Fast poll (ignore GitHub's interval)"
            description="Poll at your interval even when GitHub asks for longer. Falls back to GitHub's interval after a rate limit."
            control={
              <Switch
                checked={settings.ignorePollInterval}
                disabled={!canUpdate}
                onCheckedChange={(ignorePollInterval) => void save({ ignorePollInterval })}
                aria-label="Fast poll (ignore GitHub's interval)"
              />
            }
          />
          <SettingsRow
            devicePreference
            title="Desktop notifications"
            description="Announce new GitHub notifications on this device."
            control={
              <Switch
                checked={prefs.desktopNotifications}
                onCheckedChange={(enabled) => {
                  prefs.setDesktopNotifications(enabled);
                  if (
                    enabled &&
                    typeof Notification !== "undefined" &&
                    Notification.permission === "default"
                  ) {
                    void Notification.requestPermission().catch(() => undefined);
                  }
                }}
                aria-label="Desktop notifications"
              />
            }
          />
          {hasTray ? (
            <SettingsRow
              devicePreference
              title="Menu bar count"
              description="Show the unread count in the menu bar or system tray."
              control={
                <Switch
                  checked={prefs.tray}
                  onCheckedChange={prefs.setTray}
                  aria-label="Menu bar count"
                />
              }
            />
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}
