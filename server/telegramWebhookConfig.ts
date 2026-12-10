import { createHmac } from "node:crypto";
import { notificationSettings } from "./notificationSettings";

export const TELEGRAM_WEBHOOK_PATH = "/api/telegram/webhook";

export function telegramWebhookUrl(publicUrl: string) {
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !["", "443", "80", "88", "8443"].includes(url.port)) return null;
    return new URL(TELEGRAM_WEBHOOK_PATH, url).href;
  } catch {
    return null;
  }
}

export function telegramWebhookConfig(settings: Record<string, string | null>) {
  if (settings.telegramUpdateMode !== "webhook") return null;
  const { active, token, panelPublicUrl } = notificationSettings(settings, "telegram");
  if (!active) return null;
  const url = telegramWebhookUrl(panelPublicUrl);
  if (!url) throw new Error("Telegram Webhook 需要有效的面板公开 HTTPS 地址，端口须为 443、80、88 或 8443。");
  const secret = createHmac("sha256", token).update(`forwardx-telegram-webhook:${url}`).digest("hex");
  return { token, url, secret };
}

export type TelegramWebhookConfig = NonNullable<ReturnType<typeof telegramWebhookConfig>>;
