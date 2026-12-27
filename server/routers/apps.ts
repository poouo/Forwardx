import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { appIds, maxAppBytes, appSetting, changeApp, readAppState } from "../../shared/panelApps";
import { getAllSettings, setSettings } from "../repositories/settingsRepository";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { compatibilityPack, installPack, packageInfo, packageAvailability, removePack } from "../appPackages";
import { normalizeSidebarMenuSettings } from "../../shared/sidebarMenu";
import { unusedCommerceKey } from "../panelApps";
import { syncMessaging } from "../messagingRuntime";
import { isDevPanelMode } from "../devPanel";

const app = z.enum(appIds);
export const appsRouter = router({
  list: adminProcedure.query(async () => {
    const settings = await getAllSettings();
    const state = readAppState(settings[appSetting]);
    return {
      ...state, legacy: settings[appSetting] == null,
      packages: appIds.map(id => ({ id, ...packageInfo(id), ...packageAvailability(id) })),
    };
  }),
  offline: adminProcedure.input(app).mutation(async ({ input }) => ({
    name: packageInfo(input).name, data: (await compatibilityPack(input)).toString("base64"),
  })),
  change: adminProcedure.input(z.object({
    id: app, action: z.enum(["install", "enable", "disable", "uninstall"]),
    data: z.string().max(4 * Math.ceil(maxAppBytes / 3)).optional(),
    local: z.boolean().optional(),
  })).mutation(({ input: { id, action, data, local } }) => withKeyedTaskLock("system-settings:sidebarMenu", async () => {
    const settings = await getAllSettings();
    const before = readAppState(settings[appSetting]);
    const after = changeApp(before, id, action);
    if (action === "enable" && !packageAvailability(id).available) throw new Error("请重新下载当前版本的应用包");
    if (action === "install") await installPack(id, data, local);
    const patch: Record<string, string> = { [appSetting]: JSON.stringify(after) };
    if (action === "install" && id === "commerce") patch[unusedCommerceKey] = "false";
    if (action === "install" && !before.installed.includes(id)) {
      // Explicit installation should expose an otherwise hidden default menu.
      let menu = normalizeSidebarMenuSettings();
      try { menu = normalizeSidebarMenuSettings(JSON.parse(settings.sidebarMenu || "{}")); }
      catch { /* A malformed menu should not prevent restoring an app. */ }
      if (id === "commerce") menu.plans = menu.billing = true;
      else if (id !== "messaging") menu[id] = true;
      patch.sidebarMenu = JSON.stringify(menu);
    }
    await setSettings(patch);
    if (action === "uninstall") await removePack(id);
    if (id === "messaging" && !isDevPanelMode()) {
      await syncMessaging(after.enabled.includes(id)).catch(() => console.warn("[Apps] Check messaging configuration"));
    }
    return after;
  })),
});
