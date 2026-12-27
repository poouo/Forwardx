import { loadService } from "./appPackages";
import { appEnabled } from "./panelApps";
import { getAllSettings, setSettings } from "./repositories/settingsRepository";

declare const __PACKAGED_APPS__: boolean;
type Bots = typeof import("./modules/messaging").bots;
let running: Bots | undefined;

// The core has no static reference to either bot or its command handlers.
export async function messagingBots(): Promise<Bots> {
  if (!await appEnabled("messaging")) throw new Error("请先安装并启用通知与 AI 助手");
  if (running) return running;
  const entry = typeof __PACKAGED_APPS__ !== "undefined" && __PACKAGED_APPS__
    ? await loadService("messaging")
    : await import("./modules/messaging");
  if (!entry.bots) throw new Error("通知模块不完整");
  return running = entry.bots;
}

export async function syncMessaging(enabled: boolean) {
  if (!enabled) {
    const previous = running;
    running = undefined;
    if (previous) {
      previous.stopDiscordBot();
      // Reconcile against the persisted disabled state to cancel polling and retries.
      await previous.startTelegramBot();
    }
    return;
  }
  const bots = await messagingBots();
  await Promise.all([bots.startTelegramBot(), bots.startDiscordBot()]);
}

export function discordConnectionStatus() {
  return running?.discordConnectionStatus() ?? { connected: false, queued: 0 };
}

export async function saveTelegramDeliverySettings(buildPatch: Parameters<Bots["saveTelegramDeliverySettings"]>[0]) {
  if (await appEnabled("messaging")) return (await messagingBots()).saveTelegramDeliverySettings(buildPatch);
  // The public URL is also a standalone core setting.
  const { panelPublicUrl } = buildPatch(await getAllSettings());
  if (panelPublicUrl !== undefined) await setSettings({ panelPublicUrl });
}

export async function sendTelegramMessage(...args: Parameters<Bots["sendTelegramMessage"]>) {
  return (await messagingBots()).sendTelegramMessage(...args);
}
