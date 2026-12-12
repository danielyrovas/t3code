import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as settings from "../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import * as entities from "../state/entities";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import * as dispatcher from "./dispatcher";
import {
  addScratchProjectToSidebarFilter,
  followPickedProjectInSidebar,
  installForkChatNewPicker,
} from "./forkChatNewPicker";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

const PROJECTS = [project("a"), project("b"), project("c")];

function keyOf(id: string): string {
  return buildSidebarProjectSnapshots({
    projects: [project(id)],
    groupScratchProjects: true,
    settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    primaryEnvironmentId: null,
    resolveEnvironmentLabel: () => null,
  })[0]!.projectKey;
}

function setup(scopeKeys: string[]) {
  const stack = new DisposableStack();
  stack.use(vi.spyOn(settings, "getClientSettings").mockReturnValue(DEFAULT_CLIENT_SETTINGS));
  stack.use(vi.spyOn(entities, "readProjects").mockReturnValue(PROJECTS));
  useUiStateStore.setState({ sidebarProjectScopeKeys: scopeKeys });
  stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
  return stack;
}

function runChatNew(stack: DisposableStack) {
  const openPicker = stack.use(
    vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {}),
  );
  const register = stack.use(vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {}));
  installForkChatNewPicker({ state: { matches: [] } } as unknown as AnyRouter);
  const result = register.mock.calls[0]![0]["chat.new"]!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as KeyboardEvent);
  return { openPicker, result };
}

describe("fork chat.new picker", () => {
  it("opens the picker when the sidebar is filtered to one project", () => {
    using stack = setup([keyOf("b")]);
    const { openPicker, result } = runChatNew(stack);
    expect(result).not.toBe(false);
    expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
  });

  it("leaves an unfiltered sidebar to upstream's handler", () => {
    using stack = setup([]);
    const { openPicker, result } = runChatNew(stack);
    expect(result).toBe(false);
    expect(openPicker).not.toHaveBeenCalled();
  });
});

describe("followPickedProjectInSidebar", () => {
  it("keeps a filter that already includes the picked project", () => {
    using _stack = setup([keyOf("a"), keyOf("b")]);
    followPickedProjectInSidebar(keyOf("b"));
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([keyOf("a"), keyOf("b")]);
  });

  it("switches the filter to a project outside it", () => {
    using _stack = setup([keyOf("a"), keyOf("b")]);
    followPickedProjectInSidebar(keyOf("c"));
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([keyOf("c")]);
  });

  it("leaves an unfiltered sidebar unfiltered", () => {
    using _stack = setup([]);
    followPickedProjectInSidebar(keyOf("c"));
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  });
});

describe("addScratchProjectToSidebarFilter", () => {
  const scratch = { ...project("scratch"), workspaceRoot: "/scratch" } as never;
  const scratchKey = () =>
    buildSidebarProjectSnapshots({
      projects: [{ ...project("scratch"), isScratch: true }],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;

  it("adds No project to a filtered sidebar", () => {
    using _stack = setup([keyOf("a")]);
    addScratchProjectToSidebarFilter(scratch);
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([keyOf("a"), scratchKey()]);
  });

  it("keeps a filter that already includes No project", () => {
    using _stack = setup([keyOf("a"), scratchKey()]);
    addScratchProjectToSidebarFilter(scratch);
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([keyOf("a"), scratchKey()]);
  });

  it("leaves an unfiltered sidebar unfiltered", () => {
    using _stack = setup([]);
    addScratchProjectToSidebarFilter(scratch);
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  });
});
