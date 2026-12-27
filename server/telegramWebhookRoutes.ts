import { Router } from "express";
import { createBoundedBodyParser, rejectRequestBody } from "./requestBodyParser";
import { messagingBots } from "./messagingRuntime";
import { TELEGRAM_WEBHOOK_PATH } from "./telegramWebhookConfig";

export const telegramWebhookRouter = Router();

telegramWebhookRouter.post(TELEGRAM_WEBHOOK_PATH, async (req, res, next) => {
  const bots = await messagingBots().catch(() => null);
  const config = bots?.authenticateTelegramWebhook(req.get("X-Telegram-Bot-Api-Secret-Token"));
  if (!config) return rejectRequestBody(req, res, 403, "INVALID_TELEGRAM_WEBHOOK_SECRET");
  if (!req.is("application/json")) return rejectRequestBody(req, res, 415, "INVALID_TELEGRAM_WEBHOOK_CONTENT_TYPE");
  res.locals.telegramWebhook = config;
  res.locals.receiveWebhook = bots!.receiveTelegramWebhook;
  next();
}, createBoundedBodyParser({ jsonLimitBytes: 256 * 1024, maxPerIp: 8 }), async (req, res) => {
  try {
    res.sendStatus(await res.locals.receiveWebhook(res.locals.telegramWebhook, req.body));
  } catch {
    res.sendStatus(503);
  }
});
