/** Fork-owned: the GitHub notifications menu-bar (tray) item. */
export const SET_GITHUB_NOTIFICATION_TRAY_CHANNEL = "desktop:set-github-notification-tray";
export const GITHUB_NOTIFICATION_TRAY_ACTION_CHANNEL = "desktop:github-notification-tray-action";
/** Main → tray inbox popup: what to show. */
export const GITHUB_NOTIFICATION_TRAY_POPUP_INBOX_CHANNEL =
  "desktop:github-notification-tray-popup-inbox";
/** Tray inbox popup → main: an action, opening a link, closing or resizing the popup. */
export const GITHUB_NOTIFICATION_TRAY_POPUP_REQUEST_CHANNEL =
  "desktop:github-notification-tray-popup-request";
