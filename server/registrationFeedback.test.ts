import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("duplicate registration confirms the account only after verifying the email address", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "forwardx-registration-feedback-"));
  const sqlitePath = path.join(directory, "test.db");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = sqlitePath;
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: sqlitePath } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    const { getUserByUsername, setSetting } = await import("./db");
    const { authRouter } = await import("./routers/auth");
    const caller = authRouter.createCaller({ user: null, req: { headers: {}, ip: "192.0.2.10" }, res: {} } as any);
    const account = { username: "member@example.test", password: "test-password" };
    await setSetting("authCaptchaEnabled", "false");
    await caller.register(account);
    await assert.rejects(() => caller.register(account), {
      code: "BAD_REQUEST",
      message: "无法完成注册。如果该邮箱已注册，请直接登录或找回密码。",
    });

    const nodemailer = (await import("nodemailer")).default;
    let emailCode = "";
    t.mock.method(nodemailer, "createTransport", () => ({
      sendMail: async ({ text }: { text: string }) => {
        emailCode = /\b\d{6}\b/.exec(text)?.[0] ?? "";
        return { messageId: "fixture" };
      },
      close() {},
    }));
    await setSetting("emailEnabled", "true");
    await setSetting("emailVerifyRegistration", "true");
    await setSetting("emailHost", "smtp.example.test");
    await setSetting("emailFrom", "sender@example.test");
    await caller.sendEmailCode({ email: account.username });
    assert.match(emailCode, /^\d{6}$/);
    const email = account.username.toUpperCase();
    const otherEmail = "another@example.test";
    await assert.rejects(() => caller.register({ ...account, email: otherEmail, emailCode }), /验证邮箱必须和用户名邮箱一致/);
    await assert.rejects(() => caller.register({ ...account, email, emailCode: "invalid" }), /邮箱验证码错误或已过期/);
    await assert.rejects(() => caller.register({ ...account, email, emailCode }), {
      code: "CONFLICT",
      message: "该邮箱已注册，请直接登录或找回密码。",
    });
    await assert.rejects(() => caller.register({ ...account, email, emailCode }), /邮箱验证码错误或已过期/);
    assert.equal((await getUserByUsername(account.username))?.emailVerified, false);

    await caller.sendEmailCode({ email: otherEmail });
    await caller.register({ ...account, username: otherEmail, email: otherEmail, emailCode });
    assert.equal((await getUserByUsername(otherEmail))?.emailVerified, true);
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
