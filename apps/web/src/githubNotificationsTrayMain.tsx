import type { GitHubNotificationTrayInbox } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import {
  NotificationInbox,
  type InboxActions,
} from "./components/githubNotifications/NotificationInbox";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { refreshTheme } from "./hooks/useTheme";
import { observeResize } from "./lib/observeResize";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";

/**
 * The desktop tray's inbox popup. It holds no server connection: the window that delivers
 * notifications sends it what to show and carries out what is picked here.
 */
const popup = window.desktopBridge?.githubTrayPopup;

const actions: InboxActions = {
  open: (event, item) =>
    void popup?.request({
      kind: "open",
      item,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      button: event.button,
    }),
  openOnGitHub: (url) => void popup?.request({ kind: "open-external", url }),
  copy: (text) => void popup?.request({ kind: "copy", text }),
  act: (threadId, action) => void popup?.request({ kind: "thread", threadId, action }),
  markAllRead: (repository) =>
    void popup?.request(
      repository === undefined ? { kind: "mark-all-read" } : { kind: "mark-all-read", repository },
    ),
  refresh: () => void popup?.request({ kind: "refresh" }),
};

// The desktop host sends the inbox on load and whenever it changes; the page lives as long as it.
let currentInbox: GitHubNotificationTrayInbox | null = null;
const inboxListeners = new Set<() => void>();
popup?.onInbox((inbox) => {
  currentInbox = inbox;
  for (const listener of inboxListeners) listener();
});
const subscribeInbox = (listener: () => void) => {
  inboxListeners.add(listener);
  return () => {
    inboxListeners.delete(listener);
  };
};
const readInbox = () => currentInbox;

// Escape closes the popup, once any open filter or row menu has closed.
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (document.querySelector("[data-slot=menu-popup]")) return;
  void popup?.request({ kind: "close" });
});

/** The inbox's tallest size, matching the sidebar bell's popover. */
const MAX_HEIGHT_REM = 36;

/**
 * Sizes the native popup window to what the inbox wants: its header and footer plus the whole
 * list, up to the cap. The inbox fills the window and scrolls its list in whatever height the
 * desktop host settles on, so a short window never hides the end of the list.
 */
const followHeight = (root: HTMLDivElement | null) => {
  const scroller = root?.querySelector<HTMLElement>("[data-github-inbox-scroll]");
  const content = root?.querySelector<HTMLElement>("[data-github-inbox-content]");
  if (!root || !scroller || !content) return;
  let reported: number | null = null;
  const report = () => {
    const chrome = root.getBoundingClientRect().height - scroller.clientHeight;
    const wanted = chrome + content.getBoundingClientRect().height;
    const max = MAX_HEIGHT_REM * parseFloat(getComputedStyle(document.documentElement).fontSize);
    // A row's checks menu opens outside the list, so the window takes its full height meanwhile.
    const popupOpen = document.querySelector("[data-slot=popover-popup]") !== null;
    const height = Math.ceil(popupOpen ? max : Math.min(wanted, max));
    if (height === reported) return;
    reported = height;
    void popup?.request({ kind: "resize", height });
  };
  const stopResize = observeResize([root, scroller, content], report);
  const popups = new MutationObserver(report);
  popups.observe(document.body, { childList: true, subtree: true });
  return () => {
    popups.disconnect();
    stopResize();
  };
};

function TrayInbox() {
  const inbox = useSyncExternalStore(subscribeInbox, readInbox);
  return (
    // A non-activating panel's app is inactive, so macOS resets any cursor the page sets as the
    // pointer moves; the arrow everywhere, as in a native menu, keeps it from flickering.
    <div ref={followHeight} className="flex h-dvh flex-col **:cursor-default!">
      <NotificationInbox
        snapshot={inbox?.snapshot ?? null}
        canWrite={inbox?.canWrite ?? false}
        actions={actions}
        className="max-h-none min-h-0 flex-1"
      />
    </div>
  );
}

const root = document.getElementById("t3-github-notifications-tray");
if (root) {
  refreshTheme();
  // Theme changes land in local storage from the main window; the popup is kept alive between opens.
  window.addEventListener("storage", () => refreshTheme());
  window.addEventListener("focus", () => refreshTheme());
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <SharedTooltipProvider>
          <TrayInbox />
        </SharedTooltipProvider>
      </I18nProvider>,
    ),
  );
}
