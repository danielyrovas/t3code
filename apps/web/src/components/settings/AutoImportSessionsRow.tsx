/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";

/** Settings → Projects: automatic import of sessions run outside T3 Code on this environment. */
export function AutoImportSessionsRow({ environmentId }: { environmentId: EnvironmentId }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save session import settings",
  });
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));

  return (
    <SettingsRow
      serverScoped
      title="Import terminal sessions automatically"
      description="Adds Claude Code, Codex and Pi sessions run outside T3 Code to existing projects, on startup and every 5 minutes. They arrive as settled threads."
      control={
        <Switch
          checked={settings?.autoImportAgentSessions ?? false}
          disabled={!canUpdate || settings === null}
          onCheckedChange={(checked) =>
            void updateSettings({
              environmentId,
              input: { patch: { autoImportAgentSessions: checked } },
            })
          }
          aria-label="Import terminal sessions automatically"
        />
      }
    />
  );
}
