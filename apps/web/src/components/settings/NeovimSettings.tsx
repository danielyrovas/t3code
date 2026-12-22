/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; English only */
import { useAtomValue } from "@effect/atom-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Settings → General: the terminal the primary server opens Neovim in. */
export function NeovimSettings() {
  const environmentId = usePrimaryEnvironmentId();
  const { neovimInRex } = useAtomValue(primaryServerSettingsAtom);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save Neovim settings",
  });
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  if (environmentId === null) return null;

  return (
    <SettingsSection title="Neovim">
      <SettingsRow
        serverScoped
        title="Open Neovim in Rex"
        description="Open files with rex-nvim. When off, files open with herdr-nvim."
        control={
          <Switch
            checked={neovimInRex}
            disabled={!canUpdate}
            onCheckedChange={(checked) =>
              void updateSettings({ environmentId, input: { patch: { neovimInRex: checked } } })
            }
            aria-label="Open Neovim in Rex"
          />
        }
      />
    </SettingsSection>
  );
}
