import { getCachedSetting, getSetting } from "./repositories/settingsRepository";
import { appSetting, readAppState, type AppId } from "../shared/panelApps";

// The registry is changed only by the installer. Cache the decoded list by
// value, including when a restore or database switch replaces the setting.
let last: { raw: string | null | undefined; enabled: AppId[] } | undefined;
export async function appEnabled(id: AppId, fresh = false) {
  const raw = fresh ? await getSetting(appSetting) : await getCachedSetting(appSetting);
  if (!last || last.raw !== raw) last = { raw, enabled: readAppState(raw).enabled };
  return last.enabled.includes(id);
}

// Only a confirmed empty setup may skip settlement. Keep scheduling it after
// the first installation, even when the administrator later removes commerce.
export const unusedCommerceKey = "panelCommerceUnusedV1";
export async function needsCommerceMaintenance() {
  return (await getCachedSetting(unusedCommerceKey)) !== "true";
}

const routers: Record<string, AppId> = {
  plans: "commerce", billing: "commerce", trafficBilling: "commerce", payment: "payments",
  operations: "operations", supportTickets: "tickets", announcements: "announcements",
  affiliates: "affiliates", lookingGlass: "lookingGlass", discord: "messaging", telegram: "messaging",
};

export function requiredApp(path: string): AppId | undefined {
  // Keep release notices, historical orders and settlement available.
  if (["announcements.upgradePopup", "announcements.dismiss", "payment.availableMethods", "payment.myOrders", "payment.myOrdersPage",
    "payment.queryOrder", "payment.resumeOrder", "telegram.loginStatus", "discord.loginStatus"].includes(path)) return;
  if (path === "system.listAiModels") return "messaging";
  if (/^users\.(?:get|set)TrafficBillingPermissions$/.test(path)) return "commerce";
  const group = path.split(".", 1)[0];
  return Object.hasOwn(routers, group) ? routers[group] : undefined;
}
