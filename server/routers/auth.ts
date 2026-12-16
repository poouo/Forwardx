import { z } from "zod";
import { randomInt } from "node:crypto";
import { bindAffiliateReferral } from "../repositories/affiliateRepository";
import { nanoid } from "nanoid";
import jwt from "jsonwebtoken";
import { ACCOUNT_DISABLED_ERR_MSG, COOKIE_NAME, SESSION_REPLACED_ERR_MSG } from "../../shared/const";
import { TRPCError } from "@trpc/server";
import { getSessionCookieOptions } from "../_core/cookies";
import { publicProcedure, protectedProcedure, router } from "../_core/trpc";
import { ENV } from "../env";
import * as db from "../db";
import { getSessionKindField, isSessionLeaseActive, parseSessionLease, resolveRequestedSessionKind, SESSION_TOKEN_TTL_MS, SESSION_TOKEN_TTL_SECONDS, stripSessionSensitiveFields, type SessionKind } from "../session";
import { revokeAuthSession } from "../repositories/sessionRepository";
import { createLoginAuthSession } from "../loginSessionService";
import { getEmailConfig, sendVerificationCode } from "../email";
import { createTotpSecret, createTotpUri, verifyTotpToken } from "../totp";
import { clearTwoFactorChallenge, createTwoFactorChallenge, getTwoFactorChallenge, recordTwoFactorChallengeFailure } from "../twoFactorChallenges";
import { clearTwoFactorSetupChallenge, clearTwoFactorSetupChallengesForUser, createTwoFactorSetupChallenge, getTwoFactorSetupChallenge } from "../twoFactorSetupChallenges";
import { authCaptcha, CaptchaRefreshRateLimitError } from "../authCaptcha";
import { getAuthCaptchaConfig } from "../authCaptchaConfig";
import {
  authRateLimitState,
  clearAuthAccountFailures,
  clearTwoFactorChallengeIssueHistory,
  recordPasswordFailure,
  recordTwoFactorFailure,
  recordTwoFactorChallengeIssue,
  twoFactorChallengeIssueState,
} from "../authRateLimit";
import { pruneMapEntries, setBoundedMapValue } from "../boundedCache";
import { getNotificationSettings } from "../notificationSettings";
import { normalizeRuleTableLayout, ruleTableLayoutSchema } from "../../shared/ruleTableLayout";
import { normalizeHostTableLayout, hostTableLayoutSchema } from "../../shared/hostTableLayout";
import { getPasswordRecoveryOptions, passwordRecovery } from "../passwordRecovery";

const emailCodeStore = new Map<string, { code: string; expiresAt: number; lastSentAt: number; attempts: number }>();
const emailSendIpStore = new Map<string, LoginFailEntry>();
const EMAIL_CODE_TTL_MS = 5 * 60 * 1000;
const EMAIL_CODE_COOLDOWN_MS = 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_IP_WINDOW_MS = 30 * 60 * 1000;
const EMAIL_CODE_IP_MAX_PER_WINDOW = 10;
const EMAIL_AUTH_STORE_MAX_KEYS = 50_000;
const TWO_FACTOR_ISSUER = "ForwardX";
const DISPLAY_NAME_MAX_LENGTH = 24;

function registrationConflict(verifiedEmail: boolean) {
  return new TRPCError({
    code: verifiedEmail ? "CONFLICT" : "BAD_REQUEST",
    message: verifiedEmail
      ? "该邮箱已注册，请直接登录或找回密码。"
      : "无法完成注册。如果该邮箱已注册，请直接登录或找回密码。",
  });
}

type LoginFailEntry = { count: number; lastFailAt: number };

function recordPasswordFail(ip: string, username: string) {
  recordPasswordFailure(ip, username);
  authCaptcha.recordLoginFailure(ip, username);
}

function recordTwoFactorFail(ip: string, username: string) {
  recordTwoFactorFailure(ip, username);
}

function loginRateLimitState(ip: string, username: string) {
  return authRateLimitState(ip, username);
}

function clearLoginFail(ip: string, username: string) {
  clearAuthAccountFailures(ip, username);
  clearTwoFactorChallengeIssueHistory(ip, username);
  authCaptcha.clearLoginCaptchaRequirement(ip, username);
}

function recordEmailSend(ip: string) {
  const now = Date.now();
  const entry = emailSendIpStore.get(ip);
  if (entry && now - entry.lastFailAt < EMAIL_CODE_IP_WINDOW_MS) {
    entry.count += 1;
    entry.lastFailAt = now;
    setBoundedMapValue(emailSendIpStore, ip, entry, EMAIL_AUTH_STORE_MAX_KEYS);
  } else {
    setBoundedMapValue(emailSendIpStore, ip, { count: 1, lastFailAt: now }, EMAIL_AUTH_STORE_MAX_KEYS);
  }
}

function isEmailSendRateLimited(ip: string) {
  const entry = emailSendIpStore.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.lastFailAt >= EMAIL_CODE_IP_WINDOW_MS) {
    emailSendIpStore.delete(ip);
    return false;
  }
  return entry.count >= EMAIL_CODE_IP_MAX_PER_WINDOW;
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export function pruneEmailAuthStores(now = Date.now()) {
  pruneMapEntries(emailCodeStore, (entry) => entry.expiresAt <= now);
  pruneMapEntries(emailSendIpStore, (entry) => now - entry.lastFailAt >= EMAIL_CODE_IP_WINDOW_MS);
}

function maskIdentifier(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return "unknown";
  const [name, domain] = text.split("@");
  if (domain) {
    const visible = name.length <= 2 ? `${name[0] || "*"}*` : `${name.slice(0, 2)}***`;
    return `${visible}@${domain}`;
  }
  if (text.length <= 3) return `${text[0] || "*"}***`;
  return `${text.slice(0, 2)}***${text.slice(-1)}`;
}

function getRequestIp(ctx: { req: { ip?: string; socket: { remoteAddress?: string } } }) {
  return ctx.req.ip || ctx.req.socket.remoteAddress || "unknown";
}

export async function issueLoginSession(ctx: any, user: any, sessionKind: SessionKind, mobile?: boolean) {
  if (user?.accountEnabled === false) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
  }
  const sid = nanoid(24);
  await createLoginAuthSession({
    userId: user.id,
    sid,
    kind: sessionKind,
    expiresAt: new Date(Date.now() + SESSION_TOKEN_TTL_MS),
  });
  const token = jwt.sign({ userId: user.id, sid, kind: sessionKind }, ENV.cookieSecret, { expiresIn: SESSION_TOKEN_TTL_SECONDS });
  ctx.res.cookie(COOKIE_NAME, token, getSessionCookieOptions(ctx.req));
  return { ...stripSessionSensitiveFields(user), mobileToken: mobile ? token : null };
}

async function createLoginSession(ctx: any, user: any, mobile?: boolean) {
  const sessionKind = resolveRequestedSessionKind(ctx.req, mobile);
  return issueLoginSession(ctx, user, sessionKind, mobile);
}

function sanitizeUser(user: any) {
  return stripSessionSensitiveFields(user);
}

function parseEmailWhitelist(value?: string | null) {
  const items = String(value || "")
    .split(/[,，]/)
    .map((item) => item.trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, ""))
    .filter(Boolean)
    .filter((item) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(item));
  return [...new Set(items)];
}

export function ensureAllowedEmail(email: string, config: Awaited<ReturnType<typeof getEmailConfig>>) {
  const normalized = normalizeEmail(email);
  if (!z.string().email().safeParse(normalized).success) {
    throw new Error("邮箱格式不正确");
  }
  if (!config.whitelistEnabled) return normalized;
  const whitelist = parseEmailWhitelist(config.whitelist);
  if (!whitelist.length) return normalized;
  const domain = normalized.split("@")[1] || "";
  if (!whitelist.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))) {
    throw new Error("该邮箱后缀不在注册白名单内");
  }
  return normalized;
}

function generateEmailCode() {
  return String(randomInt(100000, 1000000));
}

function verifyEmailCode(email: string, code?: string) {
  const key = normalizeEmail(email);
  const entry = emailCodeStore.get(key);
  if (!entry) return false;
  if (entry.expiresAt < Date.now()) {
    emailCodeStore.delete(key);
    return false;
  }
  const ok = entry.code === String(code || "").trim();
  if (ok) emailCodeStore.delete(key);
  else {
    entry.attempts += 1;
    if (entry.attempts >= EMAIL_CODE_MAX_ATTEMPTS) emailCodeStore.delete(key);
  }
  return ok;
}

export const authRouter = router({
  passwordRecoveryOptions: publicProcedure.query(async ({ ctx }) => {
    ctx.res.setHeader?.("Cache-Control", "no-store");
    const { email, telegram } = await getPasswordRecoveryOptions();
    return { email, telegram };
  }),
  requestPasswordRecovery: publicProcedure
    .input(z.object({ identifier: z.string().trim().min(1, "请输入用户名或邮箱").max(254), channel: z.enum(["email", "telegram"]) }))
    .mutation(({ input, ctx }) => {
      ctx.res.setHeader?.("Cache-Control", "no-store");
      return passwordRecovery.request(input.identifier, input.channel, getRequestIp(ctx));
    }),
  resetPasswordWithToken: publicProcedure
    .input(z.object({ token: z.string().min(1).max(2048), newPassword: z.string().min(6, "密码至少6个字符").max(128, "密码最多128个字符") }))
    .mutation(async ({ input, ctx }) => {
      ctx.res.setHeader?.("Cache-Control", "no-store");
      const result = await passwordRecovery.reset(input.token, input.newPassword, getRequestIp(ctx));
      ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
      return result;
    }),
  me: publicProcedure.query(({ ctx }) => {
    if (!ctx.user) {
      if (ctx.authFailureReason === "session_replaced" || ctx.authFailureReason === "account_disabled") {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: ctx.authFailureReason === "session_replaced" ? SESSION_REPLACED_ERR_MSG : ACCOUNT_DISABLED_ERR_MSG,
        });
      }
      return null;
    }
    if ((ctx.user as any).accountEnabled === false) {
      ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
      throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
    }
    return { ...sanitizeUser(ctx.user), impersonation: ctx.impersonation
      ? { actorName: ctx.impersonation.actorName, expiresAt: ctx.impersonation.expiresAt } : null };
  }),

  createCaptcha: publicProcedure
    .input(z.object({ purpose: z.enum(["login", "register"]) }))
    .mutation(async ({ input, ctx }) => {
      const config = await getAuthCaptchaConfig();
      if (!config.enabled || config.provider !== "image") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "验证码方式已更改，请刷新页面" });
      }
      ctx.res.setHeader?.("Cache-Control", "no-store");
      try {
        return authCaptcha.createImageChallenge(getRequestIp(ctx), input.purpose);
      } catch (error) {
        if (error instanceof CaptchaRefreshRateLimitError) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `CAPTCHA_REFRESH_RATE_LIMITED:${error.retryAfterSeconds}`,
          });
        }
        throw error;
      }
    }),

  emailConfig: publicProcedure.query(async () => {
    const config = await getEmailConfig();
    const registrationEnabled = (await db.getSetting("registrationEnabled")) !== "false";
    const captcha = await getAuthCaptchaConfig();
    return { verifyRegistration: config.enabled && config.verifyRegistration, registrationEnabled, authCaptchaEnabled: captcha.enabled, authCaptchaProvider: captcha.provider };
  }),

  sendEmailCode: publicProcedure
    .input(z.object({ email: z.string().email("邮箱格式不正确") }))
    .mutation(async ({ input, ctx }) => {
      const registrationEnabled = (await db.getSetting("registrationEnabled")) !== "false";
      if (!registrationEnabled) {
        console.warn(`[Auth] Email verification rejected registration disabled target=${maskIdentifier(input.email)} ip=${getRequestIp(ctx)}`);
        throw new Error("当前注册未开放，请联系管理员");
      }
      const config = await getEmailConfig();
      if (!config.enabled || !config.verifyRegistration) {
        console.info(`[Auth] Email verification skipped ip=${getRequestIp(ctx)}`);
        return { skipped: true };
      }
      const ip = getRequestIp(ctx);
      if (isEmailSendRateLimited(ip)) {
        console.warn(`[Auth] Email verification rate limited target=${maskIdentifier(input.email)} ip=${ip}`);
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "EMAIL_RATE_LIMITED" });
      }
      const email = ensureAllowedEmail(input.email, config);
      const existing = emailCodeStore.get(email);
      if (existing?.lastSentAt && Date.now() - existing.lastSentAt < EMAIL_CODE_COOLDOWN_MS) {
        throw new Error("验证码发送过于频繁，请稍后再试");
      }
      const code = generateEmailCode();
      await sendVerificationCode(email, code);
      recordEmailSend(ip);
      const issuedAt = Date.now();
      setBoundedMapValue(emailCodeStore, email, {
        code,
        expiresAt: issuedAt + EMAIL_CODE_TTL_MS,
        lastSentAt: issuedAt,
        attempts: 0,
      }, EMAIL_AUTH_STORE_MAX_KEYS);
      console.info(`[Auth] Verification email sent target=${maskIdentifier(email)} ip=${ip}`);
      return { success: true, expiresInSeconds: 300 };
    }),

  needsCaptcha: publicProcedure
    .input(z.object({ username: z.string() }))
    .query(async ({ input, ctx }) => {
      const ip = ctx.req.ip || ctx.req.socket.remoteAddress || "unknown";
      const { enabled, provider } = await getAuthCaptchaConfig();
      return { enabled, provider, required: enabled && authCaptcha.requiresLoginCaptcha(ip, input.username) };
    }),

  login: publicProcedure
    .input(z.object({
      username: z.string().min(1, "请输入用户名"),
      password: z.string().min(1, "请输入密码"),
      captchaId: z.string().optional(),
      captchaAnswer: z.string().trim().min(1).max(12).optional(),
      capToken: z.string().trim().min(1).max(256).optional(),
      mobile: z.boolean().optional(),
      twoFactorCode: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const ip = ctx.req.ip || ctx.req.socket.remoteAddress || "unknown";
      const limited = loginRateLimitState(ip, input.username);
      if (limited.limited) {
        console.warn(`[Auth] Login rate limited username=${maskIdentifier(input.username)} ip=${ip} retryAfter=${limited.retryAfterSeconds}s`);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `LOGIN_RATE_LIMITED:${Math.ceil(limited.retryAfterSeconds / 60)}`,
        });
      }

      const captcha = await getAuthCaptchaConfig();
      const useCaptcha = captcha.enabled;
      if (useCaptcha && authCaptcha.requiresLoginCaptcha(ip, input.username)) {
        const captchaValid = await authCaptcha.verifyResponse(captcha.provider, input, ip, "login");
        if (!input.capToken && !input.captchaId && !input.captchaAnswer) {
          console.warn(`[Auth] Login requires captcha username=${maskIdentifier(input.username)} ip=${ip}`);
          throw new Error("CAPTCHA_REQUIRED");
        }
        if (!captchaValid) {
          recordPasswordFail(ip, input.username);
          console.warn(`[Auth] Login captcha failed username=${maskIdentifier(input.username)} ip=${ip}`);
          throw new Error("CAPTCHA_INVALID");
        }
      }

      const user = await db.authenticateUser(input.username, input.password);
      if (!user) {
        recordPasswordFail(ip, input.username);
        console.warn(`[Auth] Login failed username=${maskIdentifier(input.username)} ip=${ip}`);
        if (useCaptcha && authCaptcha.requiresLoginCaptcha(ip, input.username)) {
          throw new Error("CAPTCHA_REQUIRED_AFTER_FAIL");
        }
        throw new Error("用户名或密码错误");
      }
      if ((user as any).accountEnabled === false) {
        console.warn(`[Auth] Login rejected disabled userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
        throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
      }

      // authenticateUser accepts a unique email alias as well as username.
      // Recheck with the canonical account identifier so an alias cannot
      // bypass an account-wide 2FA block established by earlier attempts.
      const canonicalLimit = authRateLimitState(ip, user.username);
      if (canonicalLimit.limited) {
        console.warn(`[Auth] Login rate limited userId=${user.id} ip=${ip} retryAfter=${canonicalLimit.retryAfterSeconds}s`);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `LOGIN_RATE_LIMITED:${Math.ceil(canonicalLimit.retryAfterSeconds / 60)}`,
        });
      }

      const twoFactorEnabled = (await db.getSetting("twoFactorEnabled")) === "true";
      if (twoFactorEnabled && user.twoFactorEnabled && user.twoFactorSecret) {
        if (!input.twoFactorCode?.trim()) {
          const challengeLimit = twoFactorChallengeIssueState(ip, user.username);
          if (challengeLimit.limited) {
            console.warn(`[Auth] 2FA challenge issue rate limited userId=${user.id} ip=${ip} retryAfter=${challengeLimit.retryAfterSeconds}s`);
            throw new TRPCError({
              code: "TOO_MANY_REQUESTS",
              message: `TWO_FACTOR_CHALLENGE_RATE_LIMITED:${Math.ceil(challengeLimit.retryAfterSeconds / 60)}`,
            });
          }
          const challenge = createTwoFactorChallenge({ userId: user.id, username: user.username, mobile: input.mobile, ip, passwordHash: user.password });
          recordTwoFactorChallengeIssue(ip, user.username);
          return { twoFactorRequired: true as const, username: user.username, ...challenge };
        }
        if (!verifyTotpToken(user.twoFactorSecret, input.twoFactorCode)) {
          // Use the canonical account identifier after the password lookup so
          // email/username aliases cannot bypass the 2FA failure budget.
          recordTwoFactorFail(ip, user.username);
          console.warn(`[Auth] Login 2FA failed userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
          throw new Error("双重验证验证码错误或已过期");
        }
      }

      clearLoginFail(ip, user.username);
      console.info(`[Auth] Login success userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
      return createLoginSession(ctx, user, input.mobile);
    }),

  verifyTwoFactorLogin: publicProcedure
    .input(z.object({
      challengeId: z.string().min(16),
      code: z.string().min(6).max(12),
      mobile: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const ip = getRequestIp(ctx);
      const challenge = getTwoFactorChallenge(input.challengeId, ip);
      const limited = challenge ? authRateLimitState(ip, challenge.username) : null;
      if (limited?.limited) {
        console.warn(`[Auth] 2FA verification rate limited userId=${challenge?.userId} ip=${ip} retryAfter=${limited.retryAfterSeconds}s`);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `TWO_FACTOR_RATE_LIMITED:${Math.ceil(limited.retryAfterSeconds / 60)}`,
        });
      }
      if (!challenge) throw new Error("双重验证已过期，请重新登录");
      const user = await db.getUserById(challenge.userId);
      if (user && challenge.passwordHash && challenge.passwordHash !== user.password) {
        clearTwoFactorChallenge(input.challengeId);
        throw new Error("双重验证已过期，请重新登录");
      }
      if (!user?.twoFactorEnabled || !user.twoFactorSecret) {
        throw new Error("当前账户未启用双重验证");
      }
      if ((user as any).accountEnabled === false) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
      }
      if (!verifyTotpToken(user.twoFactorSecret, input.code)) {
        console.warn(`[Auth] 2FA challenge failed userId=${user.id} ip=${ip}`);
        recordTwoFactorFail(ip, challenge.username);
        recordTwoFactorChallengeFailure(input.challengeId);
        throw new Error("双重验证验证码错误或已过期");
      }
      clearTwoFactorChallenge(input.challengeId);
      clearLoginFail(ip, challenge.username);
      console.info(`[Auth] 2FA login success userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
      return createLoginSession(ctx, user, input.mobile ?? challenge.mobile);
    }),

  register: publicProcedure
    .input(z.object({
      username: z.string().email("用户名必须是邮箱格式").max(64),
      password: z.string().min(6, "密码至少6个字符"),
      name: z.string().trim().max(DISPLAY_NAME_MAX_LENGTH).optional(),
      email: z.string().email("邮箱格式不正确").optional(),
      emailCode: z.string().optional(),
      referralCode: z.string().trim().regex(/^[a-zA-Z0-9]{6,32}$/).optional(),
      captchaId: z.string().optional(),
      captchaAnswer: z.string().trim().min(1).max(12).optional(),
      capToken: z.string().trim().min(1).max(256).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const registrationEnabled = (await db.getSetting("registrationEnabled")) !== "false";
      if (!registrationEnabled) {
        console.warn(`[Auth] Register rejected disabled username=${maskIdentifier(input.username)} ip=${getRequestIp(ctx)}`);
        throw new Error("当前注册未开放，请联系管理员");
      }
      const ip = getRequestIp(ctx);
      const captcha = await getAuthCaptchaConfig();
      if (captcha.enabled) {
        const captchaValid = await authCaptcha.verifyResponse(captcha.provider, input, ip, "register");
        if (!captchaValid) {
          console.warn(`[Auth] Register captcha failed username=${maskIdentifier(input.username)} ip=${ip}`);
          throw new Error(input.capToken || input.captchaId ? "CAPTCHA_INVALID" : "CAPTCHA_REQUIRED");
        }
      }
      const emailConfig = await getEmailConfig();
      const usernameEmail = ensureAllowedEmail(input.username, emailConfig);
      let verifiedEmail = false;
      if (emailConfig.enabled && emailConfig.verifyRegistration) {
        if (!input.email) throw new Error("请填写邮箱地址");
        const inputEmail = ensureAllowedEmail(input.email, emailConfig);
        if (inputEmail !== usernameEmail) throw new Error("验证邮箱必须和用户名邮箱一致");
        if (!verifyEmailCode(inputEmail, input.emailCode)) {
          throw new Error("邮箱验证码错误或已过期");
        }
        verifiedEmail = true;
      }
      const {
        captchaId: _captchaId,
        captchaAnswer: _captchaAnswer,
        capToken: _capToken,
        emailCode: _emailCode,
        referralCode,
        ...userData
      } = input;
      const rejectDuplicate = () => {
        console.warn(`[Auth] Register rejected duplicate username=${maskIdentifier(usernameEmail)} ip=${ip}`);
        return registrationConflict(verifiedEmail);
      };
      let id: number;
      try {
        id = await db.withDatabaseTransaction(async () => {
          if (await db.getUserByUsername(usernameEmail)) throw rejectDuplicate();
          const userId = await db.registerUser({
            ...userData,
            username: usernameEmail,
            email: usernameEmail,
            emailVerified: verifiedEmail,
            emailVerifiedAt: verifiedEmail ? new Date() : null,
          });
          await bindAffiliateReferral(userId, referralCode);
          return userId;
        });
      } catch (error) {
        // A simultaneous insert on another connection can still win the unique constraint.
        const failure = error as { code?: string; cause?: { code?: string } };
        const duplicateCodes = ["SQLITE_CONSTRAINT_UNIQUE", "ER_DUP_ENTRY", "23505"];
        if (duplicateCodes.includes(failure.code ?? "") || duplicateCodes.includes(failure.cause?.code ?? "")) {
          if (await db.getUserByUsername(usernameEmail)) throw rejectDuplicate();
        }
        throw error;
      }
      console.info(`[Auth] Register success userId=${id} username=${maskIdentifier(usernameEmail)} emailVerified=${verifiedEmail} ip=${getRequestIp(ctx)}`);
      return { id, message: "注册成功，请联系管理员开通权限" };
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    if (ctx.impersonation) {
      await revokeAuthSession(ctx.impersonation.actorId, ctx.impersonation.grantSid, "browser", "impersonation_logout");
      console.info(`[UserEntry] ended adminId=${ctx.impersonation.actorId} targetId=${ctx.user?.id}`);
      return { success: true } as const;
    }
    const cookieOptions = getSessionCookieOptions(ctx.req);
    ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
    if (ctx.user && ctx.authSession?.sid) {
      await revokeAuthSession(ctx.user.id, ctx.authSession.sid, ctx.authSession.kind, "logout");
      const field = getSessionKindField(ctx.authSession.kind);
      const lease = parseSessionLease(String((ctx.user as any)[field] || ""));
      if (!lease || lease.sid === ctx.authSession.sid || !isSessionLeaseActive(lease)) {
        await db.clearUserSessionToken(ctx.user.id, ctx.authSession.kind);
      }
    }
    if (ctx.user) {
      console.info(`[Auth] Logout userId=${ctx.user.id} username=${maskIdentifier(ctx.user.username)} ip=${getRequestIp(ctx)}`);
    }
    return { success: true } as const;
  }),

  changePassword: protectedProcedure
    .input(z.object({
      oldPassword: z.string().min(1, "请输入当前密码"),
      newPassword: z.string().min(6, "新密码至少6个字符"),
    }))
    .mutation(async ({ input, ctx }) => {
      const success = await db.changeUserPassword(ctx.user.id, input.oldPassword, input.newPassword);
      if (!success) {
        console.warn(`[Auth] Change password failed userId=${ctx.user.id}`);
        throw new Error("当前密码错误");
      }
      console.info(`[Auth] Password changed userId=${ctx.user.id}`);
      return { success: true };
    }),

  twoFactorStatus: protectedProcedure.query(async ({ ctx }) => {
    const globalEnabled = (await db.getSetting("twoFactorEnabled")) === "true";
    return {
      globalEnabled,
      enabled: !!ctx.user.twoFactorEnabled,
      enabledAt: ctx.user.twoFactorEnabledAt,
    };
  }),

  beginTwoFactorSetup: protectedProcedure.mutation(async ({ ctx }) => {
    const globalEnabled = (await db.getSetting("twoFactorEnabled")) === "true";
    if (!globalEnabled) throw new Error("管理员尚未启用双重验证功能");
    const secret = createTotpSecret();
    clearTwoFactorSetupChallengesForUser(ctx.user.id);
    const challenge = createTwoFactorSetupChallenge({ userId: ctx.user.id, secret });
    return {
      secret,
      ...challenge,
      otpauthUrl: createTotpUri({
        issuer: TWO_FACTOR_ISSUER,
        account: ctx.user.username,
        secret,
      }),
    };
  }),

  enableTwoFactor: protectedProcedure
    .input(z.object({
      setupId: z.string().min(16),
      code: z.string().min(6).max(12),
      password: z.string().min(1, "请输入当前密码"),
    }))
    .mutation(async ({ input, ctx }) => {
      const ip = getRequestIp(ctx);
      const username = ctx.user.username;
      const limited = authRateLimitState(ip, username);
      if (limited.limited) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `TWO_FACTOR_RATE_LIMITED:${Math.ceil(limited.retryAfterSeconds / 60)}`,
        });
      }
      const globalEnabled = (await db.getSetting("twoFactorEnabled")) === "true";
      if (!globalEnabled) throw new Error("管理员尚未启用双重验证功能");
      if (!(await db.verifyUserPassword(ctx.user.id, input.password))) {
        recordPasswordFailure(ip, username);
        throw new Error("当前密码错误");
      }
      const setup = getTwoFactorSetupChallenge(input.setupId, ctx.user.id);
      if (!setup) {
        throw new Error("双重验证二维码已过期，请重新生成后再绑定");
      }
      if (!verifyTotpToken(setup.secret, input.code)) {
        recordTwoFactorFail(ip, username);
        throw new Error("双重验证验证码错误或已过期");
      }
      const secret = setup.secret.trim().replace(/[\s=-]/g, "").toUpperCase();
      await db.enableUserTwoFactor(ctx.user.id, secret);
      clearTwoFactorSetupChallenge(input.setupId);
      clearTwoFactorSetupChallengesForUser(ctx.user.id);
      clearLoginFail(ip, username);
      console.info(`[Auth] 2FA enabled userId=${ctx.user.id}`);
      return { success: true };
    }),

  disableTwoFactor: protectedProcedure
    .input(z.object({
      password: z.string().min(1, "请输入当前密码"),
      code: z.string().min(6).max(12).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const ip = getRequestIp(ctx);
      const username = ctx.user.username;
      const limited = authRateLimitState(ip, username);
      if (limited.limited) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `TWO_FACTOR_RATE_LIMITED:${Math.ceil(limited.retryAfterSeconds / 60)}`,
        });
      }
      if (!(await db.verifyUserPassword(ctx.user.id, input.password))) {
        recordPasswordFailure(ip, username);
        throw new Error("当前密码错误");
      }
      if (ctx.user.twoFactorSecret && !verifyTotpToken(ctx.user.twoFactorSecret, input.code || "")) {
        recordTwoFactorFail(ip, username);
        throw new Error("双重验证验证码错误或已过期");
      }
      await db.disableUserTwoFactor(ctx.user.id);
      clearLoginFail(ip, username);
      console.info(`[Auth] 2FA disabled userId=${ctx.user.id}`);
      return { success: true };
    }),

  notificationPreferences: protectedProcedure.query(async ({ ctx }) => {
    const [user, settings] = await Promise.all([db.getUserById(ctx.user.id), getNotificationSettings()]);
    return {
      channel: settings.channel,
      active: settings.active,
      bound: !!(settings.channel === "discord" ? user?.discordId : user?.telegramId),
      announcementSubscribed: !!(settings.channel === "discord" ? user?.discordAnnouncementSubscribed : user?.telegramAnnouncementSubscribed),
      supportTicketNotificationsEnabled: settings.supportTicketNotificationsEnabled,
      supportTicketNotificationSubscribed: user?.supportTicketNotificationSubscribed !== false,
    };
  }),

  updateRuleTableLayout: protectedProcedure
    .input(z.object({ accountId: z.number().int().positive(), layout: ruleTableLayoutSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.accountId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
      await db.updateUserProfile(ctx.user.id, { ruleTableLayout: JSON.stringify(normalizeRuleTableLayout(input.layout)) });
      return { success: true };
    }),

  updateHostTableLayout: protectedProcedure
    .input(z.object({ accountId: z.number().int().positive(), layout: hostTableLayoutSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.accountId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
      await db.updateUserProfile(ctx.user.id, { hostTableLayout: JSON.stringify(normalizeHostTableLayout(input.layout)) });
      return { success: true };
    }),

  updateProfile: protectedProcedure
    .input(z.object({
      name: z.string().trim().min(1).max(DISPLAY_NAME_MAX_LENGTH).optional(),
      email: z.string().email().max(320).optional(),
      displayRemark: z.string().trim().max(24).nullable().optional(),
      telegramAnnouncementSubscribed: z.boolean().optional(),
      discordAnnouncementSubscribed: z.boolean().optional(),
      supportTicketNotificationSubscribed: z.boolean().optional(),
      animationsEnabled: z.boolean().optional(),
      animationLevel: z.enum(["off", "standard", "enhanced"]).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await db.updateUserProfile(ctx.user.id, {
        ...input,
        name: input.name === undefined ? undefined : input.name.trim(),
        displayRemark: input.displayRemark === undefined ? undefined : input.displayRemark?.trim() || null,
      });
      console.info(`[Auth] Profile updated userId=${ctx.user.id}`);
      return { success: true };
    }),
});

const emailAuthStoreCleanupTimer = setInterval(() => pruneEmailAuthStores(), 5 * 60 * 1000);
emailAuthStoreCleanupTimer.unref?.();
