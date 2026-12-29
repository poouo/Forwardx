// Shared by the release packager, the administrator and the runtime gates.
export const appIds = ["commerce", "payments", "operations", "tickets", "announcements", "affiliates", "lookingGlass", "messaging"] as const;
export type AppId = typeof appIds[number];

export const apps: Record<AppId, { name: string; description: string; pages: string[]; paths: string[]; requires?: AppId }> = {
  commerce: { name: "套餐与账单", description: "套餐管理、商店、订阅、余额、兑换及流量计费", pages: ["Plans", "Billing", "TrafficBilling", "Store", "Subscriptions", "Wallet"], paths: ["/plans", "/billing", "/traffic-billing", "/store", "/subscriptions", "/wallet"] },
  payments: { name: "在线支付", description: "支付渠道、充值和订单管理", pages: ["Payments"], paths: ["/payments"], requires: "commerce" },
  operations: { name: "运维看板", description: "主机监控、运维统计与日报", pages: ["Operations"], paths: ["/operations"] },
  tickets: { name: "工单支持", description: "问题提交、回复、附件与未读提醒", pages: ["SupportTickets"], paths: ["/tickets"] },
  announcements: { name: "公告", description: "公告发布、定时发布与首页弹窗", pages: ["Announcements"], paths: ["/announcements"] },
  affiliates: { name: "推广返佣", description: "邀请关系、佣金及推广管理", pages: ["Affiliates"], paths: ["/affiliate-management", "/affiliates"], requires: "commerce" },
  lookingGlass: { name: "网络测试", description: "从主机发起网络诊断", pages: ["LookingGlass"], paths: ["/looking-glass"] },
  messaging: { name: "通知与 AI 助手", description: "Telegram、Discord 机器人与 AI 模型配置", pages: ["SettingsIntegrations"], paths: ["/settings?tab=telegram"] },
};

export function appForPath(path: string) {
  return appIds.find(id => apps[id].paths.includes(path));
}
export function appForPage(page: string) {
  return appIds.find(id => apps[id].pages.includes(page));
}

export interface AppState {
  installed: AppId[];
  enabled: AppId[];
}
export const appSetting = "panelAppsV1";
export const liteApps: AppState = { installed: [], enabled: [] };

/**
 * Build the initial optional-app state selected during first-run setup.
 * Omitting the selection preserves the current lightweight default. Dependencies
 * are validated here as well as in the application-center mutation so setup
 * cannot create an unusable state through a forged request.
 */
export function createInitialAppState(selected?: readonly AppId[]): AppState {
  if (selected === undefined) return { installed: [], enabled: [] };
  const chosen = new Set(selected);
  for (const id of [...chosen]) {
    let dependency = apps[id].requires;
    while (dependency) {
      chosen.add(dependency);
      dependency = apps[dependency].requires;
    }
  }
  const installed = appIds.filter(id => chosen.has(id));
  return { installed, enabled: [...installed] };
}

// Pre-module databases have no key, including installations whose original
// setupDataChoice was "new-panel". Never infer an upgrade from today's counts.
export function readAppState(raw: string | null | undefined): AppState {
  if (raw == null) return { installed: [...appIds], enabled: [...appIds] };
  const state = JSON.parse(raw);
  if (!Array.isArray(state?.installed) || !Array.isArray(state.enabled)) throw new Error("应用配置损坏，请恢复备份");
  const installed = appIds.filter(id => state.installed.includes(id));
  const enabled = installed.filter(id => state.enabled.includes(id) &&
    (!apps[id].requires || installed.includes(apps[id].requires!) && state.enabled.includes(apps[id].requires)));
  return { installed, enabled };
}

export type AppAction = "install" | "enable" | "disable" | "uninstall";
export function changeApp(state: AppState, id: AppId, action: AppAction): AppState {
  const installed = new Set(state.installed);
  const enabled = new Set(state.enabled);
  if (action === "install" || action === "enable") {
    const dep = apps[id].requires;
    if (dep && !enabled.has(dep)) throw new Error("请先安装并启用" + apps[dep].name);
    if (action === "enable" && !installed.has(id)) throw new Error("请先下载安装");
    installed.add(id);
    enabled.add(id);
  } else {
    const child = appIds.find(other => apps[other].requires === id &&
      (action === "disable" ? enabled : installed).has(other));
    if (child) throw new Error("请先停用或卸载" + apps[child].name);
    enabled.delete(id);
    if (action === "uninstall") installed.delete(id);
  }
  return { installed: [...installed], enabled: [...enabled] };
}

export const maxAppBytes = 16 * 1024 * 1024;
export type AppPart = { offset: number; bytes: number; sha256: string };
export type AppPack = {
  name: string;
  sha256: string;
  bytes: number;
  files: string[];
  entry: AppPart;
  geo?: Record<4 | 6, AppPart>;
};
export type AppCatalog = Record<AppId, AppPack>;
