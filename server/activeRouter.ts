import { router, protectedProcedure, publicProcedure } from "./_core/trpc";
import type { AppRouter } from "./routers";
import { hasLocalSetupCompleteMarker } from "./setupState";
import { hasAdminUser } from "./db";
import { coreRouters } from "./coreRouters";
import { getCachedSetting } from "./repositories/settingsRepository";
import { appSetting, readAppState, type AppId } from "../shared/panelApps";
import { loadService, packageGeneration } from "./appPackages";
import { paymentHistoryRouter } from "./paymentCore";
import { releaseNotices } from "./releaseNotices";

declare const __PACKAGED_APPS__: boolean;
const fallback = {
  payment: router({
    ...paymentHistoryRouter._def.record,
    availableMethods: protectedProcedure.query(() => []),
  }),
  announcements: releaseNotices,
  telegram: router({ loginStatus: publicProcedure.query(() => ({
    enabled: false, loginEnabled: false, configured: false, botUsername: "", panelPublicUrl: "",
  })) }),
  discord: router({ loginStatus: publicProcedure.query(() => ({ enabled: false, botId: "" })) }),
};

async function assemble(enabled: AppId[]) {
  const modules = await Promise.all(enabled.map(async id => {
    try { return (await loadService(id)).routes; }
    catch (error) {
      // A missing optional package must not lock administrators out of the panel.
      console.warn("[Apps] Cannot activate", id, error instanceof Error ? error.message : String(error));
      return {};
    }
  }));
  return router(Object.assign({}, coreRouters, fallback, ...modules)) as unknown as AppRouter;
}

// Capture one immutable route table per request, including batched calls.
// Permissions and app state are checked again inside the actual procedures.
let current: { key: string; router: Promise<AppRouter> } | undefined;
export async function getActiveRouter(): Promise<AppRouter> {
  if (typeof __PACKAGED_APPS__ === "undefined" || !__PACKAGED_APPS__) {
    return (await import("./routers")).appRouter;
  }
  // Initial setup can run before a database is connected or configured.
  let raw: string | null | undefined;
  try {
    raw = await getCachedSetting(appSetting);
  } catch (error) {
    if (hasLocalSetupCompleteMarker()) throw error;
    return assemble([]);
  }
  const key = packageGeneration + "/" + (raw ?? "legacy");
  if (current?.key === key) return current.router;
  if (raw == null && !hasLocalSetupCompleteMarker() && !await hasAdminUser()) return assemble([]);
  current = { key, router: assemble(readAppState(raw).enabled) };
  return current.router;
}
