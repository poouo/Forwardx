import type { AppId } from "@shared/panelApps";
import { trpc } from "./trpc";

// Older panel servers don't send enabledApps. Wait for the first response
// before running optional queries on a freshly installed panel.
export function usePanelApp(id: AppId) {
  const { data } = trpc.system.publicInfo.useQuery(undefined, { staleTime: 30000, refetchOnWindowFocus: false });
  return !!data && (data.enabledApps?.includes(id) ?? true);
}
