import { appEnabled } from "./panelApps";
import { startScheduler } from "./scheduler";
import { syncMessaging } from "./messagingRuntime";
import { isDevPanelMode } from "./devPanel";
import { seamlessBackgroundPaused } from "./seamlessMigrationState";
import { startDashboardSummaryRefresh } from "./dashboardSummaryRefresh";

let backgroundServicesStarted = false;

export function startBackgroundServices() {
  if (seamlessBackgroundPaused()) return false;
  if (backgroundServicesStarted) return false;
  // Safe local summary work is also needed in dev mode; no probes/notifications.
  startDashboardSummaryRefresh();
  if (isDevPanelMode()) {
    backgroundServicesStarted = true;
    console.info("[DevPanel] Background scheduler and Telegram bot are disabled in local development panel mode");
    return true;
  }
  backgroundServicesStarted = true;
  startScheduler();
  appEnabled("messaging").then(enabled => syncMessaging(enabled)).catch(error => {
    console.warn("[Messaging] Bot startup failed", error instanceof Error ? error.message : "unknown error");
  });
  return true;
}
