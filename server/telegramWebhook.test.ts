import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Telegram switches delivery modes and authenticates and deduplicates webhook updates", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "forwardx-tg-webhook-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import express from "express";
      import { once } from "node:events";
      import { connectDatabase, closeDatabase } from "./server/dbRuntime.ts";
      import { ensureDatabaseSchema } from "./server/dbSchema.ts";
      import { getSetting } from "./server/db.ts";
      import { systemRouter } from "./server/_core/systemRouter.ts";
      import { telegramRouter } from "./server/routers/telegram.ts";
      import { telegramWebhookRouter } from "./server/telegramWebhookRoutes.ts";
      const localFetch = globalThis.fetch;
      const calls = [];
      let registration = null;
      let rejectRegistration = false;
      globalThis.fetch = async (url, options) => {
        if (new URL(url).hostname !== "api.telegram.org") return localFetch(url, options);
        const method = new URL(url).pathname.split("/").at(-1);
        const body = JSON.parse(options.body);
        calls.push(method);
        if (method === "getUpdates") {
          return new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
        }
        if (method === "setWebhook") {
          if (rejectRegistration) return Response.json({ ok: false, description: "Webhook denied" }, { status: 400 });
          registration = body;
        }
        if (method === "deleteWebhook") {
          assert.equal(body.drop_pending_updates, false);
          registration = null;
        }
        const result = method === "getWebhookInfo"
          ? { url: registration?.url || "", pending_update_count: 0 }
          : method === "getMe" ? { username: "test_bot" } : true;
        return Response.json({ ok: true, result });
      };
      const callerContext = role => ({ user: { id: 1, role, username: role }, req: { headers: {} }, res: {} });
      const admin = systemRouter.createCaller(callerContext("admin"));
      const bot = telegramRouter.createCaller(callerContext("admin"));
      const ordinary = telegramRouter.createCaller(callerContext("user"));
      const app = express();
      app.use(telegramWebhookRouter);
      const listener = app.listen(0, "127.0.0.1");
      await once(listener, "listening");
      const callback = "http://127.0.0.1:" + listener.address().port + "/api/telegram/webhook";
      const command = { update_id: 73, message: { message_id: 12, chat: { id: 123456, type: "private" }, from: { id: 123456 }, text: "/start" } };
      const deliver = (secret, body = command) => localFetch(callback, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
        body: JSON.stringify(body),
      });
      await connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      try {
        await ensureDatabaseSchema();
        assert.equal((await admin.getSettings()).telegram.updateMode, "polling");
        await admin.updateSettings({ telegram: { enabled: true, botToken: "123456:webhook-test-token" } });
        assert.equal(calls.filter(method => method === "getUpdates").length, 1);
        await assert.rejects(admin.updateSettings({ panelPublicUrl: "http://panel.example.test", telegram: { updateMode: "webhook" } }), /HTTPS/);
        await admin.updateSettings({ panelPublicUrl: "https://panel.example.test" });
        rejectRegistration = true;
        await assert.rejects(admin.updateSettings({ telegram: { updateMode: "webhook" } }), /Webhook denied/);
        assert.equal(await getSetting("telegramUpdateMode"), null);
        rejectRegistration = false;
        await admin.updateSettings({ telegram: { updateMode: "webhook" } });
        assert.equal(registration.url, "https://panel.example.test/api/telegram/webhook");
        assert.equal(registration.drop_pending_updates, false);
        assert.match(registration.secret_token, /^[0-9a-f]{64}$/);
        assert.equal((await bot.webhookStatus()).registered, true);
        await assert.rejects(ordinary.webhookStatus(), error => error.code === "FORBIDDEN");
        const secret = registration.secret_token;
        assert.equal((await deliver("0".repeat(64))).status, 403);
        assert.equal((await deliver(secret, { update_id: -1 })).status, 400);
        const replies = await Promise.all([deliver(secret), deliver(secret)]);
        assert.deepEqual(replies.map(reply => reply.status), [204, 204]);
        assert.equal((await deliver(secret)).status, 204);
        assert.equal(calls.filter(method => method === "sendMessage").length, 1);
        assert.equal(calls.filter(method => method === "getUpdates").length, 1);
        await admin.updateSettings({ panelPublicUrl: "https://new-panel.example.test" });
        assert.equal(registration.url, "https://new-panel.example.test/api/telegram/webhook");
        assert.equal((await deliver(secret)).status, 403);
        const updatedSecret = registration.secret_token;
        await admin.updateSettings({ telegram: { updateMode: "polling" } });
        assert.equal(registration, null);
        assert.equal((await deliver(updatedSecret)).status, 403);
        assert.equal(calls.filter(method => method === "getUpdates").length, 2);
        await admin.updateSettings({ telegram: { updateMode: "webhook" } });
        await admin.updateSettings({ notificationChannel: "discord" });
        assert.equal(registration, null);
        await admin.updateSettings({ notificationChannel: "telegram" });
        assert.ok(registration);
      } finally {
        rejectRegistration = false;
        try { await admin.updateSettings({ telegram: { enabled: false } }); }
        finally { listener.close(); await closeDatabase(); }
      }
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "panel.db"), FORWARDX_LOG_DIR: path.join(directory, "logs"), TELEGRAM_BOT_TOKEN: "", TELEGRAM_BOT_POLLING: "true", DISCORD_BOT_TOKEN: "", JWT_SECRET: "telegram-webhook-test-secret-of-32-characters" },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
