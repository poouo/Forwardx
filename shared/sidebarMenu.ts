import type { AppId } from "./panelApps";

export const SIDEBAR_MENU_KEYS = [
  "dashboard",
  "operations",
  "announcements",
  "tickets",
  "affiliates",
  "profile",
  "payments",
  "billing",
  "plans",
  "users",
  "plugins",
  "lookingGlass",
  "settings",
] as const;

export type SidebarMenuKey = typeof SIDEBAR_MENU_KEYS[number];
export type SidebarMenuSettings = Record<SidebarMenuKey, boolean>;

/**
 * Optional applications own these entries. Keeping this mapping next to the
 * shared menu definitions makes the settings dialog and the actual sidebar
 * use the same installation gate.
 */
export const SIDEBAR_MENU_APP_REQUIREMENTS: Partial<Record<SidebarMenuKey, AppId>> = {
  operations: "operations",
  announcements: "announcements",
  tickets: "tickets",
  affiliates: "affiliates",
  payments: "payments",
  billing: "commerce",
  plans: "commerce",
  lookingGlass: "lookingGlass",
};

export function sidebarMenuRequiredApp(key: SidebarMenuKey): AppId | undefined {
  return SIDEBAR_MENU_APP_REQUIREMENTS[key];
}

/**
 * Hide switches for applications that are not installed and enabled. An
 * omitted list means the app state is still loading, so retain the existing
 * menu list until the server response arrives.
 */
export function filterSidebarMenuKeysByApps(enabledApps?: readonly AppId[] | null): SidebarMenuKey[] {
  if (enabledApps == null) return [...SIDEBAR_MENU_KEYS];
  const enabled = new Set(enabledApps);
  return SIDEBAR_MENU_KEYS.filter((key) => {
    const required = sidebarMenuRequiredApp(key);
    return !required || enabled.has(required);
  });
}

/** Return the menu entries that should become visible after an app install. */
export function sidebarMenuKeysForApp(id: AppId): SidebarMenuKey[] {
  if (id === "commerce") return ["plans", "billing"];
  return SIDEBAR_MENU_KEYS.filter((key) => sidebarMenuRequiredApp(key) === id);
}

export const SIDEBAR_MENU_LABELS: Record<SidebarMenuKey, string> = {
  dashboard: "仪表盘",
  operations: "运维看板",
  announcements: "公告",
  tickets: "工单支持",
  affiliates: "推广返佣",
  profile: "个人资料",
  payments: "支付对接",
  billing: "账单与兑换",
  plans: "套餐管理",
  users: "用户管理",
  plugins: "插件管理",
  lookingGlass: "网络测试",
  settings: "系统设置",
};

export function getSidebarMenuLabel(key: SidebarMenuKey, isAdmin = false): string {
  return key === "affiliates" && isAdmin ? "推广管理" : SIDEBAR_MENU_LABELS[key];
}

// Visibility is independent of role, feature enablement and historical records.
export function isSidebarMenuVisible(settings: SidebarMenuSettings, key?: SidebarMenuKey): boolean {
  return !key || settings[key] !== false;
}

export const DEFAULT_SIDEBAR_MENU_SETTINGS: SidebarMenuSettings = SIDEBAR_MENU_KEYS.reduce((acc, key) => {
  acc[key] = key !== "plugins" && key !== "tickets" && key !== "affiliates";
  return acc;
}, {} as SidebarMenuSettings);

export function normalizeSidebarMenuSettings(input?: Partial<Record<string, unknown>> | null): SidebarMenuSettings {
  const output: SidebarMenuSettings = { ...DEFAULT_SIDEBAR_MENU_SETTINGS };
  if (!input || typeof input !== "object") return output;
  for (const key of SIDEBAR_MENU_KEYS) {
    const value = input[key];
    if (typeof value === "boolean") output[key] = value;
  }
  return output;
}
