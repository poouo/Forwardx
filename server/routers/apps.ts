import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { marketModule, marketSelection } from "../market";
import { appIds, maxAppBytes, appSetting, changeApp, readAppState } from "../../shared/panelApps";
import { getAllSettings, setSettings } from "../repositories/settingsRepository";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { compatibilityPack, installPack, packageInfo, packageAvailability, removePack } from "../appPackages";
import { normalizeSidebarMenuSettings, sidebarMenuKeysForApp } from "../../shared/sidebarMenu";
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
      packages: appIds.map(id => ({ id, ...packageInfo(id), ...packageAvailability(id), origin: settings["appOrigin:" + id] ?? null })),
    };
  }),
  offline: adminProcedure.input(app).mutation(async ({ input }) => ({
    name: packageInfo(input).name, data: (await compatibilityPack(input)).toString("base64"),
  })),
  change: adminProcedure.input(z.object({
    id: app, action: z.enum(["install", "enable", "disable", "uninstall"]),
    data: z.string().max(4 * Math.ceil(maxAppBytes / 3)).optional(),
    local: z.boolean().optional(), market: marketSelection.optional(),
  })).mutation(async ({ input: { id, action, data, local, market } }) => {
    const downloaded = market && action === "install" ? await marketModule(market, id) : undefined;
    return withKeyedTaskLock("system-settings:sidebarMenu", async () => {
      const settings = await getAllSettings();
      const before = readAppState(settings[appSetting]);
      const after = changeApp(before, id, action);
      if (action === "enable" && !packageAvailability(id).available) throw new Error("请重新下载当前版本的应用包");
      if (action === "install") await installPack(id, downloaded?.bytes ?? data, local);
      const patch: Record<string, string | null> = { [appSetting]: JSON.stringify(after) };
      if (action === "install") patch["appOrigin:" + id] = downloaded?.origin ?? (data !== undefined ? "离线导入" : local ? "本机离线源" : "官方市场 · GitHub");
      if (action === "uninstall") patch["appOrigin:" + id] = null;
      if (action === "install" && id === "commerce") patch[unusedCommerceKey] = "false";
      if (action === "install" && !before.installed.includes(id)) {
        // Explicit installation should expose an otherwise hidden default menu.
        let menu = normalizeSidebarMenuSettings();
        try { menu = normalizeSidebarMenuSettings(JSON.parse(settings.sidebarMenu || "{}")); }
        catch { /* A malformed menu should not prevent restoring an app. */ }
        for (const key of sidebarMenuKeysForApp(id)) menu[key] = true;
        patch.sidebarMenu = JSON.stringify(menu);
      }
      await setSettings(patch);
      if (action === "uninstall") await removePack(id);
      if (id === "messaging" && !isDevPanelMode()) {
        await syncMessaging(after.enabled.includes(id)).catch(() => console.warn("[Apps] Check messaging configuration"));
      }
      return after;
    });
  }),
});
