// Fork-owned: chat.new always opens the project picker, even with a filtered sidebar,
// the picker moves the sidebar filter to the chosen project, and a no-project thread
// adds "No project" to the filter.
import type { AnyRouter } from "@tanstack/react-router";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { shouldCreateNewThreadInCurrentProject } from "../components/Sidebar.logic";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
} from "../sidebarProjectGrouping";
import { readProjects } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useUiStateStore } from "../uiStateStore";
import { registerCommands } from "./dispatcher";

const CHAT_ROUTE_ID = "/_chat";

// Grouped like the sidebar and upstream's chat.new handler.
function readProjectGroups() {
  return buildSidebarProjectSnapshots({
    projects: readProjects(),
    groupScratchProjects: true,
    settings: selectProjectGroupingSettings(getClientSettings()),
    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    resolveEnvironmentLabel: () => null,
  });
}

/**
 * Registered after upstream's chat route commands, so this scope runs first. It only claims
 * the case upstream short-circuits (a filtered sidebar); everything else falls through.
 */
export function installForkChatNewPicker(router: AnyRouter): () => void {
  return registerCommands(
    {
      "chat.new": (event) => {
        if (useUiStateStore.getState().sidebarProjectScopeKeys.length === 0) return false;
        const groups = readProjectGroups();
        if (
          shouldCreateNewThreadInCurrentProject(
            false,
            groups.filter((group) => !group.archived).length,
            groups.length,
          )
        ) {
          return false;
        }
        event.preventDefault();
        event.stopPropagation();
        openCommandPalette({ open: "new-thread-in" });
      },
    },
    {
      when: () =>
        router.state.matches.some((match) => match.routeId === CHAT_ROUTE_ID) &&
        !router.state.matches.some((match) => isAppModalPage(match.pathname)) &&
        !isCommandPaletteOpen(),
    },
  );
}

/** Whether a filtered sidebar already shows `projectKey`; null when it isn't filtered. */
function sidebarFilterIncludes(projectKey: string): boolean | null {
  const keys = useUiStateStore.getState().sidebarProjectScopeKeys;
  if (keys.length === 0) return null;
  return resolveSidebarProjectScopeKeys({
    groups: readProjectGroups(),
    keys,
    settings: selectProjectGroupingSettings(getClientSettings()),
  }).includes(projectKey);
}

/** A filtered sidebar that doesn't already show the picked project switches to it. */
export function followPickedProjectInSidebar(projectKey: string): void {
  if (sidebarFilterIncludes(projectKey) !== false) return;
  useUiStateStore.getState().setSidebarProjectScopeKeys([projectKey]);
}

/** A filtered sidebar keeps its projects and gains "No project", so the scratch thread shows. */
export function addScratchProjectToSidebarFilter(project: EnvironmentProject): void {
  const key = deriveLogicalProjectKeyFromSettings(
    { ...project, isScratch: true },
    selectProjectGroupingSettings(getClientSettings()),
    { groupScratchProjects: true },
  );
  if (sidebarFilterIncludes(key) !== false) return;
  const uiState = useUiStateStore.getState();
  uiState.setSidebarProjectScopeKeys([...uiState.sidebarProjectScopeKeys, key]);
}
