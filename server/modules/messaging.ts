import { telegramRouter } from "../routers/telegram";
import { discordRouter } from "../routers/discord";

import {
  authenticateTelegramWebhook, receiveTelegramWebhook, refreshTelegramBotProfile,
  saveTelegramDeliverySettings, sendTelegramMessage, startTelegramBot,
} from "../telegramBot";
import {
  refreshDiscordBotProfile, startDiscordBot, stopDiscordBot, resetDiscordBot,
  discordConnectionStatus, sendDiscordMessage,
} from "../discordBot";

export const bots = {
  authenticateTelegramWebhook, receiveTelegramWebhook, refreshTelegramBotProfile,
  saveTelegramDeliverySettings, sendTelegramMessage, startTelegramBot,
  refreshDiscordBotProfile, startDiscordBot, stopDiscordBot, resetDiscordBot,
  discordConnectionStatus, sendDiscordMessage,
};

export const routes = {
  telegram: telegramRouter,
  discord: discordRouter,
};
