import { appEnabled, requiredApp } from "../panelApps";
import { ACCOUNT_DISABLED_ERR_MSG, COOKIE_NAME, NOT_ADMIN_ERR_MSG, SESSION_REPLACED_ERR_MSG, UNAUTHED_ERR_MSG } from '../../shared/const';
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { TrpcContext } from "./context";
import { getSessionCookieOptions } from "./cookies";
import { runWithConfigAuditContext } from "../configAudit";
import { databaseHealth, isDatabaseBusyError } from "../databaseHealthState";
import { DATABASE_UNAVAILABLE_MESSAGE, SERVICE_BUSY_MESSAGE } from "../../shared/databaseHealth";
import { displayQueries } from "../displayQueryCache";
import { isDatabaseGuardRequestError } from "../databaseNetworkGuard";
import { IMPERSONATION_SECURITY_BLOCKED } from "../../shared/userImpersonation";
import { isAppPackageAvailable } from "../appPackages";

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
});

export const router = t.router;
const databaseSafeProcedure = t.procedure.use(async ({ next, type, ctx, path }) => {
  if (ctx.impersonation && type === "mutation" && path !== "auth.logout" &&
    /^(auth|users|google|telegram|discord|setup)\./.test(path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: IMPERSONATION_SECURITY_BLOCKED });
  }
  if (databaseHealth.snapshot().state === "unavailable") {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: DATABASE_UNAVAILABLE_MESSAGE });
  }
  const required = requiredApp(path);
  if (required && (!await appEnabled(required, type === "mutation") || !isAppPackageAvailable(required))) {
    throw new TRPCError({ code: "NOT_FOUND", message: "该应用尚未安装或已停用" });
  }
  // Invalidate both before and after writes (also failed/partial writes).
  // Readers already in flight cannot repopulate an invalidated generation.
  const invalidatesDisplay = type === "mutation" && !!ctx.user && path !== "hosts.watchMetrics";
  if (invalidatesDisplay) displayQueries.invalidate(ctx.user!);
  let result;
  try { result = await next(); }
  finally { if (invalidatesDisplay) displayQueries.invalidate(ctx.user!); }
  if (ctx.impersonation && type === "mutation" && path !== "hosts.watchMetrics") {
    console.info(`[UserEntry] action adminId=${ctx.impersonation.actorId} targetId=${ctx.user?.id} path=${path} status=${result.ok ? "ok" : "failed"}`);
  }
  if (!result.ok && (isDatabaseBusyError(result.error) || isDatabaseGuardRequestError(result.error))) {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: SERVICE_BUSY_MESSAGE, cause: result.error });
  }
  if (!result.ok && databaseHealth.snapshot().state === "unavailable") {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: DATABASE_UNAVAILABLE_MESSAGE });
  }
  return result;
});
export const publicProcedure = databaseSafeProcedure;

const requireUser = t.middleware(async opts => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: ctx.authFailureReason === "session_replaced"
        ? SESSION_REPLACED_ERR_MSG
        : ctx.authFailureReason === "account_disabled" ? ACCOUNT_DISABLED_ERR_MSG : UNAUTHED_ERR_MSG,
    });
  }
  if ((ctx.user as any).accountEnabled === false) {
    ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
    throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
  }

  return runWithConfigAuditContext({
    actorUserId: ctx.impersonation?.actorId ?? Number(ctx.user.id),
    actorName: ctx.impersonation?.actorName ?? String(ctx.user.username || ctx.user.name || ""),
    source: ctx.impersonation ? "panel:impersonation" : "panel:trpc",
    requestId: String(ctx.req.headers["x-request-id"] || "") || undefined,
    requestPath: opts.path,
  }, () => next({ ctx: { ...ctx, user: ctx.user } }));
});

export const protectedProcedure = databaseSafeProcedure.use(requireUser);

export const adminProcedure = databaseSafeProcedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;

    if (!ctx.user) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: ctx.authFailureReason === "session_replaced"
          ? SESSION_REPLACED_ERR_MSG
          : ctx.authFailureReason === "account_disabled" ? ACCOUNT_DISABLED_ERR_MSG : UNAUTHED_ERR_MSG,
      });
    }
    if ((ctx.user as any).accountEnabled === false) {
      ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
      throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
    }
    if (ctx.impersonation || ctx.user.role !== 'admin') {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }

    return runWithConfigAuditContext({
      actorUserId: Number(ctx.user.id),
      actorName: String(ctx.user.username || ctx.user.name || ""),
      source: "panel:trpc",
      requestId: String(ctx.req.headers["x-request-id"] || "") || undefined,
      requestPath: opts.path,
    }, () => next({ ctx: { ...ctx, user: ctx.user } }));
  }),
);
