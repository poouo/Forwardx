import crypto from "crypto";
import { reservePlanStock, releasePlanStock } from "./productStockRepository";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  balanceTransactions, InsertBalanceTransaction,
  discountCodePlans,
  discountCodes, InsertDiscountCode,
  forwardGroups,
  forwardRules,
  paymentOrders, InsertPaymentOrder, type PaymentOrder,
  redemptionCodes, InsertRedemptionCode,
  subscriptionPlans, InsertSubscriptionPlan, type SubscriptionPlan,
  subscriptionPlanForwardGroups,
  subscriptionPlanHosts,
  subscriptionPlanTrafficAddons,
  subscriptionPlanTunnels,
  userTrafficAddons,
  userSubscriptions, InsertUserSubscription,
  users,
} from "../../drizzle/schema";
import { executeRaw, getDatabaseKind, getDb, insertAndGetId, isDatabaseTransactionActive, nowDate, queryRaw, quoteDbIdentifier, rawAffectedRows, withDatabaseTransaction } from "../dbRuntime";
import { getForwardRulesForUserSync, resetForwardRulesForUserSync } from "./forwardRuleRepository";
import { getForwardGroupEntryPortRange } from "./forwardGroupRepository";
import { getHostById } from "./hostRepository";
import { getTunnelById, updateTunnel } from "./tunnelRepository";
import { pruneMapEntries, setBoundedMapValue } from "../boundedCache";
import {
  disableAllUserRules,
  getAllUsers,
  getUserById,
  resetUserTraffic,
  resetUserTrafficForCycle,
  setUserForwardAccess,
  updateUserTrafficSettings,
  type ForwardAccessPauseReason,
} from "./userRepository";
import { sqlBool } from "./repositoryUtils";
import { pushAgentRefresh } from "../agentEvents";
import { normalizeDynamicRateLimit, parseDynamicRateLimit } from "../../shared/dynamicRateLimit";
import { getUserUsableTrafficBillingResourceIds } from "./trafficBillingRepository";
import { getSetting, setSetting } from "./settingsRepository";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { withKeyedTaskLock, withTrafficBillingUserLock } from "../keyedTaskLock";
import { normalizePlanTrafficMode, normalizePlanTrafficResetMode, rulePlanTrafficMode, type PlanTrafficMode, type PlanTrafficEntitlement, type PlanTrafficResetMode } from "../../shared/planTraffic";
import { trafficAddonPurchaseTotals, validateTrafficAddonQuantity } from "../../shared/trafficAddonPurchase";
import { MAX_PLAN_PURCHASE_AMOUNT_CENTS, MAX_PLAN_PURCHASE_QUANTITY, planBillingCycles, planCyclePurchaseTotals, type RenewalPrice } from "../../shared/planPurchase";
import { CHECK_IN_MB_BYTES, DEFAULT_TRAFFIC_CHECK_IN_SETTINGS, trafficCheckInSettingsSchema, type TrafficCheckInSettings } from "../../shared/trafficCheckIn";
import { TRPCError } from "@trpc/server";
import {
  getUserForwardRuleIdsDisabledByAccess,
  scheduleUserForwardRulesAfterAccessRecovery,
  restoreUserForwardRulesAfterAccessRecovery,
} from "./userForwardAccessRecovery";
import {
  billingAddMonthsClamped,
  billingAnchorDayFor,
  billingPlanMonths,
  billingCalendarParts,
  billingMonthlyBoundary,
  billingStartOfCalendarDay,
} from "../../shared/billingTime";

let lastActiveSubscriptionWarningAt = 0;
const SUBSCRIPTION_PORT_ALLOCATION_LOCK_KEY = "subscription-port-allocation";
const SUBSCRIPTION_PORT_ALLOCATION_MARKER = "subscription-port-allocation-lock";
const SUBSCRIPTION_PLAN_PAYMENT_MARKER = "subscription-plan-payment-lock";
const TRAFFIC_CHECK_IN_SETTING = "trafficCheckInSettings";
const CHECK_IN_CYCLE_SOURCE = "check_in_cycle";
const CHECK_IN_FIXED_SOURCE = "check_in_fixed";
const CHECK_IN_SOURCES = [CHECK_IN_CYCLE_SOURCE, CHECK_IN_FIXED_SOURCE];

function warnActiveSubscriptionLookupFailure(error: unknown) {
  const now = Date.now();
  if (now - lastActiveSubscriptionWarningAt < 60_000) return;
  lastActiveSubscriptionWarningAt = now;
  console.warn("[Billing] optional subscription lookup failed; self-owned resources remain available:", error instanceof Error ? error.message : String(error));
}

async function lockTrafficBillingUserRow(userId: number) {
  const q = quoteDbIdentifier;
  const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
  const rows = await queryRaw<{ id: number }>(
    `SELECT ${q("id")} AS ${q("id")} FROM ${q("users")} WHERE ${q("id")} = ?${lock}`,
    [userId],
  );
  if (!rows[0]) throw new Error("用户不存在");
}

async function withTrafficBillingUserTransaction<T>(userId: number, task: () => Promise<T>) {
  return withTrafficBillingUserLock(userId, () => withDatabaseTransaction(async () => {
    await lockTrafficBillingUserRow(userId);
    return task();
  }));
}

async function withSubscriptionPortAllocationLock<T>(task: () => Promise<T>) {
  return withKeyedTaskLock(SUBSCRIPTION_PORT_ALLOCATION_LOCK_KEY, async () => {
    // Updating one stable row gives MySQL/PostgreSQL instances the same lock;
    // SQLite is already serialized by BEGIN IMMEDIATE.
    await setSetting(SUBSCRIPTION_PORT_ALLOCATION_MARKER, "1");
    return task();
  });
}

// ==================== Payment Orders ====================

export async function createPaymentOrder(order: InsertPaymentOrder) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return undefined;
    if (order.planId) {
      // Serialize against plan deletion across panel instances. The setting
      // update holds one stable database row until this transaction commits.
      await setSetting(SUBSCRIPTION_PLAN_PAYMENT_MARKER, "1");
      const plan = await db
        .select({ id: subscriptionPlans.id, priceCents: subscriptionPlans.priceCents, durationDays: subscriptionPlans.durationDays, cyclePrices: subscriptionPlans.cyclePrices, allowNewPurchase: subscriptionPlans.allowNewPurchase })
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, Number(order.planId)))
        .limit(1);
      if (!plan[0]) throw new Error("套餐已删除，无法创建支付订单");
      const quantity = order.planQuantity ?? 1;
      order = { ...order, planQuantity: quantity, planDurationDays: order.planDurationDays ?? planCyclePurchaseTotals(plan[0], quantity).durationDays };
      if (!order.subscriptionId) {
        const target = await getStoreRenewalSubscription(Number(order.userId), Number(order.planId));
        if (target) order = { ...order, subscriptionId: target.id };
      }
      if (order.subscriptionId) {
        const q = quoteDbIdentifier;
        const [target] = await queryRaw<{ adminDismissedAt: unknown }>(
          `SELECT ${q("adminDismissedAt")} FROM ${q("user_subscriptions")} WHERE ${q("id")} = ?${getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE"}`,
          [order.subscriptionId],
        );
        if (target?.adminDismissedAt != null) throw new Error("该订阅已删除");
      }
      if (!order.subscriptionId) {
        if (!plan[0].allowNewPurchase) throw new Error("套餐不可购买");
        await reservePlanStock(Number(order.planId));
        order = { ...order, stockReserved: true };
      }
    }
    await db.insert(paymentOrders).values(order);
    return getPaymentOrderByOutTradeNo(order.outTradeNo);
  });
}

function normalizeCode(code: string) {
  return code.trim().toUpperCase();
}

const BILLING_CODE_BODY_LENGTH = 24;

export function generateBillingCode(prefix = "") {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bodyLength = BILLING_CODE_BODY_LENGTH;
  const raw = crypto.randomBytes(bodyLength);
  let body = "";
  for (let i = 0; i < bodyLength; i++) {
    body += chars[raw[i] % chars.length];
  }
  return `${prefix}${body}`.slice(0, 64).toUpperCase();
}

type RedemptionAttemptEntry = {
  count: number;
  lastFailAt: number;
};

const redemptionAttemptStore = new Map<string, RedemptionAttemptEntry>();
const redemptionCodeLocks = new Map<string, Promise<void>>();
const redemptionScopeLocks = new Map<string, Promise<void>>();
const REDEMPTION_ATTEMPT_WINDOW_MS = 30 * 60 * 1000;
const REDEMPTION_ATTEMPT_BLOCK_MS = 15 * 60 * 1000;
const REDEMPTION_ATTEMPT_THRESHOLD = 8;
const REDEMPTION_ATTEMPT_SOURCE_THRESHOLD = 20;
const REDEMPTION_ATTEMPT_MAX_KEYS = 50_000;

function redemptionAttemptUserKey(userId: number) {
  return `user:${userId}`;
}

function redemptionAttemptSourceKey(scope?: string | null) {
  const normalized = String(scope || "").trim().slice(0, 128);
  return normalized ? `source:${normalized}` : null;
}

function getActiveRedemptionAttemptEntry(key: string) {
  const entry = redemptionAttemptStore.get(key);
  if (!entry) return null;
  if (Date.now() - entry.lastFailAt < REDEMPTION_ATTEMPT_WINDOW_MS) return entry;
  redemptionAttemptStore.delete(key);
  return null;
}

function recordRedemptionAttemptFailureForKey(key: string) {
  const entry = getActiveRedemptionAttemptEntry(key);
  const now = Date.now();
  if (entry) {
    entry.count += 1;
    entry.lastFailAt = now;
    setBoundedMapValue(redemptionAttemptStore, key, entry, REDEMPTION_ATTEMPT_MAX_KEYS);
  } else {
    setBoundedMapValue(redemptionAttemptStore, key, { count: 1, lastFailAt: now }, REDEMPTION_ATTEMPT_MAX_KEYS);
  }
}

export function pruneRedemptionAttemptStore(now = Date.now()) {
  return pruneMapEntries(redemptionAttemptStore, (entry) => now - entry.lastFailAt >= REDEMPTION_ATTEMPT_WINDOW_MS);
}

const redemptionAttemptCleanupTimer = setInterval(() => pruneRedemptionAttemptStore(), 5 * 60 * 1000);
redemptionAttemptCleanupTimer.unref?.();

function redemptionAttemptKeys(userId: number, scope?: string | null) {
  const keys = [redemptionAttemptUserKey(userId)];
  const sourceKey = redemptionAttemptSourceKey(scope);
  if (sourceKey) keys.push(sourceKey);
  return keys;
}

function recordRedemptionAttemptFailure(userId: number, scope?: string | null) {
  for (const key of redemptionAttemptKeys(userId, scope)) {
    recordRedemptionAttemptFailureForKey(key);
  }
}

function clearRedemptionAttemptFailures(userId: number, scope?: string | null) {
  for (const key of redemptionAttemptKeys(userId, scope)) {
    redemptionAttemptStore.delete(key);
  }
}

function redemptionAttemptRateLimitState(userId: number, scope?: string | null) {
  const checks = [
    { key: redemptionAttemptUserKey(userId), threshold: REDEMPTION_ATTEMPT_THRESHOLD },
    ...(redemptionAttemptSourceKey(scope) ? [{ key: redemptionAttemptSourceKey(scope)!, threshold: REDEMPTION_ATTEMPT_SOURCE_THRESHOLD }] : []),
  ];
  let retryAfterSeconds = 0;
  for (const check of checks) {
    const entry = getActiveRedemptionAttemptEntry(check.key);
    if (!entry || entry.count < check.threshold) {
      continue;
    }
    const now = Date.now();
    const retryAt = entry.lastFailAt + REDEMPTION_ATTEMPT_BLOCK_MS;
    if (retryAt <= now) {
      redemptionAttemptStore.delete(check.key);
      continue;
    }
    retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil((retryAt - now) / 1000));
  }
  return retryAfterSeconds > 0
    ? { limited: true, retryAfterSeconds: Math.max(1, retryAfterSeconds) }
    : { limited: false, retryAfterSeconds: 0 };
}

async function withRedemptionLock<T>(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<T>) {
  const previous = locks.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(key, current);
  if (previous) await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === current) {
      locks.delete(key);
    }
  }
}

function redemptionAttemptLockKey(userId: number, scope?: string | null) {
  return redemptionAttemptSourceKey(scope) || redemptionAttemptUserKey(userId);
}

async function withRedemptionScopeLock<T>(userId: number, scope: string | null | undefined, fn: () => Promise<T>) {
  return withRedemptionLock(redemptionScopeLocks, redemptionAttemptLockKey(userId, scope), fn);
}

async function withRedemptionCodeLock<T>(code: string, fn: () => Promise<T>) {
  return withRedemptionLock(redemptionCodeLocks, code, fn);
}

export async function getPaymentOrderByOutTradeNo(outTradeNo: string) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(paymentOrders).where(eq(paymentOrders.outTradeNo, outTradeNo)).limit(1);
  return r[0];
}

export async function getPaymentOrderByOutTradeNoForUpdate(outTradeNo: string) {
  const db = await getDb();
  if (!db) return undefined;
  const q = quoteDbIdentifier;
  const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
  const rows = await queryRaw<{ id: number }>(
    `SELECT ${q("id")} AS ${q("id")} FROM ${q("payment_orders")} WHERE ${q("outTradeNo")} = ? LIMIT 1${lock}`,
    [outTradeNo],
  );
  if (!rows[0]) return undefined;
  return getPaymentOrderByOutTradeNo(outTradeNo);
}

// ==================== Subscription Plans ====================

async function getPlanHostIds(planId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ hostId: subscriptionPlanHosts.hostId }).from(subscriptionPlanHosts).where(eq(subscriptionPlanHosts.planId, planId));
  return rows.map((r: any) => r.hostId);
}

async function getPlanTunnelIds(planId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ tunnelId: subscriptionPlanTunnels.tunnelId }).from(subscriptionPlanTunnels).where(eq(subscriptionPlanTunnels.planId, planId));
  return rows.map((r: any) => r.tunnelId);
}

async function getPlanForwardGroupIds(planId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ forwardGroupId: subscriptionPlanForwardGroups.forwardGroupId })
    .from(subscriptionPlanForwardGroups)
    .where(eq(subscriptionPlanForwardGroups.planId, planId));
  return rows.map((r: any) => Number(r.forwardGroupId)).filter(Boolean);
}

async function getPlanTrafficAddons(planId: number, includeInactive = true) {
  const db = await getDb();
  if (!db) return [];
  const conds: any[] = [eq(subscriptionPlanTrafficAddons.planId, planId)];
  if (!includeInactive) conds.push(eq(subscriptionPlanTrafficAddons.isActive, true));
  return db
    .select()
    .from(subscriptionPlanTrafficAddons)
    .where(and(...conds))
    .orderBy(asc(subscriptionPlanTrafficAddons.sortOrder), asc(subscriptionPlanTrafficAddons.priceCents));
}

function normalizeTrafficAddons(addons: any[] = []) {
  return addons
    .map((addon, index) => ({
      trafficBytes: Math.max(0, Math.floor(Number(addon?.trafficBytes || 0))),
      priceCents: Math.max(0, Math.floor(Number(addon?.priceCents || 0))),
      isActive: addon?.isActive !== false,
      sortOrder: Math.max(0, Math.floor(Number(addon?.sortOrder ?? index))),
    }))
    .filter((addon) => addon.trafficBytes > 0)
    .slice(0, 20);
}

function normalizeNumericIds(values: any[] = []) {
  return Array.from(new Set(values.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
}

type SubscriptionTerms = { portCount?: number; trafficLimit?: number; renewalPrices?: RenewalPrice[] };

function buildPlanSnapshot(plan: any, customTerms?: SubscriptionTerms) {
  return {
    name: plan?.name || null,
    portCount: customTerms?.portCount ?? Number(plan?.portCount ?? 20),
    trafficLimit: customTerms?.trafficLimit ?? Number(plan?.trafficLimit || 0),
    trafficMode: normalizePlanTrafficMode(plan?.trafficMode),
    trafficResetMode: normalizePlanTrafficResetMode(plan?.trafficResetMode),
    allowAutoRenew: plan?.allowAutoRenew === true || Number(plan?.allowAutoRenew) === 1,
    billingDurationDays: Number.isFinite(Number(plan?.billingDurationDays)) && Number(plan?.billingDurationDays) > 0
      ? Math.floor(Number(plan.billingDurationDays))
      : null,
    billingAnchorDay: Number(plan?.billingAnchorDay) || undefined,
    billingQuantity: plan?.billingQuantity ?? 1,
    rateLimitMbps: Number(plan?.rateLimitMbps || 0),
    dynamicRateLimit: parseDynamicRateLimit(plan?.dynamicRateLimit),
    maxRules: Number(plan?.maxRules ?? 20),
    maxConnections: Number(plan?.maxConnections ?? 2000),
    maxIPs: Number(plan?.maxIPs ?? 10),
    hostIds: normalizeNumericIds(plan?.hostIds || []),
    tunnelIds: normalizeNumericIds(plan?.tunnelIds || []),
    forwardGroupIds: normalizeNumericIds(plan?.forwardGroupIds || []),
    customTerms,
  };
}

function parsePlanSnapshot(value: unknown) {
  if (!value || typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      name: typeof parsed.name === "string" ? parsed.name : null,
      portCount: Number(parsed.portCount ?? 20),
      trafficLimit: Number(parsed.trafficLimit || 0),
      trafficMode: normalizePlanTrafficMode(parsed.trafficMode),
      trafficResetMode: normalizePlanTrafficResetMode(parsed.trafficResetMode),
      allowAutoRenew: parsed.allowAutoRenew === true || Number(parsed.allowAutoRenew) === 1,
      billingDurationDays: Number.isFinite(Number(parsed.billingDurationDays)) && Number(parsed.billingDurationDays) > 0
        ? Math.floor(Number(parsed.billingDurationDays))
        : null,
      rateLimitMbps: Number(parsed.rateLimitMbps || 0),
      dynamicRateLimit: normalizeDynamicRateLimit(parsed.dynamicRateLimit),
      maxRules: Number(parsed.maxRules ?? 20),
      maxConnections: Number(parsed.maxConnections ?? 2000),
      maxIPs: Number(parsed.maxIPs ?? 10),
      hostIds: normalizeNumericIds(Array.isArray(parsed.hostIds) ? parsed.hostIds : []),
      tunnelIds: normalizeNumericIds(Array.isArray(parsed.tunnelIds) ? parsed.tunnelIds : []),
      forwardGroupIds: normalizeNumericIds(Array.isArray(parsed.forwardGroupIds) ? parsed.forwardGroupIds : []),
      billingAnchorDay: Number.isInteger(parsed.billingAnchorDay) && parsed.billingAnchorDay >= 1 && parsed.billingAnchorDay <= 31
        ? Number(parsed.billingAnchorDay) : undefined,
      billingQuantity: Number.isInteger(parsed.billingQuantity) && parsed.billingQuantity > 0 && parsed.billingQuantity <= MAX_PLAN_PURCHASE_QUANTITY
        ? Number(parsed.billingQuantity) : 1,
      customTerms: parsed.customTerms as SubscriptionTerms | undefined,
    };
  } catch {
    return null;
  }
}

export function planWithSubscriptionTerms<T extends { portCount: number; trafficLimit: number }>(plan: T, subscription?: { planSnapshot?: string | null } | null) {
  const terms = parsePlanSnapshot(subscription?.planSnapshot)?.customTerms;
  return { ...plan, portCount: terms?.portCount ?? plan.portCount, trafficLimit: terms?.trafficLimit ?? plan.trafficLimit, renewalPrices: terms?.renewalPrices };
}

async function snapshotForPlanId(planId: number) {
  const plan = await getSubscriptionPlanById(planId);
  return plan ? buildPlanSnapshot(plan) : null;
}

async function attachSubscriptionSnapshots<T extends { planId: number; planSnapshot?: string | null }>(subscriptions: T[]) {
  if (!subscriptions.length) return [];
  const db = await getDb();
  if (!db) return [];
  const snapshots = subscriptions.map(subscription => parsePlanSnapshot(subscription.planSnapshot));
  const legacyPlanIds = [...new Set(subscriptions.filter((_, index) => !snapshots[index]).map(row => Number(row.planId)))];
  const planIds = [...new Set(subscriptions.map(row => Number(row.planId)))];
  const addonTraffic = await getActiveTrafficAddonBreakdowns(subscriptions.map((row: any) => Number(row.id)));
  const resources = new Map<number, { hostIds: number[]; tunnelIds: number[]; forwardGroupIds: number[] }>();
  for (let offset = 0; offset < legacyPlanIds.length; offset += 500) {
    const batch = legacyPlanIds.slice(offset, offset + 500);
    const [hostRows, tunnelRows, groupRows] = await Promise.all([
      db.select().from(subscriptionPlanHosts).where(inArray(subscriptionPlanHosts.planId, batch)),
      db.select().from(subscriptionPlanTunnels).where(inArray(subscriptionPlanTunnels.planId, batch)),
      db.select().from(subscriptionPlanForwardGroups).where(inArray(subscriptionPlanForwardGroups.planId, batch)),
    ]);
    for (const id of batch) resources.set(id, { hostIds: [], tunnelIds: [], forwardGroupIds: [] });
    for (const row of hostRows) resources.get(Number(row.planId))!.hostIds.push(Number(row.hostId));
    for (const row of tunnelRows) resources.get(Number(row.planId))!.tunnelIds.push(Number(row.tunnelId));
    for (const row of groupRows) resources.get(Number(row.planId))!.forwardGroupIds.push(Number(row.forwardGroupId));
  }
  const addons = new Map<number, any[]>();
  for (let offset = 0; offset < planIds.length; offset += 500) {
    const rows = await db.select().from(subscriptionPlanTrafficAddons)
      .where(and(inArray(subscriptionPlanTrafficAddons.planId, planIds.slice(offset, offset + 500)), eq(subscriptionPlanTrafficAddons.isActive, true)))
      .orderBy(asc(subscriptionPlanTrafficAddons.sortOrder), asc(subscriptionPlanTrafficAddons.priceCents));
    for (const row of rows) {
      const id = Number(row.planId);
      const list = addons.get(id) ?? [];
      list.push(row); addons.set(id, list);
    }
  }
  return subscriptions.map((subscription: any, index) => {
    const snapshot = snapshots[index];
    const traffic = addonTraffic.get(Number(subscription.id));
    const fallback = resources.get(Number(subscription.planId));
    return {
      ...subscription,
      planName: snapshot?.name || subscription.planName,
      portCount: snapshot?.portCount ?? subscription.portCount,
      trafficLimit: snapshot?.trafficLimit ?? subscription.trafficLimit,
      renewalPrices: snapshot?.customTerms?.renewalPrices ?? [],
      trafficMode: snapshot?.trafficMode ?? normalizePlanTrafficMode(subscription.trafficMode),
      trafficResetMode: snapshot?.trafficResetMode ?? normalizePlanTrafficResetMode(subscription.trafficResetMode),
      // Auto-renew availability is a live administrator setting. Contract
      // snapshots retain pricing and quota terms, but must not keep a revoked
      // renewal toggle visible or actionable.
      allowAutoRenew: subscription.allowAutoRenew == null
        ? Boolean(snapshot?.allowAutoRenew)
        : Boolean(subscription.allowAutoRenew),
      rateLimitMbps: snapshot?.rateLimitMbps ?? subscription.rateLimitMbps,
      dynamicRateLimit: snapshot?.dynamicRateLimit ?? normalizeDynamicRateLimit(subscription.dynamicRateLimit),
      maxRules: snapshot?.maxRules ?? subscription.maxRules,
      maxConnections: snapshot?.maxConnections ?? subscription.maxConnections,
      maxIPs: snapshot?.maxIPs ?? subscription.maxIPs,
      hostIds: snapshot ? snapshot.hostIds : [...(fallback?.hostIds ?? [])],
      tunnelIds: snapshot ? snapshot.tunnelIds : [...(fallback?.tunnelIds ?? [])],
      forwardGroupIds: snapshot ? snapshot.forwardGroupIds : [...(fallback?.forwardGroupIds ?? [])],
      trafficAddons: (addons.get(Number(subscription.planId)) ?? []).map(row => ({ ...row })),
      activeTrafficAddonBytes: traffic?.totalBytes ?? 0,
      purchasedTrafficAddonBytes: traffic?.purchasedBytes ?? 0,
      grantedTrafficAddonBytes: traffic?.grantedBytes ?? 0,
      checkInTrafficAddonBytes: traffic?.checkInBytes ?? 0,
    };
  });
}


async function attachPlanResources<T extends { id: number }>(plans: T[]) {
  const db = await getDb();
  if (!db || plans.length === 0) {
    return plans.map((plan) => ({
      ...plan,
      hostIds: [] as number[],
      tunnelIds: [] as number[],
      forwardGroupIds: [] as number[],
      forwardGroupRefs: [] as Array<{ id: number; groupMode: string | null; groupType: string | null }>,
      trafficAddons: [] as any[],
    }));
  }
  const planIds = Array.from(new Set(plans.map((plan) => Number(plan.id)).filter((id) => id > 0)));
  const [hostRows, tunnelRows, groupRows, addonRows] = await Promise.all([
    db.select({
      planId: subscriptionPlanHosts.planId,
      hostId: subscriptionPlanHosts.hostId,
    }).from(subscriptionPlanHosts).where(inArray(subscriptionPlanHosts.planId, planIds)),
    db.select({
      planId: subscriptionPlanTunnels.planId,
      tunnelId: subscriptionPlanTunnels.tunnelId,
    }).from(subscriptionPlanTunnels).where(inArray(subscriptionPlanTunnels.planId, planIds)),
    db.select({
      planId: subscriptionPlanForwardGroups.planId,
      forwardGroupId: subscriptionPlanForwardGroups.forwardGroupId,
      groupMode: forwardGroups.groupMode,
      groupType: forwardGroups.groupType,
    })
      .from(subscriptionPlanForwardGroups)
      .leftJoin(forwardGroups, eq(forwardGroups.id, subscriptionPlanForwardGroups.forwardGroupId))
      .where(inArray(subscriptionPlanForwardGroups.planId, planIds)),
    db.select()
      .from(subscriptionPlanTrafficAddons)
      .where(inArray(subscriptionPlanTrafficAddons.planId, planIds))
      .orderBy(
        asc(subscriptionPlanTrafficAddons.planId),
        asc(subscriptionPlanTrafficAddons.sortOrder),
        asc(subscriptionPlanTrafficAddons.priceCents),
      ),
  ]);
  const hostIdsByPlan = new Map<number, number[]>();
  const tunnelIdsByPlan = new Map<number, number[]>();
  const groupRefsByPlan = new Map<number, Array<{ id: number; groupMode: string | null; groupType: string | null }>>();
  const addonsByPlan = new Map<number, any[]>();
  for (const row of hostRows as any[]) {
    const planId = Number(row.planId);
    const values = hostIdsByPlan.get(planId) || [];
    values.push(Number(row.hostId));
    hostIdsByPlan.set(planId, values);
  }
  for (const row of tunnelRows as any[]) {
    const planId = Number(row.planId);
    const values = tunnelIdsByPlan.get(planId) || [];
    values.push(Number(row.tunnelId));
    tunnelIdsByPlan.set(planId, values);
  }
  for (const row of groupRows as any[]) {
    const planId = Number(row.planId);
    const values = groupRefsByPlan.get(planId) || [];
    values.push({
      id: Number(row.forwardGroupId),
      groupMode: row.groupMode ? String(row.groupMode) : null,
      groupType: row.groupType ? String(row.groupType) : null,
    });
    groupRefsByPlan.set(planId, values);
  }
  for (const row of addonRows as any[]) {
    const planId = Number(row.planId);
    const values = addonsByPlan.get(planId) || [];
    values.push(row);
    addonsByPlan.set(planId, values);
  }
  return plans.map((plan) => {
    const refs = groupRefsByPlan.get(Number(plan.id)) || [];
    return {
      ...plan,
      hostIds: hostIdsByPlan.get(Number(plan.id)) || [],
      tunnelIds: tunnelIdsByPlan.get(Number(plan.id)) || [],
      forwardGroupIds: refs.map((ref) => ref.id),
      forwardGroupRefs: refs,
      trafficAddons: addonsByPlan.get(Number(plan.id)) || [],
    };
  });
}

export async function listSubscriptionPlans(includeHidden = true, renewablePlanIds: number[] = []) {
  const db = await getDb();
  if (!db) return [];
  const rows = includeHidden
    ? await db.select().from(subscriptionPlans).orderBy(asc(subscriptionPlans.sortOrder), desc(subscriptionPlans.createdAt), desc(subscriptionPlans.id))
    : await db.select().from(subscriptionPlans).where(and(
      eq(subscriptionPlans.isActive, true), eq(subscriptionPlans.isStoreVisible, true),
      or(eq(subscriptionPlans.allowNewPurchase, true), ...(renewablePlanIds.length ? [inArray(subscriptionPlans.id, renewablePlanIds)] : [])),
    )).orderBy(asc(subscriptionPlans.sortOrder), desc(subscriptionPlans.createdAt), desc(subscriptionPlans.id));
  return attachPlanResources(rows as SubscriptionPlan[]);
}

export async function listSubscriptionPlanOptions(includeHidden = true) {
  const db = await getDb();
  if (!db) return [];
  const query = db
    .select({
      id: subscriptionPlans.id,
      name: subscriptionPlans.name,
      durationDays: subscriptionPlans.durationDays,
      portCount: subscriptionPlans.portCount,
      priceCents: subscriptionPlans.priceCents,
      currency: subscriptionPlans.currency,
      isActive: subscriptionPlans.isActive,
      isStoreVisible: subscriptionPlans.isStoreVisible,
    })
    .from(subscriptionPlans);
  return includeHidden
    ? query.orderBy(asc(subscriptionPlans.sortOrder), desc(subscriptionPlans.createdAt), desc(subscriptionPlans.id))
    : query
      .where(and(eq(subscriptionPlans.isActive, true), eq(subscriptionPlans.isStoreVisible, true)))
      .orderBy(asc(subscriptionPlans.sortOrder), desc(subscriptionPlans.createdAt), desc(subscriptionPlans.id));
}


export async function getSubscriptionPlanSummary() {
  const db = await getDb();
  if (!db) {
    return {
      totalItems: 0,
      activeItems: 0,
      resources: {
        legacyHosts: 0,
        tunnels: 0,
        ports: 0,
        chains: 0,
        groups: 0,
        otherForwardResources: 0,
      },
    };
  }
  const [planRows, hostRows, tunnelRows, groupRows] = await Promise.all([
    db.select({
      totalItems: sql<number>`COUNT(*)`,
      activeItems: sql<number>`COALESCE(SUM(CASE WHEN ${subscriptionPlans.isActive} = ${sqlBool(true)} THEN 1 ELSE 0 END), 0)`,
    }).from(subscriptionPlans),
    db.select({ count: sql<number>`COUNT(*)` }).from(subscriptionPlanHosts),
    db.select({ count: sql<number>`COUNT(*)` }).from(subscriptionPlanTunnels),
    db.select({
      groupMode: forwardGroups.groupMode,
      count: sql<number>`COUNT(*)`,
    })
      .from(subscriptionPlanForwardGroups)
      .leftJoin(forwardGroups, eq(forwardGroups.id, subscriptionPlanForwardGroups.forwardGroupId))
      .groupBy(forwardGroups.groupMode),
  ]);
  const resources = {
    legacyHosts: Number(hostRows[0]?.count || 0),
    tunnels: Number(tunnelRows[0]?.count || 0),
    ports: 0,
    chains: 0,
    groups: 0,
    otherForwardResources: 0,
  };
  for (const row of groupRows as any[]) {
    const count = Number(row.count || 0);
    const mode = String(row.groupMode || "");
    if (mode === "port") resources.ports += count;
    else if (mode === "chain") resources.chains += count;
    else if (mode === "failover") resources.groups += count;
    else resources.otherForwardResources += count;
  }
  return {
    totalItems: Number(planRows[0]?.totalItems || 0),
    activeItems: Number(planRows[0]?.activeItems || 0),
    resources,
  };
}

export async function listSubscriptionPlansPage(input: PageRequest) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), activeItems: 0 };
  const [totals] = await db
    .select({
      totalItems: sql<number>`COUNT(*)`,
      activeItems: sql<number>`COALESCE(SUM(CASE WHEN ${subscriptionPlans.isActive} = ${sqlBool(true)} THEN 1 ELSE 0 END), 0)`,
    })
    .from(subscriptionPlans);
  const totalItems = Number(totals?.totalItems || 0);
  const activeItems = Number(totals?.activeItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  const rows = await db
    .select()
    .from(subscriptionPlans)
    .orderBy(asc(subscriptionPlans.sortOrder), desc(subscriptionPlans.createdAt), desc(subscriptionPlans.id))
    .limit(window.pageSize)
    .offset(window.offset);
  return {
    ...pageResult(await attachPlanResources(rows as SubscriptionPlan[]), totalItems, window),
    activeItems,
  };
}

export async function getSubscriptionPlanById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, id)).limit(1);
  if (!rows[0]) return undefined;
  return (await attachPlanResources([rows[0]]))[0];
}

export async function createSubscriptionPlan(data: InsertSubscriptionPlan, hostIds: number[], tunnelIds: number[], forwardGroupIds: number[] = [], trafficAddons: any[] = []) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const id = await insertAndGetId("subscription_plans", data as any);
  await setSubscriptionPlanResources(id, hostIds, tunnelIds, forwardGroupIds);
  await setSubscriptionPlanTrafficAddons(id, trafficAddons);
  return getSubscriptionPlanById(id);
}

export async function updateSubscriptionPlan(id: number, data: Partial<InsertSubscriptionPlan>, hostIds?: number[], tunnelIds?: number[], forwardGroupIds?: number[], trafficAddons?: any[]) {
  const db = await getDb();
  if (!db) return undefined;
  await db.update(subscriptionPlans).set({ ...data, updatedAt: nowDate() } as any).where(eq(subscriptionPlans.id, id));
  if (hostIds || tunnelIds || forwardGroupIds) {
    await setSubscriptionPlanResources(
      id,
      hostIds ?? await getPlanHostIds(id),
      tunnelIds ?? await getPlanTunnelIds(id),
      forwardGroupIds ?? await getPlanForwardGroupIds(id),
    );
  }
  if (trafficAddons) await setSubscriptionPlanTrafficAddons(id, trafficAddons);
  return getSubscriptionPlanById(id);
}

export async function freezePlanSubscriberSnapshots(planId: number) {
  const db = await getDb();
  if (!db) return [];
  const currentSnapshot = await snapshotForPlanId(planId);
  if (!currentSnapshot) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({
      id: userSubscriptions.id,
      userId: userSubscriptions.userId,
      planSnapshot: userSubscriptions.planSnapshot,
    })
    .from(userSubscriptions)
    .where(and(
      eq(userSubscriptions.planId, planId),
      eq(userSubscriptions.status, "active"),
      sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
    ));
  const userIds = new Set<number>();
  for (const row of rows as any[]) {
    const userId = Number(row.userId || 0);
    if (userId > 0) userIds.add(userId);
    if (parsePlanSnapshot(row.planSnapshot)) continue;
    await updateUserSubscription(Number(row.id), { planSnapshot: JSON.stringify(currentSnapshot) } as any);
  }
  return Array.from(userIds);
}

export async function syncPlanSubscribers(planId: number) {
  const db = await getDb();
  if (!db) return [];
  const snapshot = await snapshotForPlanId(planId);
  if (!snapshot) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({
      id: userSubscriptions.id,
      userId: userSubscriptions.userId,
    })
    .from(userSubscriptions)
    .where(and(
      eq(userSubscriptions.planId, planId),
      eq(userSubscriptions.status, "active"),
      sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
    ));
  const subscriptionIdsByUser = new Map<number, number[]>();
  for (const row of rows as any[]) {
    const subscriptionId = Number(row.id || 0);
    const userId = Number(row.userId || 0);
    if (subscriptionId <= 0 || userId <= 0) continue;
    const subscriptionIds = subscriptionIdsByUser.get(userId) || [];
    subscriptionIds.push(subscriptionId);
    subscriptionIdsByUser.set(userId, subscriptionIds);
  }
  const affectedUserIds = Array.from(subscriptionIdsByUser.keys());
  for (const [userId, subscriptionIds] of subscriptionIdsByUser) {
    await withTrafficBillingUserTransaction(userId, () => withSubscriptionPortAllocationLock(async () => {
      for (const subscriptionId of subscriptionIds) {
        const current = await getUserSubscriptionById(subscriptionId);
        if (!current || current.status !== "active") continue;
        const saved = parsePlanSnapshot(current.planSnapshot);
        const effectiveSnapshot = buildPlanSnapshot({
          ...snapshot, billingDurationDays: saved?.billingDurationDays, billingAnchorDay: saved?.billingAnchorDay, billingQuantity: saved?.billingQuantity,
        }, saved?.customTerms);
        let block = { start: current.portRangeStart, end: current.portRangeEnd };
        if (effectiveSnapshot.portCount === 0) {
          block = { start: null, end: null };
        } else if (!block.start || !block.end) {
          const allocated = await findAvailableSubscriptionPortBlock(effectiveSnapshot.portCount, effectiveSnapshot.hostIds, effectiveSnapshot.tunnelIds, effectiveSnapshot.forwardGroupIds);
          if (!allocated) throw new Error("套餐可用端口不足，无法分配连续端口段");
          block = allocated;
        }
        await updateUserSubscription(subscriptionId, {
          planSnapshot: JSON.stringify(effectiveSnapshot), portRangeStart: block.start, portRangeEnd: block.end,
        } as any);
      }
      await syncUserSubscriptionEntitlementsUnlocked(userId);
    }));
  }
  return affectedUserIds;
}

export async function deleteSubscriptionPlan(id: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await setSetting(SUBSCRIPTION_PLAN_PAYMENT_MARKER, "1");
    const blockingOrder = await db
      .select({ outTradeNo: paymentOrders.outTradeNo })
      .from(paymentOrders)
      .where(and(
        eq(paymentOrders.planId, id),
        inArray(paymentOrders.status, ["pending", "paid", "processing"] as any),
      ))
      .limit(1);
    if (blockingOrder[0]) {
      throw new Error("套餐仍有待支付或待发放订单，暂时不能删除");
    }
    await db.delete(subscriptionPlanHosts).where(eq(subscriptionPlanHosts.planId, id));
    await db.delete(subscriptionPlanTunnels).where(eq(subscriptionPlanTunnels.planId, id));
    await db.delete(subscriptionPlanForwardGroups).where(eq(subscriptionPlanForwardGroups.planId, id));
    await db.delete(subscriptionPlanTrafficAddons).where(eq(subscriptionPlanTrafficAddons.planId, id));
    await db.delete(subscriptionPlans).where(eq(subscriptionPlans.id, id));
  });
}

export async function setSubscriptionPlanResources(planId: number, hostIds: number[], tunnelIds: number[], forwardGroupIds: number[] = []) {
  const db = await getDb();
  if (!db) return;
  await db.delete(subscriptionPlanHosts).where(eq(subscriptionPlanHosts.planId, planId));
  await db.delete(subscriptionPlanTunnels).where(eq(subscriptionPlanTunnels.planId, planId));
  await db.delete(subscriptionPlanForwardGroups).where(eq(subscriptionPlanForwardGroups.planId, planId));
  const uniqueHostIds = Array.from(new Set(hostIds.filter(id => id > 0)));
  const uniqueTunnelIds = Array.from(new Set(tunnelIds.filter(id => id > 0)));
  const uniqueForwardGroupIds = Array.from(new Set(forwardGroupIds.filter(id => id > 0)));
  if (uniqueHostIds.length > 0) await db.insert(subscriptionPlanHosts).values(uniqueHostIds.map(hostId => ({ planId, hostId })));
  if (uniqueTunnelIds.length > 0) await db.insert(subscriptionPlanTunnels).values(uniqueTunnelIds.map(tunnelId => ({ planId, tunnelId })));
  if (uniqueForwardGroupIds.length > 0) await db.insert(subscriptionPlanForwardGroups).values(uniqueForwardGroupIds.map(forwardGroupId => ({ planId, forwardGroupId })));
}

export async function setSubscriptionPlanTrafficAddons(planId: number, addons: any[] = []) {
  const db = await getDb();
  if (!db) return;
  await db.delete(subscriptionPlanTrafficAddons).where(eq(subscriptionPlanTrafficAddons.planId, planId));
  const rows = normalizeTrafficAddons(addons);
  if (rows.length === 0) return;
  await db.insert(subscriptionPlanTrafficAddons).values(rows.map((addon) => ({
    planId,
    trafficBytes: addon.trafficBytes,
    priceCents: addon.priceCents,
    isActive: addon.isActive,
    sortOrder: addon.sortOrder,
  })));
}

function userSubscriptionsListQuery(db: any, includeRemark = false) {
  const base = db
    .select({
      id: userSubscriptions.id,
      userId: userSubscriptions.userId,
      username: users.username,
      email: users.email,
      name: users.name,
      ...(includeRemark ? { displayRemark: users.displayRemark, userTrafficLimit: users.trafficLimit } : {}),
      userTrafficUsed: users.trafficUsed,
      planId: userSubscriptions.planId,
      planName: subscriptionPlans.name,
      priceCents: subscriptionPlans.priceCents,
      currency: subscriptionPlans.currency,
      durationDays: subscriptionPlans.durationDays,
      cyclePrices: subscriptionPlans.cyclePrices,
      planAcceptsSubscriberRenewal: sql<boolean>`CASE WHEN ${subscriptionPlans.isActive} = ${sqlBool(true)} AND ${subscriptionPlans.isStoreVisible} = ${sqlBool(true)} AND ${subscriptionPlans.allowNewPurchase} = ${sqlBool(false)} THEN ${sqlBool(true)} ELSE ${sqlBool(false)} END`,
      portCount: subscriptionPlans.portCount,
      trafficLimit: subscriptionPlans.trafficLimit,
      trafficMode: subscriptionPlans.trafficMode,
      trafficResetMode: subscriptionPlans.trafficResetMode,
      allowAutoRenew: subscriptionPlans.allowAutoRenew,
      rateLimitMbps: subscriptionPlans.rateLimitMbps,
      maxRules: subscriptionPlans.maxRules,
      maxConnections: subscriptionPlans.maxConnections,
      maxIPs: subscriptionPlans.maxIPs,
      status: userSubscriptions.status,
      source: userSubscriptions.source,
      allowSelfRenew: userSubscriptions.allowSelfRenew,
      autoRenew: userSubscriptions.autoRenew,
      paymentOrderNo: userSubscriptions.paymentOrderNo,
      planSnapshot: userSubscriptions.planSnapshot,
      portRangeStart: userSubscriptions.portRangeStart,
      portRangeEnd: userSubscriptions.portRangeEnd,
      nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
      lastTrafficResetAt: userSubscriptions.lastTrafficResetAt,
      userDismissedAt: userSubscriptions.userDismissedAt,
      adminDismissedAt: userSubscriptions.adminDismissedAt,
      startedAt: userSubscriptions.startedAt,
      expiresAt: userSubscriptions.expiresAt,
      createdAt: userSubscriptions.createdAt,
      updatedAt: userSubscriptions.updatedAt,
    })
    .from(userSubscriptions)
    .leftJoin(users, eq(userSubscriptions.userId, users.id))
    .leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id));
  return base;
}

type SubscriptionListVisibility = "all" | "user" | "admin";

function subscriptionVisibilityConditions(visibility: SubscriptionListVisibility) {
  if (visibility === "user") {
    return [isNull(userSubscriptions.userDismissedAt), isNull(userSubscriptions.adminDismissedAt)];
  }
  if (visibility === "admin") return [isNull(userSubscriptions.adminDismissedAt)];
  return [];
}

export async function listUserSubscriptions(
  userId?: number,
  options: { visibility?: SubscriptionListVisibility; excludeCancelled?: boolean } = {},
) {
  const db = await getDb();
  if (!db) return [];
  const base = userSubscriptionsListQuery(db, options.visibility === "admin");
  const conditions = subscriptionVisibilityConditions(options.visibility || "all");
  if (options.excludeCancelled) conditions.push(ne(userSubscriptions.status, "cancelled"));
  if (userId !== undefined) conditions.push(eq(userSubscriptions.userId, userId));
  const rows = conditions.length > 0
    ? await base.where(and(...conditions)).orderBy(desc(userSubscriptions.createdAt))
    : await base.orderBy(desc(userSubscriptions.createdAt));
  return attachUserSubscriptionDetails(rows);
}

export async function getUserSubscriptionById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await userSubscriptionsListQuery(db)
    .where(eq(userSubscriptions.id, id))
    .limit(1);
  if (!rows[0]) return undefined;
  return (await attachUserSubscriptionDetails(rows))[0];
}

export async function listUserSubscriptionsPage(input: PageRequest & {
  userId?: number;
  status?: "active" | "expired" | "exhausted";
  excludeCancelled?: boolean;
  visibility?: SubscriptionListVisibility;
}) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), activeItems: 0 };
  const conditions = [] as any[];
  if (input.userId !== undefined) conditions.push(eq(userSubscriptions.userId, input.userId));
  if (input.excludeCancelled !== false) conditions.push(sql`${userSubscriptions.status} <> 'cancelled'`);
  conditions.push(...subscriptionVisibilityConditions(input.visibility || "all"));
  const nowSec = Math.floor(Date.now() / 1000);
  const active = and(eq(userSubscriptions.status, "active"),
    sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`);
  if (input.status === "active" || input.status === "exhausted") conditions.push(active);
  if (input.status === "exhausted") {
    // Subscriptions share one effective account quota, including active add-ons.
    // Filter before counting and paging, without duplicating subscriptions.
    const exhaustedUsers = db.select({ id: users.id }).from(users)
      .where(sql`${users.trafficLimit} > 0 AND ${users.trafficUsed} >= ${users.trafficLimit}`);
    conditions.push(inArray(userSubscriptions.userId, exhaustedUsers));
  }
  if (input.status === "expired") conditions.push(or(eq(userSubscriptions.status, "expired"),
    and(eq(userSubscriptions.status, "active"), sql`${userSubscriptions.expiresAt} <= ${nowSec}`)));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const aggregateQuery = db
    .select({
      totalItems: sql<number>`COUNT(*)`,
      activeItems: sql<number>`COALESCE(SUM(CASE
        WHEN ${userSubscriptions.status} = 'active'
          AND (${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})
        THEN 1 ELSE 0 END), 0)`,
    })
    .from(userSubscriptions);
  const [totals] = where ? await aggregateQuery.where(where) : await aggregateQuery;
  const totalItems = Number(totals?.totalItems || 0);
  const activeItems = Number(totals?.activeItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  const listQuery = userSubscriptionsListQuery(db, input.visibility === "admin");
  const rows = where
    ? await listQuery
      .where(where)
      .orderBy(desc(userSubscriptions.createdAt), desc(userSubscriptions.id))
      .limit(window.pageSize)
      .offset(window.offset)
    : await listQuery
      .orderBy(desc(userSubscriptions.createdAt), desc(userSubscriptions.id))
      .limit(window.pageSize)
      .offset(window.offset);
  return {
    ...pageResult(await attachUserSubscriptionDetails(rows), totalItems, window),
    activeItems,
  };
}

async function attachUserSubscriptionDetails<T extends { id: number; planId: number }>(subscriptions: T[]) {
  return attachSubscriptionSnapshots(subscriptions as any);
}

async function getActiveTrafficAddonBreakdowns(subscriptionIds: number[]) {
  const db = await getDb();
  const result = new Map<number, { totalBytes: number; purchasedBytes: number; grantedBytes: number; checkInBytes: number }>();
  const ids = [...new Set(subscriptionIds.filter(id => Number.isInteger(id) && id > 0))];
  if (!db || !ids.length) return result;
  const nowSec = Math.floor(Date.now() / 1000);
  for (let offset = 0; offset < ids.length; offset += 500) {
    const rows = await db
      .select({
        subscriptionId: userTrafficAddons.subscriptionId,
        total: sql<number>`COALESCE(SUM(${userTrafficAddons.trafficBytes}), 0)`,
        purchased: sql<number>`COALESCE(SUM(CASE WHEN ${userTrafficAddons.source} IN ('user', 'plan_purchase') THEN ${userTrafficAddons.trafficBytes} ELSE 0 END), 0)`,
        granted: sql<number>`COALESCE(SUM(CASE WHEN ${userTrafficAddons.source} = 'admin' THEN ${userTrafficAddons.trafficBytes} ELSE 0 END), 0)`,
        checkIn: sql<number>`COALESCE(SUM(CASE WHEN ${inArray(userTrafficAddons.source, CHECK_IN_SOURCES)} THEN ${userTrafficAddons.trafficBytes} ELSE 0 END), 0)`,
      })
      .from(userTrafficAddons)
      .innerJoin(userSubscriptions, eq(userTrafficAddons.subscriptionId, userSubscriptions.id))
      .where(and(
        inArray(userTrafficAddons.subscriptionId, ids.slice(offset, offset + 500)),
        eq(userTrafficAddons.status, "active"),
        sql`(${userTrafficAddons.expiresAt} IS NULL OR ${userTrafficAddons.expiresAt} > ${nowSec})`,
        eq(userSubscriptions.status, "active"),
        sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
      )).groupBy(userTrafficAddons.subscriptionId);
    for (const row of rows) result.set(Number(row.subscriptionId), {
      totalBytes: Number(row.total || 0), purchasedBytes: Number(row.purchased || 0), grantedBytes: Number(row.granted || 0), checkInBytes: Number(row.checkIn || 0),
    });
  }
  return result;
}

/** Permission reads need resource IDs, not add-on prices/traffic aggregates.
 * Keep these reads live: expired subscriptions and revoked access are never
 * accepted from a cross-request authorization cache. */
export async function getActiveUserSubscriptionResourceIds(userId: number, kind: "hostIds" | "tunnelIds" | "forwardGroupIds"): Promise<number[]> {
  try {
    const db = await getDb();
    if (!db) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = await db.select({ planId: userSubscriptions.planId, planSnapshot: userSubscriptions.planSnapshot })
      .from(userSubscriptions).where(and(eq(userSubscriptions.userId, userId), eq(userSubscriptions.status, "active"),
        sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`));
    const ids = new Set<number>();
    const legacyPlans = new Set<number>();
    for (const row of rows) {
      const snapshot = parsePlanSnapshot(row.planSnapshot);
      if (snapshot) for (const id of snapshot[kind]) ids.add(id);
      else legacyPlans.add(Number(row.planId));
    }
    const plans = [...legacyPlans];
    for (let offset = 0; offset < plans.length; offset += 500) {
      const batch = plans.slice(offset, offset + 500);
      const resources = kind === "hostIds"
        ? await db.select({ id: subscriptionPlanHosts.hostId }).from(subscriptionPlanHosts).where(inArray(subscriptionPlanHosts.planId, batch))
        : kind === "tunnelIds"
          ? await db.select({ id: subscriptionPlanTunnels.tunnelId }).from(subscriptionPlanTunnels).where(inArray(subscriptionPlanTunnels.planId, batch))
          : await db.select({ id: subscriptionPlanForwardGroups.forwardGroupId }).from(subscriptionPlanForwardGroups).where(inArray(subscriptionPlanForwardGroups.planId, batch));
      for (const row of resources) ids.add(Number(row.id));
    }
    return [...ids];
  } catch (error) {
    warnActiveSubscriptionLookupFailure(error);
    return [];
  }
}

export async function getActiveUserTrafficAddonBytes(userId: number) {
  const db = await getDb();
  if (!db || !userId) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({ total: sql<number>`COALESCE(SUM(${userTrafficAddons.trafficBytes}), 0)` })
    .from(userTrafficAddons)
    .innerJoin(userSubscriptions, eq(userTrafficAddons.subscriptionId, userSubscriptions.id))
    .where(and(
      eq(userTrafficAddons.userId, userId),
      eq(userTrafficAddons.status, "active"),
      sql`(${userTrafficAddons.expiresAt} IS NULL OR ${userTrafficAddons.expiresAt} > ${nowSec})`,
      eq(userSubscriptions.status, "active"),
      sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
    ));
  return Number(rows?.[0]?.total || 0);
}

export async function getActiveUserSubscriptions(userId?: number) {
  try {
    const db = await getDb();
    if (!db) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const conds: any[] = [
      eq(userSubscriptions.status, "active"),
      sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
    ];
    if (userId !== undefined) conds.push(eq(userSubscriptions.userId, userId));
    const rows = await db
      .select({
        id: userSubscriptions.id,
        userId: userSubscriptions.userId,
        planId: userSubscriptions.planId,
        status: userSubscriptions.status,
        source: userSubscriptions.source,
        allowSelfRenew: userSubscriptions.allowSelfRenew,
        autoRenew: userSubscriptions.autoRenew,
        paymentOrderNo: userSubscriptions.paymentOrderNo,
        planSnapshot: userSubscriptions.planSnapshot,
        portRangeStart: userSubscriptions.portRangeStart,
        portRangeEnd: userSubscriptions.portRangeEnd,
        nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
        lastTrafficResetAt: userSubscriptions.lastTrafficResetAt,
        startedAt: userSubscriptions.startedAt,
        expiresAt: userSubscriptions.expiresAt,
        planName: subscriptionPlans.name,
        portCount: subscriptionPlans.portCount,
        trafficLimit: subscriptionPlans.trafficLimit,
        trafficMode: subscriptionPlans.trafficMode,
        trafficResetMode: subscriptionPlans.trafficResetMode,
        allowAutoRenew: subscriptionPlans.allowAutoRenew,
        rateLimitMbps: subscriptionPlans.rateLimitMbps,
        dynamicRateLimit: subscriptionPlans.dynamicRateLimit,
        maxRules: subscriptionPlans.maxRules,
        maxConnections: subscriptionPlans.maxConnections,
        maxIPs: subscriptionPlans.maxIPs,
      })
      .from(userSubscriptions)
      .leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
      .where(and(...conds))
      .orderBy(desc(userSubscriptions.createdAt));
    return attachSubscriptionSnapshots(rows as any);
  } catch (error) {
    warnActiveSubscriptionLookupFailure(error);
    return [];
  }
}

export async function createUserSubscription(data: InsertUserSubscription) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return insertAndGetId("user_subscriptions", data as any);
}

/** Live, batched accounting lookup. Never use a cross-request entitlement cache
 * or the UI's summary reads (which also load add-ons) on every traffic report. */
export async function getPlanTrafficModesForRules(rules: Array<Parameters<typeof rulePlanTrafficMode>[0] & { id: number }>) {
  const modes = new Map<number, PlanTrafficMode>();
  const userIds = normalizeNumericIds(rules.map(rule => rule.userId));
  if (!userIds.length) return modes;
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const rows: any[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  for (let offset = 0; offset < userIds.length; offset += 400) {
    rows.push(...await db.select({
      userId: userSubscriptions.userId, planId: userSubscriptions.planId,
      planSnapshot: userSubscriptions.planSnapshot, trafficMode: subscriptionPlans.trafficMode, trafficResetMode: subscriptionPlans.trafficResetMode, portCount: subscriptionPlans.portCount,
      portRangeStart: userSubscriptions.portRangeStart, portRangeEnd: userSubscriptions.portRangeEnd,
    }).from(userSubscriptions).leftJoin(subscriptionPlans, eq(subscriptionPlans.id, userSubscriptions.planId))
      .where(and(inArray(userSubscriptions.userId, userIds.slice(offset, offset + 400)),
        eq(userSubscriptions.status, "active"), sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`)));
  }
  const parsed = rows.map(row => ({ ...row, snapshot: parsePlanSnapshot(row.planSnapshot) }));
  const legacyIds = normalizeNumericIds(parsed.filter(row => !row.snapshot).map(row => row.planId));
  const resources = new Map<number, { hostIds: number[]; tunnelIds: number[]; forwardGroupIds: number[] }>();
  for (let offset = 0; offset < legacyIds.length; offset += 400) {
    const ids = legacyIds.slice(offset, offset + 400);
    const [hosts, tunnels, groups] = await Promise.all([
      db.select({ planId: subscriptionPlanHosts.planId, id: subscriptionPlanHosts.hostId }).from(subscriptionPlanHosts).where(inArray(subscriptionPlanHosts.planId, ids)),
      db.select({ planId: subscriptionPlanTunnels.planId, id: subscriptionPlanTunnels.tunnelId }).from(subscriptionPlanTunnels).where(inArray(subscriptionPlanTunnels.planId, ids)),
      db.select({ planId: subscriptionPlanForwardGroups.planId, id: subscriptionPlanForwardGroups.forwardGroupId }).from(subscriptionPlanForwardGroups).where(inArray(subscriptionPlanForwardGroups.planId, ids)),
    ]);
    for (const id of ids) resources.set(id, { hostIds: [], tunnelIds: [], forwardGroupIds: [] });
    for (const row of hosts) resources.get(Number(row.planId))!.hostIds.push(Number(row.id));
    for (const row of tunnels) resources.get(Number(row.planId))!.tunnelIds.push(Number(row.id));
    for (const row of groups) resources.get(Number(row.planId))!.forwardGroupIds.push(Number(row.id));
  }
  const byUser = new Map<number, PlanTrafficEntitlement[]>();
  for (const row of parsed) {
    const source = row.snapshot || resources.get(Number(row.planId));
    if (!source) continue;
    const userId = Number(row.userId);
    const list = byUser.get(userId) || [];
    list.push({ userId, portRangeStart: Number(row.portRangeStart), portRangeEnd: Number(row.portRangeEnd),
      portCount: row.snapshot?.portCount ?? Number(row.portCount),
      trafficMode: row.snapshot?.trafficMode ?? normalizePlanTrafficMode(row.trafficMode),
      hostIds: source.hostIds, tunnelIds: source.tunnelIds, forwardGroupIds: source.forwardGroupIds });
    byUser.set(userId, list);
  }
  for (const rule of rules) {
    const mode = rulePlanTrafficMode(rule, byUser.get(Number(rule.userId)) || []);
    if (mode !== undefined) modes.set(Number(rule.id), mode);
  }
  return modes;
}

export async function updateUserSubscription(id: number, data: Partial<InsertUserSubscription>) {
  const db = await getDb();
  if (!db) return;
  await db.update(userSubscriptions).set({ ...data, updatedAt: nowDate() } as any).where(eq(userSubscriptions.id, id));
}

/** Change whether an administrator-assigned subscription can be renewed by its owner. */
export async function setUserSubscriptionSelfRenewal(id: number, enabled: boolean) {
  const subscription = await getUserSubscriptionById(id);
  if (!subscription) throw new Error("订阅不存在");
  if (subscription.source !== "admin") throw new Error("只有管理员分配的套餐可以修改续费权限");
  if (subscription.status === "cancelled") throw new Error("已取消的订阅不能修改续费权限");
  await updateUserSubscription(id, { allowSelfRenew: Boolean(enabled) } as any);
  return (await getUserSubscriptionById(id)) || { ...subscription, allowSelfRenew: Boolean(enabled) };
}

/** Let a subscriber renew this subscription from their wallet at expiry. */
export async function setUserSubscriptionAutoRenewal(id: number, viewerUserId: number, enabled: boolean) {
  return withUserSubscriptionLock(id, () => withDatabaseTransaction(async () => {
    const subscription = await getUserSubscriptionById(id);
    if (!subscription || Number(subscription.userId) !== Number(viewerUserId)) throw new Error("订阅不存在或无权操作");
    if (subscription.status === "cancelled") throw new Error("已取消的订阅不能设置自动续费");
    if (enabled) {
      const plan = await getSubscriptionPlanById(Number(subscription.planId));
      if (!plan?.allowAutoRenew) throw new Error("该套餐未开放自动续费");
      if (String(plan.currency || "CNY").toUpperCase() !== "CNY") throw new Error("余额自动续费仅支持人民币套餐");
      if (!isUserRenewableSubscriptionSource(subscription.source, Boolean(subscription.allowSelfRenew), planAllowsSubscriberRenewal(plan))) {
        throw new Error("当前订阅不支持自动续费");
      }
    }
    await updateUserSubscription(id, { autoRenew: Boolean(enabled) } as any);
    return (await getUserSubscriptionById(id)) || { ...subscription, autoRenew: Boolean(enabled) };
  }));
}

function validDate(value: unknown): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value as any);
  return Number.isFinite(date.getTime()) ? date : null;
}

function boundTrafficResetAt(resetAt: Date | null, expiresAt: Date | null) {
  if (!resetAt) return null;
  return !expiresAt || resetAt.getTime() < expiresAt.getTime() ? resetAt : null;
}

/** Monthly subscriptions reset on their billing day at the exact expiry time. */
function nextExpiryAlignedTrafficReset(reference: Date, expiresAt: Date, anchorDay: number) {
  const from = billingCalendarParts(reference);
  const to = billingCalendarParts(expiresAt);
  let months = (to.year - from.year) * 12 + to.month - from.month;
  if (billingAddMonthsClamped(expiresAt, -months, anchorDay).getTime() <= reference.getTime()) months -= 1;
  return months > 0 ? billingAddMonthsClamped(expiresAt, -months, anchorDay) : null;
}

function nextBillingMonthlyTrafficReset(start: Date, expiresAt: Date | null, anchorDay?: number) {
  if (anchorDay && expiresAt) return nextExpiryAlignedTrafficReset(start, expiresAt, anchorDay);
  const next = billingStartOfCalendarDay(billingAddMonthsClamped(start, 1));
  return !expiresAt || next.getTime() < expiresAt.getTime() ? next : null;
}

function nextAnchoredSubscriptionTrafficReset(startedAt: unknown, reference: Date, expiresAt: Date | null, anchorDay?: number) {
  if (anchorDay && expiresAt) return nextExpiryAlignedTrafficReset(reference, expiresAt, anchorDay);
  const anchor = validDate(startedAt) || reference;
  const referenceCalendar = billingCalendarParts(reference);
  const anchorCalendar = billingCalendarParts(anchor);
  const monthDelta = Math.max(
    1,
    (referenceCalendar.year - anchorCalendar.year) * 12 + referenceCalendar.month - anchorCalendar.month,
  );
  let months = monthDelta;
  let next = billingStartOfCalendarDay(billingAddMonthsClamped(anchor, months));
  while (next.getTime() <= reference.getTime()) {
    months += 1;
    next = billingStartOfCalendarDay(billingAddMonthsClamped(anchor, months));
  }
  return boundTrafficResetAt(next, expiresAt);
}

function nextConfiguredSubscriptionTrafficReset(
  user: { trafficResetDay?: unknown },
  subscription: { startedAt?: unknown; lastTrafficResetAt?: unknown },
  reference: Date,
  expiresAt: Date | null,
) {
  const resetDay = Math.min(28, Math.max(1, Math.floor(Number(user.trafficResetDay) || 1)));
  let monthOffset = 0;
  let next = billingMonthlyBoundary(reference, resetDay, monthOffset);

  // A subscription created after this month's boundary did not participate in
  // that cycle. A boundary already settled for it must not run twice.
  const startedAt = validDate(subscription.startedAt);
  const lastTrafficResetAt = validDate(subscription.lastTrafficResetAt);
  const handledThrough = Math.max(
    startedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
    lastTrafficResetAt?.getTime() ?? Number.NEGATIVE_INFINITY,
  );
  while (next.getTime() <= handledThrough) {
    monthOffset += 1;
    next = billingMonthlyBoundary(reference, resetDay, monthOffset);
  }
  return boundTrafficResetAt(next, expiresAt);
}

function subscriptionTrafficLimit(row: any) {
  return Number(parsePlanSnapshot(row?.planSnapshot)?.trafficLimit ?? row?.planTrafficLimit ?? row?.trafficLimit ?? 0);
}

function subscriptionTrafficResetMode(row: any): PlanTrafficResetMode {
  return normalizePlanTrafficResetMode(
    parsePlanSnapshot(row?.planSnapshot)?.trafficResetMode
      ?? row?.planTrafficResetMode
      ?? row?.trafficResetMode,
  );
}

function usesOneTimeTraffic(row: any) {
  return subscriptionTrafficLimit(row) > 0 && subscriptionTrafficResetMode(row) === "one_time";
}

function sameEpochSecond(left: unknown, right: unknown) {
  const leftDate = validDate(left);
  const rightDate = validDate(right);
  if (!leftDate || !rightDate) return leftDate === rightDate;
  return Math.floor(leftDate.getTime() / 1000) === Math.floor(rightDate.getTime() / 1000);
}

async function updateActiveTrafficAddonCycleEnd(
  subscriptionId: number,
  nextTrafficResetAt: Date | null,
  expiresAt: Date | null,
) {
  const db = await getDb();
  if (!db || subscriptionId <= 0) return;
  const cycleEnd = nextTrafficResetAt || expiresAt;
  await db.update(userTrafficAddons).set({
    cycleResetAt: cycleEnd,
    expiresAt: cycleEnd,
    updatedAt: nowDate(),
  } as any).where(and(
    eq(userTrafficAddons.subscriptionId, subscriptionId),
    eq(userTrafficAddons.status, "active"),
    ne(userTrafficAddons.source, CHECK_IN_FIXED_SOURCE),
    or(
      ne(userTrafficAddons.source, CHECK_IN_CYCLE_SOURCE),
      isNull(userTrafficAddons.expiresAt),
      sql`${userTrafficAddons.expiresAt} > ${Math.floor(Date.now() / 1000)}`,
    ),
    cycleEnd
      ? or(
        isNull(userTrafficAddons.expiresAt),
        ne(userTrafficAddons.expiresAt, cycleEnd),
        isNull(userTrafficAddons.cycleResetAt),
        ne(userTrafficAddons.cycleResetAt, cycleEnd),
      )
      : or(isNotNull(userTrafficAddons.expiresAt), isNotNull(userTrafficAddons.cycleResetAt)),
  ));
}

async function subscriptionCycleRows(input: { userId?: number; autoResetOnly?: boolean; preserveDue?: boolean } = {}) {
  const db = await getDb();
  if (!db) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  const conditions: any[] = [
    eq(userSubscriptions.status, "active"),
    sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
  ];
  if (input.userId !== undefined) conditions.push(eq(userSubscriptions.userId, input.userId));
  if (input.autoResetOnly) conditions.push(eq(users.trafficAutoReset, true));
  return db.select({
    id: userSubscriptions.id,
    userId: userSubscriptions.userId,
    planSnapshot: userSubscriptions.planSnapshot,
    nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
    lastTrafficResetAt: userSubscriptions.lastTrafficResetAt,
    startedAt: userSubscriptions.startedAt,
    expiresAt: userSubscriptions.expiresAt,
    planTrafficLimit: subscriptionPlans.trafficLimit,
    planTrafficResetMode: subscriptionPlans.trafficResetMode,
    trafficAutoReset: users.trafficAutoReset,
    trafficResetDay: users.trafficResetDay,
  })
    .from(userSubscriptions)
    .innerJoin(users, eq(userSubscriptions.userId, users.id))
    .leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
    .where(and(...conditions));
}

async function alignSubscriptionTrafficCycles(
  reference: Date,
  input: { userId?: number; autoResetOnly?: boolean; preserveDue?: boolean } = {},
) {
  const rows = await subscriptionCycleRows(input);
  let updated = 0;
  for (const row of rows as any[]) {
    const existingResetAt = validDate(row.nextTrafficResetAt);
    if (input.preserveDue && existingResetAt && existingResetAt.getTime() <= reference.getTime()) {
      continue;
    }
    const expiresAt = validDate(row.expiresAt);
    const nextTrafficResetAt = subscriptionTrafficLimit(row) > 0 && !usesOneTimeTraffic(row)
      ? row.trafficAutoReset
        ? nextConfiguredSubscriptionTrafficReset(row, row, reference, expiresAt)
        : nextAnchoredSubscriptionTrafficReset(row.startedAt, reference, expiresAt, parsePlanSnapshot(row.planSnapshot)?.billingAnchorDay)
      : null;
    await updateActiveTrafficAddonCycleEnd(Number(row.id), nextTrafficResetAt, expiresAt);
    if (sameEpochSecond(row.nextTrafficResetAt, nextTrafficResetAt)) continue;
    await updateUserSubscription(Number(row.id), { nextTrafficResetAt } as any);
    updated += 1;
  }
  return updated;
}

async function expireTrafficAddonsForSubscriptionIds(subscriptionIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(subscriptionIds.map(Number).filter((id) => id > 0)));
  if (!db || ids.length === 0) return [];
  const now = nowDate();
  const rows = await db
    .select({ userId: userTrafficAddons.userId })
    .from(userTrafficAddons)
    .where(and(
      eq(userTrafficAddons.status, "active"),
      inArray(userTrafficAddons.subscriptionId, ids),
    ));
  await db.update(userTrafficAddons).set({
    status: "expired",
    expiredAt: now,
    updatedAt: now,
  } as any).where(and(
    eq(userTrafficAddons.status, "active"),
    inArray(userTrafficAddons.subscriptionId, ids),
  ));
  return Array.from(new Set((rows as any[]).map((row: any) => Number(row.userId)).filter((id: number) => id > 0)));
}

async function tryAutoRenewDueSubscription(userId: number, subscriptionId: number, now: Date, renewalDeadlineSec: number) {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select({
    id: userSubscriptions.id,
    userId: userSubscriptions.userId,
    planId: userSubscriptions.planId,
    status: userSubscriptions.status,
    source: userSubscriptions.source,
    allowSelfRenew: userSubscriptions.allowSelfRenew,
    autoRenew: userSubscriptions.autoRenew,
    planSnapshot: userSubscriptions.planSnapshot,
    expiresAt: userSubscriptions.expiresAt,
    startedAt: userSubscriptions.startedAt,
    nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
    lastTrafficResetAt: userSubscriptions.lastTrafficResetAt,
  }).from(userSubscriptions).where(and(
    eq(userSubscriptions.id, subscriptionId),
    eq(userSubscriptions.userId, userId),
    eq(userSubscriptions.status, "active"),
    eq(userSubscriptions.autoRenew, true),
    isNotNull(userSubscriptions.expiresAt),
    sql`${userSubscriptions.expiresAt} <= ${renewalDeadlineSec}`,
  )).limit(1);
  const subscription = rows[0] as any;
  if (!subscription) return false;
  const plan = await getSubscriptionPlanById(Number(subscription.planId));
  if (!plan?.allowAutoRenew || !isUserRenewableSubscriptionSource(subscription.source, Boolean(subscription.allowSelfRenew), planAllowsSubscriberRenewal(plan))) return false;
  const snapshot = parsePlanSnapshot(subscription.planSnapshot) || buildPlanSnapshot(plan);
  const savedDurationDays = Number(snapshot.billingDurationDays || 0);
  const durationDays = Math.max(1, Math.floor(savedDurationDays || Number(plan.durationDays) || 30));
  const renewalPlan = planWithSubscriptionTerms(plan as any, subscription);
  const quantity = snapshot.billingQuantity;
  const cycleDays = durationDays / quantity;
  // A removed payment cycle cannot be priced safely. Leave it to expire
  // without preventing unrelated subscribers from being processed.
  const cycles = planBillingCycles(renewalPlan);
  if (!cycles.some(cycle => cycle.durationDays === cycleDays) || (quantity > 1 && cycles.length === 1)) return false;
  const totals = planCyclePurchaseTotals(renewalPlan, quantity, cycleDays);
  if (totals.priceCents > 0 && String(plan.currency || "CNY").toUpperCase() !== "CNY") return false;
  const balance = await getUserBalance(userId);
  if (balance < totals.priceCents) return false;
  if (totals.priceCents > 0) {
    await addUserBalanceInTransaction(userId, -totals.priceCents, {
      type: "purchase",
      description: `自动续费套餐：${plan.name}`,
    } as any);
  }
  const user = await getUserById(userId);
  const previousExpiresAt = validDate(subscription.expiresAt);
  const renewalStartedAt = previousExpiresAt && previousExpiresAt.getTime() >= Math.floor(now.getTime() / 1000) * 1000
    ? previousExpiresAt : now;
  const { expiresAt, billingAnchorDay } = subscriptionPeriodEnd(renewalStartedAt, durationDays,
    renewalStartedAt === previousExpiresAt ? snapshot.billingAnchorDay : undefined, quantity);
  // Prepayment turns the old expiry into a reset boundary. Keep any outstanding
  // reset until it has actually been settled under the user's billing lock.
  const scheduled = validDate(subscription.nextTrafficResetAt);
  let nextTrafficResetAt: Date | null = null;
  if (snapshot.trafficLimit > 0 && snapshot.trafficResetMode !== "one_time") {
    if (scheduled && scheduled <= now) nextTrafficResetAt = scheduled;
    else if (user?.trafficAutoReset) nextTrafficResetAt = nextConfiguredSubscriptionTrafficReset(user, subscription, now, expiresAt);
    else if (billingAnchorDay) nextTrafficResetAt = renewalStartedAt;
    else nextTrafficResetAt = nextBillingMonthlyTrafficReset(renewalStartedAt, expiresAt);
  }
  await updateUserSubscription(subscriptionId, {
    status: "active",
    expiresAt,
    nextTrafficResetAt,
    planSnapshot: JSON.stringify({ ...snapshot, billingDurationDays: durationDays, billingAnchorDay }),
  } as any);
  await updateActiveTrafficAddonCycleEnd(subscriptionId, nextTrafficResetAt, expiresAt);
  if (snapshot.trafficLimit > 0 && snapshot.trafficResetMode === "one_time") await resetUserTraffic(userId);
  return true;
}

async function expireTrafficAddonsForSubscriptionCycles(
  cycles: Array<{ id: number; dueBoundary: Date }>,
) {
  const db = await getDb();
  if (!db || cycles.length === 0) return [];
  const now = nowDate();
  const userIds = new Set<number>();
  const boundaryBySubscription = new Map<number, number>();
  for (const cycle of cycles) {
    const id = Number(cycle.id || 0);
    const boundarySec = Math.floor(cycle.dueBoundary.getTime() / 1000);
    if (id <= 0 || !Number.isFinite(boundarySec)) continue;
    boundaryBySubscription.set(id, Math.max(boundaryBySubscription.get(id) ?? Number.NEGATIVE_INFINITY, boundarySec));
  }
  for (const [subscriptionId, boundarySec] of boundaryBySubscription) {
    // createdAt is compared strictly so an add-on bought at or after the cycle
    // boundary belongs to the new cycle, even if another panel instance is
    // still finishing the old one.
    const conditions = and(
      eq(userTrafficAddons.subscriptionId, subscriptionId),
      eq(userTrafficAddons.status, "active"),
      ne(userTrafficAddons.source, CHECK_IN_FIXED_SOURCE),
      sql`${userTrafficAddons.createdAt} < ${boundarySec}`,
    );
    const rows = await db.select({ userId: userTrafficAddons.userId })
      .from(userTrafficAddons)
      .where(conditions);
    for (const row of rows as any[]) {
      const userId = Number(row.userId || 0);
      if (userId > 0) userIds.add(userId);
    }
    await db.update(userTrafficAddons).set({
      status: "expired",
      expiredAt: now,
      updatedAt: now,
    } as any).where(conditions);
  }
  return Array.from(userIds);
}

export async function expireDueTrafficAddons(userId?: number) {
  const db = await getDb();
  if (!db) return [];
  const now = nowDate();
  const nowSec = Math.floor(now.getTime() / 1000);
  const conds: any[] = [
    eq(userTrafficAddons.status, "active"),
    sql`${userTrafficAddons.expiresAt} IS NOT NULL`,
    sql`${userTrafficAddons.expiresAt} <= ${nowSec}`,
  ];
  if (userId !== undefined) conds.push(eq(userTrafficAddons.userId, userId));
  const rows = await db
    .select({ userId: userTrafficAddons.userId })
    .from(userTrafficAddons)
    .where(and(...conds));
  await db.update(userTrafficAddons).set({
    status: "expired",
    expiredAt: now,
    updatedAt: now,
  } as any).where(and(...conds));
  return Array.from(new Set((rows as any[]).map((row: any) => Number(row.userId)).filter((id: number) => id > 0)));
}

async function expireInvalidTrafficAddonsForUser(userId: number, now = nowDate()) {
  const db = await getDb();
  if (!db || userId <= 0) return 0;
  const nowSec = Math.floor(now.getTime() / 1000);
  const rows = await db.select({ id: userTrafficAddons.id })
    .from(userTrafficAddons)
    .innerJoin(userSubscriptions, eq(userTrafficAddons.subscriptionId, userSubscriptions.id))
    .where(and(
      eq(userTrafficAddons.userId, userId),
      eq(userTrafficAddons.status, "active"),
      or(
        ne(userSubscriptions.status, "active"),
        and(
          isNotNull(userSubscriptions.expiresAt),
          sql`${userSubscriptions.expiresAt} <= ${nowSec}`,
        ),
      ),
    ));
  const ids = (rows as any[]).map((row) => Number(row.id || 0)).filter((id) => id > 0);
  if (ids.length === 0) return 0;
  await db.update(userTrafficAddons).set({
    status: "expired",
    expiredAt: now,
    updatedAt: now,
  } as any).where(and(
    eq(userTrafficAddons.status, "active"),
    inArray(userTrafficAddons.id, ids),
  ));
  return ids.length;
}

async function withUserSubscriptionLock<T>(id: number, task: () => Promise<T>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [subscription] = await db.select({
    userId: userSubscriptions.userId,
  }).from(userSubscriptions).where(eq(userSubscriptions.id, id)).limit(1);
  if (!subscription) throw new Error("订阅不存在");
  return withTrafficBillingUserTransaction(Number(subscription.userId), task);
}

export async function cancelUserSubscription(id: number) {
  return withUserSubscriptionLock(id, () => withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");
    const [subscription] = await db.select({
      id: userSubscriptions.id,
      userId: userSubscriptions.userId,
      status: userSubscriptions.status,
      adminDismissedAt: userSubscriptions.adminDismissedAt,
    }).from(userSubscriptions).where(eq(userSubscriptions.id, id)).limit(1);
    if (!subscription) throw new Error("订阅不存在");
    if (subscription.adminDismissedAt) throw new Error("该订阅已删除");
    if (subscription.status !== "cancelled") {
      await updateUserSubscription(id, { status: "cancelled" } as any);
    }
    await expireTrafficAddonsForSubscriptionIds([id]);
    const limits = await syncUserSubscriptionEntitlements(Number(subscription.userId));
    return {
      id: Number(subscription.id),
      userId: Number(subscription.userId),
      trafficLimit: limits.trafficLimit,
    };
  }));
}

export async function dismissCancelledUserSubscription(input: {
  id: number;
  viewerUserId: number;
  isAdmin: boolean;
}) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");
    const [subscription] = await db.select({
      id: userSubscriptions.id,
      userId: userSubscriptions.userId,
      status: userSubscriptions.status,
    }).from(userSubscriptions).where(eq(userSubscriptions.id, input.id)).limit(1);
    if (!subscription) throw new Error("订阅不存在");
    if (subscription.status !== "cancelled") throw new Error("只能删除已取消的订阅记录");
    if (!input.isAdmin && Number(subscription.userId) !== Number(input.viewerUserId)) {
      throw new Error("无权删除该订阅记录");
    }

    const dismissedAt = nowDate();
    await db.update(userSubscriptions).set(input.isAdmin
      ? { adminDismissedAt: dismissedAt, updatedAt: dismissedAt } as any
      : { userDismissedAt: dismissedAt, updatedAt: dismissedAt } as any)
      .where(eq(userSubscriptions.id, input.id));
    return { id: Number(subscription.id), userId: Number(subscription.userId) };
  });
}

export async function dismissExpiredUserSubscription(id: number) {
  return withUserSubscriptionLock(id, async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");
    // Use the same database lock as checkout so a renewal cannot be created
    // between the order check and hiding its target subscription.
    await setSetting(SUBSCRIPTION_PLAN_PAYMENT_MARKER, "1");
    const [subscription] = await db.select().from(userSubscriptions).where(eq(userSubscriptions.id, id)).limit(1);
    if (!subscription || subscription.status !== "expired") throw new Error("只能删除已过期的订阅");
    if (subscription.adminDismissedAt) return;
    const [order] = await db.select({ id: paymentOrders.id }).from(paymentOrders).where(and(
      eq(paymentOrders.subscriptionId, id),
      inArray(paymentOrders.status, ["pending", "paid", "processing"]),
    )).limit(1);
    if (order) throw new Error("该订阅仍有待支付或待发放的续费订单");
    await db.update(userSubscriptions).set({ adminDismissedAt: nowDate() }).where(eq(userSubscriptions.id, id));
  });
}

async function reserveAdminRenewalPorts(subscription: typeof userSubscriptions.$inferSelect, plan: Awaited<ReturnType<typeof getSubscriptionPlanById>>, now: Date) {
  if (subscription.status === "active" && (!subscription.expiresAt || new Date(subscription.expiresAt) > now)) return {};
  const snapshot = parsePlanSnapshot(subscription.planSnapshot) ?? (plan ? buildPlanSnapshot(plan) : null);
  if (!snapshot) throw new Error("套餐不存在");
  const block = snapshot.customTerms?.portCount !== undefined && snapshot.portCount > 0
    ? await resizeSubscriptionPortBlock(subscription, snapshot)
    : await findAvailableSubscriptionPortBlock(snapshot.portCount, snapshot.hostIds, snapshot.tunnelIds, snapshot.forwardGroupIds);
  if (!block) throw new Error("套餐可用端口不足，无法分配连续端口段");
  return { portRangeStart: block.start, portRangeEnd: block.end };
}

export async function updateUserSubscriptionTerms(id: number, changes: SubscriptionTerms) {
  return withUserSubscriptionLock(id, () => withSubscriptionPortAllocationLock(async () => {
    const subscription = await getUserSubscriptionById(id);
    if (!subscription || subscription.adminDismissedAt || subscription.status === "cancelled") {
      throw new Error("订阅不存在或已取消");
    }
    const plan = await getSubscriptionPlanById(Number(subscription.planId));
    if (!plan) throw new Error("套餐不存在");
    const current = parsePlanSnapshot(subscription.planSnapshot) ?? buildPlanSnapshot(plan);
    if (changes.renewalPrices) {
      const cycles = new Set(planBillingCycles(plan).map(cycle => cycle.durationDays));
      const priceDays = changes.renewalPrices.map(price => price.durationDays);
      if (priceDays.some(days => !cycles.has(days)) || new Set(priceDays).size !== priceDays.length) {
        throw new Error("所选付款周期不可购买");
      }
      if (changes.renewalPrices.some(({ priceCents }) => !Number.isSafeInteger(priceCents) || priceCents < 0 || priceCents > MAX_PLAN_PURCHASE_AMOUNT_CENTS)) {
        throw new Error("套餐金额或有效期超出有效范围");
      }
    }
    const customTerms = { ...current.customTerms, ...changes };
    const snapshot = buildPlanSnapshot(current, customTerms);
    const userId = Number(subscription.userId);
    const now = nowDate();
    const expiresAt = validDate(subscription.expiresAt);
    const active = subscription.status === "active" && (!expiresAt || expiresAt > now);
    const patch: Partial<InsertUserSubscription> = { planSnapshot: JSON.stringify(snapshot) };
    if (snapshot.portCount !== current.portCount && (active || snapshot.portCount === 0)) {
      const block = snapshot.portCount > 0
        ? await resizeSubscriptionPortBlock(subscription, snapshot)
        : { start: null, end: null };
      if (!block) throw new Error("无法调整端口数，当前可分配端口不足或新端口段无法保留现有规则");
      patch.portRangeStart = block.start;
      patch.portRangeEnd = block.end;
    }
    if (active && ((snapshot.trafficLimit > 0) !== (current.trafficLimit > 0)
      || snapshot.trafficResetMode !== current.trafficResetMode)) {
      const user = await getUserById(userId);
      patch.nextTrafficResetAt = snapshot.trafficLimit === 0 || snapshot.trafficResetMode === "one_time" ? null
        : user?.trafficAutoReset ? nextConfiguredSubscriptionTrafficReset(user, subscription, now, expiresAt)
        : nextBillingMonthlyTrafficReset(now, expiresAt, snapshot.billingAnchorDay);
    }
    await updateUserSubscription(id, patch);
    if (active && (snapshot.portCount !== current.portCount || snapshot.trafficLimit !== current.trafficLimit)) {
      await syncUserSubscriptionEntitlementsUnlocked(userId);
    }
    return { id, userId };
  }));
}

async function setUserSubscriptionExpiresAtUnlocked(id: number, expiresAt: Date | null) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const rows = await db.select().from(userSubscriptions).where(eq(userSubscriptions.id, id)).limit(1);
  const subscription = rows[0] as any;
  if (!subscription) throw new Error("订阅不存在");
  if (subscription.adminDismissedAt) throw new Error("该订阅已删除");
  if (subscription.status === "cancelled") throw new Error("已取消的订阅不能更改到期时间");
  const nextExpiresAt = expiresAt ? new Date(expiresAt) : null;
  if (nextExpiresAt && !Number.isFinite(nextExpiresAt.getTime())) throw new Error("到期时间无效");
  const now = nowDate();
  const expired = !!nextExpiresAt && nextExpiresAt.getTime() <= now.getTime();
  let nextTrafficResetAt = subscription.nextTrafficResetAt ? new Date(subscription.nextTrafficResetAt) : null;
  const plan = await getSubscriptionPlanById(Number(subscription.planId));
  const user = await getUserById(Number(subscription.userId));
  const subscriptionSnapshot = parsePlanSnapshot((subscription as any).planSnapshot);
  const subscriptionTrafficLimit = Number(subscriptionSnapshot?.trafficLimit ?? plan?.trafficLimit ?? 0);
  if (subscriptionTrafficLimit > 0 && !expired && subscriptionTrafficResetMode({ planSnapshot: subscription.planSnapshot, trafficResetMode: plan?.trafficResetMode }) !== "one_time") {
    if ((user as any)?.trafficAutoReset) {
      nextTrafficResetAt = nextConfiguredSubscriptionTrafficReset(user as any, subscription, now, nextExpiresAt);
    } else if (
      subscriptionSnapshot?.billingAnchorDay ||
      !nextTrafficResetAt ||
      !Number.isFinite(nextTrafficResetAt.getTime()) ||
      nextTrafficResetAt.getTime() <= now.getTime() ||
      (nextExpiresAt && nextTrafficResetAt.getTime() >= nextExpiresAt.getTime())
    ) {
      nextTrafficResetAt = nextBillingMonthlyTrafficReset(now, nextExpiresAt, subscriptionSnapshot?.billingAnchorDay);
    }
    if (nextTrafficResetAt && nextExpiresAt && nextTrafficResetAt.getTime() >= nextExpiresAt.getTime()) {
      nextTrafficResetAt = null;
    }
  } else {
    nextTrafficResetAt = null;
  }
  await updateUserSubscription(id, {
    ...(expired ? {} : await reserveAdminRenewalPorts(subscription, plan, now)),
    status: expired ? "expired" : "active",
    expiresAt: nextExpiresAt,
    nextTrafficResetAt,
  } as any);
  await updateActiveTrafficAddonCycleEnd(id, nextTrafficResetAt, nextExpiresAt);
  if (expired) await expireTrafficAddonsForSubscriptionIds([id]);
  const limits = await syncUserSubscriptionEntitlements(Number(subscription.userId));
  return {
    id,
    userId: Number(subscription.userId),
    expiresAt: nextExpiresAt,
    nextTrafficResetAt,
    trafficLimit: limits.trafficLimit,
  };
}

export async function setUserSubscriptionExpiresAt(id: number, expiresAt: Date | null) {
  return withUserSubscriptionLock(id, () => withSubscriptionPortAllocationLock(
    () => setUserSubscriptionExpiresAtUnlocked(id, expiresAt),
  ));
}

async function extendUserSubscriptionUnlocked(id: number, days: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const extraDays = Math.floor(Number(days || 0));
  if (!Number.isFinite(extraDays) || extraDays <= 0) throw new Error("延长天数必须大于 0");
  const rows = await db.select().from(userSubscriptions).where(eq(userSubscriptions.id, id)).limit(1);
  const subscription = rows[0] as any;
  if (!subscription) throw new Error("订阅不存在");
  if (subscription.adminDismissedAt) throw new Error("该订阅已删除");
  if (subscription.status === "cancelled") throw new Error("已取消的订阅不能延长");
  if (!subscription.expiresAt) throw new Error("永久订阅无需延长");
  const now = nowDate();
  const currentExpiresAt = new Date(subscription.expiresAt);
  const base = Number.isFinite(currentExpiresAt.getTime()) && currentExpiresAt.getTime() > now.getTime()
    ? currentExpiresAt
    : now;
  const expiresAt = new Date(base.getTime() + extraDays * 24 * 3600 * 1000);
  let nextTrafficResetAt = subscription.nextTrafficResetAt ? new Date(subscription.nextTrafficResetAt) : null;
  const plan = await getSubscriptionPlanById(Number(subscription.planId));
  const user = await getUserById(Number(subscription.userId));
  const subscriptionSnapshot = parsePlanSnapshot((subscription as any).planSnapshot);
  const subscriptionTrafficLimit = Number(subscriptionSnapshot?.trafficLimit ?? plan?.trafficLimit ?? 0);
  if (subscriptionTrafficLimit > 0 && subscriptionTrafficResetMode({ planSnapshot: subscription.planSnapshot, trafficResetMode: plan?.trafficResetMode }) !== "one_time") {
    if ((user as any)?.trafficAutoReset) {
      nextTrafficResetAt = nextConfiguredSubscriptionTrafficReset(user as any, subscription, now, expiresAt);
    } else if (subscriptionSnapshot?.billingAnchorDay || !nextTrafficResetAt || !Number.isFinite(nextTrafficResetAt.getTime()) || nextTrafficResetAt.getTime() <= now.getTime()) {
      nextTrafficResetAt = nextBillingMonthlyTrafficReset(now, expiresAt, subscriptionSnapshot?.billingAnchorDay);
    }
    if (nextTrafficResetAt && nextTrafficResetAt.getTime() >= expiresAt.getTime()) nextTrafficResetAt = null;
  } else {
    nextTrafficResetAt = null;
  }
  await updateUserSubscription(id, {
    ...await reserveAdminRenewalPorts(subscription, plan, now),
    status: "active",
    expiresAt,
    nextTrafficResetAt,
  } as any);
  await updateActiveTrafficAddonCycleEnd(id, nextTrafficResetAt, expiresAt);
  const limits = await syncUserSubscriptionEntitlements(Number(subscription.userId));
  return {
    id,
    userId: Number(subscription.userId),
    expiresAt,
    nextTrafficResetAt,
    trafficLimit: limits.trafficLimit,
  };
}

export async function expireUserSubscriptions() {
  const db = await getDb();
  if (!db) return 0;
  const now = nowDate();
  const nowSec = Math.floor(now.getTime() / 1000);
  // Renew shortly before the boundary so normal scheduler jitter does not
  // leave an automatically renewing subscription temporarily expired.
  const renewalDeadlineSec = nowSec + 120;
  const [subscriptionCandidates, autoRenewCandidates, addonCandidates] = await Promise.all([
    db.select({ userId: userSubscriptions.userId })
      .from(userSubscriptions)
      .where(and(
        eq(userSubscriptions.status, "active"),
        isNotNull(userSubscriptions.expiresAt),
        sql`${userSubscriptions.expiresAt} <= ${nowSec}`,
      )),
    db.select({ userId: userSubscriptions.userId })
      .from(userSubscriptions)
      .innerJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
      .where(and(
        eq(userSubscriptions.status, "active"),
        eq(userSubscriptions.autoRenew, true),
        eq(subscriptionPlans.allowAutoRenew, true),
        isNotNull(userSubscriptions.expiresAt),
        sql`${userSubscriptions.expiresAt} <= ${renewalDeadlineSec}`,
      )),
    db.select({ userId: userTrafficAddons.userId })
      .from(userTrafficAddons)
      .innerJoin(userSubscriptions, eq(userTrafficAddons.subscriptionId, userSubscriptions.id))
      .where(and(
        eq(userTrafficAddons.status, "active"),
        or(
          and(
            isNotNull(userTrafficAddons.expiresAt),
            sql`${userTrafficAddons.expiresAt} <= ${nowSec}`,
          ),
          ne(userSubscriptions.status, "active"),
          and(
            isNotNull(userSubscriptions.expiresAt),
            sql`${userSubscriptions.expiresAt} <= ${nowSec}`,
          ),
        ),
      )),
  ]);
  const userIds = Array.from(new Set([
    ...(subscriptionCandidates as any[]).map((row) => Number(row.userId || 0)),
    ...(autoRenewCandidates as any[]).map((row) => Number(row.userId || 0)),
    ...(addonCandidates as any[]).map((row) => Number(row.userId || 0)),
  ].filter((userId) => userId > 0)));
  const addonCandidateUserIds = new Set(
    (addonCandidates as any[])
      .map((row) => Number(row.userId || 0))
      .filter((userId) => userId > 0),
  );
  let expiredCount = 0;
  for (const userId of userIds) {
    await withTrafficBillingUserLock(userId, async () => {
      const outcome = await withDatabaseTransaction(async () => {
        await lockTrafficBillingUserRow(userId);
        const txDb = await getDb();
        if (!txDb) throw new Error("Database not available");
        const rules = await getForwardRulesForUserSync(userId);
        const userBeforeSync = await getUserById(userId);
        const autoRenewRows = await txDb.select({ id: userSubscriptions.id })
          .from(userSubscriptions)
          .innerJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
          .where(and(
            eq(userSubscriptions.userId, userId),
            eq(userSubscriptions.status, "active"),
            eq(userSubscriptions.autoRenew, true),
            eq(subscriptionPlans.allowAutoRenew, true),
            isNotNull(userSubscriptions.expiresAt),
            sql`${userSubscriptions.expiresAt} <= ${renewalDeadlineSec}`,
          ));
        let autoRenewed = false;
        for (const row of autoRenewRows as any[]) {
          autoRenewed = await tryAutoRenewDueSubscription(userId, Number(row.id), now, renewalDeadlineSec) || autoRenewed;
        }
        const dueRows = await txDb.select({
          id: userSubscriptions.id,
          expiresAt: userSubscriptions.expiresAt,
          planSnapshot: userSubscriptions.planSnapshot,
        })
          .from(userSubscriptions)
          .where(and(
            eq(userSubscriptions.userId, userId),
            eq(userSubscriptions.status, "active"),
            isNotNull(userSubscriptions.expiresAt),
            sql`${userSubscriptions.expiresAt} <= ${nowSec}`,
          ));
        const expiredSubscriptionIds: number[] = [];
        let expiredOneTimeTraffic = false;
        for (const row of dueRows as any[]) {
          const id = Number(row.id || 0);
          if (id <= 0) continue;
          const result = await executeRaw(
            `UPDATE ${quoteDbIdentifier("user_subscriptions")}
             SET ${quoteDbIdentifier("status")} = 'expired', ${quoteDbIdentifier("updatedAt")} = ?
             WHERE ${quoteDbIdentifier("id")} = ?
               AND ${quoteDbIdentifier("userId")} = ?
               AND ${quoteDbIdentifier("status")} = 'active'
               AND ${quoteDbIdentifier("expiresAt")} IS NOT NULL
               AND ${quoteDbIdentifier("expiresAt")} <= ?`,
            [nowSec, id, userId, nowSec],
          );
          if (rawAffectedRows(result) > 0) {
            expiredSubscriptionIds.push(id);
            if (usesOneTimeTraffic(row)) expiredOneTimeTraffic = true;
          }
        }

        // A one-time package owns the traffic accumulated during its validity
        // period. Once that period ends, start the next package from zero.
        if (expiredOneTimeTraffic) {
          const remaining = await getActiveUserSubscriptions(userId);
          if (!remaining.some((item: any) => usesOneTimeTraffic(item))) await resetUserTraffic(userId);
        }

        await expireDueTrafficAddons(userId);
        await expireTrafficAddonsForSubscriptionIds(expiredSubscriptionIds);
        await expireInvalidTrafficAddonsForUser(userId, now);
        const limits = await syncUserSubscriptionEntitlementsUnlocked(userId);
        const active = await getActiveUserSubscriptions(userId);
        const accessBecameDisabled = !!(userBeforeSync as any)?.canAddRules && !limits.canAddRules;
        return {
          expiredCount: expiredSubscriptionIds.length,
          rules,
          // Even when another subscription remains active, the resource ACL
          // may have changed. Invalidate the Agent's stable heartbeat plan so
          // it gates and removes rules that belonged only to the expired
          // subscription. Add-on expiry can also cross the traffic limit and
          // therefore needs the same runtime refresh.
          shouldRefreshRuntime: expiredSubscriptionIds.length > 0 || autoRenewed || addonCandidateUserIds.has(userId),
          shouldResetRuntime: active.length === 0 || accessBecameDisabled,
        };
      });
      expiredCount += outcome.expiredCount;
      if (!outcome.shouldRefreshRuntime) return;

      if (outcome.shouldResetRuntime) {
        await resetForwardRulesForUserSync(userId);
      }
      const hostIds = new Set<number>();
      const tunnelIds = new Set<number>();
      for (const rule of outcome.rules as any[]) {
        if (rule.hostId) hostIds.add(Number(rule.hostId));
        if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
      }
      for (const tunnelId of tunnelIds) {
        const tunnel = await getTunnelById(tunnelId);
        if (tunnel) {
          await updateTunnel(tunnelId, { isRunning: false } as any);
          hostIds.add(Number(tunnel.entryHostId));
          hostIds.add(Number(tunnel.exitHostId));
        }
      }
      for (const hostId of hostIds) {
        if (hostId > 0) pushAgentRefresh(hostId, "subscription-expired");
      }
    });
  }
  return expiredCount;
}

export async function getEffectiveUserPlanLimits(userId: number) {
  const active = await getActiveUserSubscriptions(userId);
  if (active.length === 0) {
    return {
      canAddRules: false,
      allowForwardXTunnel: false,
      maxPorts: 0,
      maxRules: 0,
      maxConnections: 0,
      maxIPs: 0,
      baseTrafficLimit: 0,
      addonTrafficLimit: 0,
      trafficLimit: 0,
      gostRateLimitIn: 0,
      gostRateLimitOut: 0,
      expiresAt: null as Date | null,
    };
  }

  let expiresAt: Date | null = null;
  const maxOf = (field: string) => Math.max(...active.map((sub: any) => Number(sub[field] || 0)));
  const sumWithUnlimited = (field: string) => {
    if (active.some((sub: any) => Number(sub[field] || 0) === 0)) return 0;
    return active.reduce((total, sub: any) => total + Math.max(0, Number(sub[field] || 0)), 0);
  };
  for (const sub of active as any[]) {
    const subExpiresAt = sub.expiresAt ? new Date(sub.expiresAt) : null;
    if (!subExpiresAt) {
      expiresAt = null;
      break;
    }
    if (!expiresAt || subExpiresAt.getTime() > expiresAt.getTime()) expiresAt = subExpiresAt;
  }

  const hasUnlimitedTraffic = (active as any[]).some((sub: any) => Number(sub.trafficLimit || 0) === 0);
  const baseTrafficLimit = hasUnlimitedTraffic
    ? 0
    : active.reduce((total, sub: any) => total + Math.max(0, Number(sub.trafficLimit || 0)), 0);
  const addonTrafficLimit = baseTrafficLimit > 0 ? await getActiveUserTrafficAddonBytes(userId) : 0;

  return {
    canAddRules: true,
    allowForwardXTunnel: true,
    maxPorts: sumWithUnlimited("portCount"),
    maxRules: sumWithUnlimited("maxRules"),
    maxConnections: sumWithUnlimited("maxConnections"),
    maxIPs: sumWithUnlimited("maxIPs"),
    baseTrafficLimit,
    addonTrafficLimit,
    trafficLimit: baseTrafficLimit > 0 ? baseTrafficLimit + addonTrafficLimit : baseTrafficLimit,
    gostRateLimitIn: maxOf("rateLimitMbps"),
    gostRateLimitOut: maxOf("rateLimitMbps"),
    expiresAt,
  };
}

function normalizeForwardAccessPauseReason(value: unknown): ForwardAccessPauseReason {
  const reason = String(value || "").trim();
  if (reason === "manual" || reason === "traffic_billing_balance" || reason === "traffic_limit" || reason === "expired") {
    return reason;
  }
  return null;
}

function isExpiredAt(value: unknown) {
  return !!value && new Date(value as any).getTime() <= Date.now();
}

function isTrafficLimitExceeded(trafficUsed: unknown, trafficLimit: unknown) {
  const limit = Number(trafficLimit || 0);
  return limit > 0 && Number(trafficUsed || 0) >= limit;
}

function positiveInt(value: unknown) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function mergeLimitValue(sources: Array<{ active: boolean; value: unknown }>) {
  let hasSource = false;
  let max = 0;
  for (const source of sources) {
    if (!source.active) continue;
    hasSource = true;
    const value = positiveInt(source.value);
    if (value === 0) return 0;
    max = Math.max(max, value);
  }
  return hasSource ? max : 0;
}

function latestExpiresAtValue(sources: Array<{ active: boolean; value: unknown }>): Date | null {
  let latest: Date | null = null;
  for (const source of sources) {
    if (!source.active) continue;
    if (!source.value) return null;
    const date = new Date(source.value as any);
    if (!Number.isFinite(date.getTime())) continue;
    if (!latest || date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

export function mergeManualAndPlanLimits(user: any, planLimits: any) {
  // A manual administrator pause is an explicit deny that must remain in
  // force while plans are bought, renewed, or re-synchronised.  Keep this
  // guard here as well as in the entitlement synchroniser because callers
  // use the merged limits directly when deciding whether to recover rules.
  const manuallyPaused = user?.role !== "admin"
    && normalizeForwardAccessPauseReason(user?.forwardAccessPauseReason) === "manual";
  const manualCanAddRules = !!user?.manualCanAddRules;
  const planCanAddRules = !!planLimits?.canAddRules;
  const manualAllowForwardXTunnel = !!user?.manualAllowForwardXTunnel;
  const planAllowForwardXTunnel = !!planLimits?.allowForwardXTunnel;
  const manualDefaultActive = manualCanAddRules && !planCanAddRules;
  const manualMaxRules = positiveInt(user?.manualMaxRules);
  const manualMaxPorts = positiveInt(user?.manualMaxPorts);
  const manualMaxConnections = positiveInt(user?.manualMaxConnections);
  const manualMaxIPs = positiveInt(user?.manualMaxIPs);
  const manualTrafficLimit = positiveInt(user?.manualTrafficLimit);
  const manualGostRateLimitIn = positiveInt(user?.manualGostRateLimitIn);
  const manualGostRateLimitOut = positiveInt(user?.manualGostRateLimitOut);
  const planBaseTrafficLimit = positiveInt(
    planLimits?.baseTrafficLimit === undefined
      ? planLimits?.trafficLimit
      : planLimits.baseTrafficLimit,
  );
  const addonTrafficLimit = planCanAddRules ? positiveInt(planLimits?.addonTrafficLimit) : 0;
  const baseTrafficLimit = mergeLimitValue([
    { active: planCanAddRules, value: planBaseTrafficLimit },
    { active: manualDefaultActive || manualTrafficLimit > 0, value: manualTrafficLimit },
  ]);
  return {
    canAddRules: !manuallyPaused && (manualCanAddRules || planCanAddRules),
    allowForwardXTunnel: !manuallyPaused && (manualAllowForwardXTunnel || planAllowForwardXTunnel),
    maxPorts: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.maxPorts },
      { active: manualDefaultActive || manualMaxPorts > 0, value: manualMaxPorts },
    ]),
    maxRules: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.maxRules },
      { active: manualDefaultActive || manualMaxRules > 0, value: manualMaxRules },
    ]),
    maxConnections: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.maxConnections },
      { active: manualDefaultActive || manualMaxConnections > 0, value: manualMaxConnections },
    ]),
    maxIPs: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.maxIPs },
      { active: manualDefaultActive || manualMaxIPs > 0, value: manualMaxIPs },
    ]),
    trafficLimit: baseTrafficLimit > 0 ? baseTrafficLimit + addonTrafficLimit : baseTrafficLimit,
    gostRateLimitIn: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.gostRateLimitIn },
      { active: manualDefaultActive || manualGostRateLimitIn > 0, value: manualGostRateLimitIn },
    ]),
    gostRateLimitOut: mergeLimitValue([
      { active: planCanAddRules, value: planLimits?.gostRateLimitOut },
      { active: manualDefaultActive || manualGostRateLimitOut > 0, value: manualGostRateLimitOut },
    ]),
    expiresAt: latestExpiresAtValue([
      { active: planCanAddRules, value: planLimits?.expiresAt },
      { active: manualDefaultActive || !!user?.manualExpiresAt, value: user?.manualExpiresAt },
    ]),
  };
}

export type ForwardAccessCheckResult = {
  allowed: boolean;
  restored: boolean;
  user: any | null;
  restoredRuleIds?: number[];
  reason?: ForwardAccessPauseReason | "not_found" | "no_access";
  message?: string;
};

async function restoreUserForwardRulesIfEligible(userId: number) {
  const user = await getUserById(userId) as any;
  if (
    !user
    || user.accountEnabled === false
    || !user.canAddRules
    || String(user.forwardAccessPauseReason || "").trim()
  ) {
    return { affectedRuleIds: [] as number[], restoredRuleIds: [] as number[], forwardGroupIds: [] as number[] };
  }
  const affectedRuleIds = await getUserForwardRuleIdsDisabledByAccess(userId);
  if (affectedRuleIds.length === 0) {
    return { affectedRuleIds, restoredRuleIds: [] as number[], forwardGroupIds: [] as number[] };
  }
  const recovery = await scheduleUserForwardRulesAfterAccessRecovery(userId);
  return {
    affectedRuleIds,
    restoredRuleIds: recovery?.enabledRuleIds ?? [],
    forwardGroupIds: [] as number[],
  };
}

export async function extendUserSubscription(id: number, days: number) {
  return withUserSubscriptionLock(id, () => withSubscriptionPortAllocationLock(
    () => extendUserSubscriptionUnlocked(id, days),
  ));
}

async function recoverUserForwardAccessIfEligibleUnlocked(
  userId: number,
  options: { allowTrafficBillingRecovery?: boolean } = {},
): Promise<ForwardAccessCheckResult> {
  await expireDueTrafficAddons(userId);
  const user = await getUserById(userId);
  if (!user) {
    return { allowed: false, restored: false, user: null, reason: "not_found", message: "用户不存在" };
  }
  if ((user as any).role === "admin") {
    return { allowed: true, restored: false, user };
  }

  const pauseReason = normalizeForwardAccessPauseReason((user as any).forwardAccessPauseReason);
  if (pauseReason === "manual") {
    return {
      allowed: false,
      restored: false,
      user,
      reason: "manual",
      message: "转发权限已由管理员暂停，请联系管理员开启",
    };
  }

  const limits = await getEffectiveUserPlanLimits(userId);
  const billingResources = await getUserUsableTrafficBillingResourceIds(userId);
  const effectiveLimits = mergeManualAndPlanLimits(user, limits);
  const hasTrafficBillingResource = billingResources.hostIds.length > 0 || billingResources.tunnelIds.length > 0 || billingResources.forwardGroupIds.length > 0;
  const hasTrafficBillingBalance = Number((user as any).balanceCents || 0) > 0;
  if (pauseReason === "traffic_billing_balance" && hasTrafficBillingResource && !hasTrafficBillingBalance) {
    return {
      allowed: false,
      restored: false,
      user,
      reason: "traffic_billing_balance",
      message: "流量计费余额不足，请充值后再启用规则",
    };
  }

  if (effectiveLimits.canAddRules) {
    if (isTrafficLimitExceeded((user as any).trafficUsed, effectiveLimits.trafficLimit)) {
      if (options.allowTrafficBillingRecovery && hasTrafficBillingResource && hasTrafficBillingBalance) {
        let restored = !(user as any).canAddRules || !!pauseReason;
        await updateUserTrafficSettings(userId, {
          ...effectiveLimits,
          canAddRules: true,
          allowForwardXTunnel: true,
          forwardAccessPauseReason: null,
        });
        const ruleRecovery = await restoreUserForwardRulesIfEligible(userId);
        restored = restored || ruleRecovery.affectedRuleIds.length > 0;
        return {
          allowed: true,
          restored,
          restoredRuleIds: ruleRecovery.restoredRuleIds,
          user: await getUserById(userId) ?? user,
        };
      }
      if ((user as any).canAddRules || pauseReason !== "traffic_limit") {
        await setUserForwardAccess(userId, false, "traffic_limit");
      }
      return {
        allowed: false,
        restored: false,
        user: await getUserById(userId) ?? user,
        reason: "traffic_limit",
        message: "套餐流量已用完，请购买附加流量包或等待下个周期重置后再启用规则",
      };
    }

    let restored = !(user as any).canAddRules || !!pauseReason;
    await updateUserTrafficSettings(userId, {
      ...effectiveLimits,
      canAddRules: true,
      allowForwardXTunnel: true,
      forwardAccessPauseReason: null,
    });
    const ruleRecovery = await restoreUserForwardRulesIfEligible(userId);
    restored = restored || ruleRecovery.affectedRuleIds.length > 0;
    return {
      allowed: true,
      restored,
      restoredRuleIds: ruleRecovery.restoredRuleIds,
      user: await getUserById(userId) ?? user,
    };
  }

  if (isExpiredAt((user as any).expiresAt) && !hasTrafficBillingResource) {
    if ((user as any).canAddRules || pauseReason !== "expired") {
      await setUserForwardAccess(userId, false, "expired");
    }
    return {
      allowed: false,
      restored: false,
      user: await getUserById(userId) ?? user,
      reason: "expired",
      message: "账户已到期，请续费后再启用规则",
    };
  }

  if (hasTrafficBillingResource) {
    if (hasTrafficBillingBalance) {
      let restored = !(user as any).canAddRules || !!pauseReason;
      await updateUserTrafficSettings(userId, {
        canAddRules: true,
        allowForwardXTunnel: true,
        forwardAccessPauseReason: null,
      });
      const ruleRecovery = await restoreUserForwardRulesIfEligible(userId);
      restored = restored || ruleRecovery.affectedRuleIds.length > 0;
      return {
        allowed: true,
        restored,
        restoredRuleIds: ruleRecovery.restoredRuleIds,
        user: await getUserById(userId) ?? user,
      };
    }
    if ((user as any).canAddRules || pauseReason !== "traffic_billing_balance") {
      await setUserForwardAccess(userId, false, "traffic_billing_balance");
    }
    return {
      allowed: false,
      restored: false,
      user: await getUserById(userId) ?? user,
      reason: "traffic_billing_balance",
      message: "流量计费余额不足，请充值后再启用规则",
    };
  }

  // canAddRules may have been granted temporarily by traffic billing. Once no
  // usable billing resource remains, rebuild it from manual/subscription data.
  const baseline = await syncUserSubscriptionEntitlementsUnlocked(userId);
  const baselineUser = await getUserById(userId) ?? user;
  if (baseline.canAddRules) {
    return {
      allowed: true,
      restored: baseline.restoredRuleIds.length > 0,
      restoredRuleIds: baseline.restoredRuleIds,
      user: baselineUser,
    };
  }
  return {
    allowed: false,
    restored: false,
    user: baselineUser,
    reason: "no_access",
    message: "转发权限已暂停，请续费后再启用规则",
  };
}

export async function recoverUserForwardAccessIfEligible(
  userId: number,
  options: { allowTrafficBillingRecovery?: boolean } = {},
) {
  const result = await withTrafficBillingUserTransaction(
    userId,
    () => recoverUserForwardAccessIfEligibleUnlocked(userId, options),
  );
  // Recovery notifications are deferred while the billing transaction still
  // owns the per-user lock. Once the outer transaction has settled, run one
  // serialized pass so callers immediately observe the new rule state instead
  // of racing the queued after-commit task.
  if (!isDatabaseTransactionActive() && result.allowed) {
    const recovery = await withTrafficBillingUserLock(
      userId,
      () => restoreUserForwardRulesAfterAccessRecovery(userId),
    );
    if (recovery.enabledRuleIds.length > 0) {
      return {
        ...result,
        restored: true,
        restoredRuleIds: Array.from(new Set([
          ...(result.restoredRuleIds || []),
          ...recovery.enabledRuleIds,
        ])),
      };
    }
  }
  return result;
}

export async function ensureUserForwardAccessReady(userId: number, options?: { allowTrafficBillingRecovery?: boolean }) {
  return recoverUserForwardAccessIfEligible(userId, options);
}

async function syncUserSubscriptionEntitlementsUnlocked(
  userId: number,
  options: { deferRuleRecovery?: boolean } = {},
) {
  await expireDueTrafficAddons(userId);
  const limits = await getEffectiveUserPlanLimits(userId);
  const user = await getUserById(userId);
  const pauseReason = normalizeForwardAccessPauseReason((user as any)?.forwardAccessPauseReason);
  const effectiveLimits = mergeManualAndPlanLimits(user, limits);
  const trafficExceeded = effectiveLimits.canAddRules && isTrafficLimitExceeded((user as any)?.trafficUsed, effectiveLimits.trafficLimit);
  const manualPaused = pauseReason === "manual";
  const nextLimits = {
    ...effectiveLimits,
    canAddRules: effectiveLimits.canAddRules && !manualPaused && !trafficExceeded,
    allowForwardXTunnel: effectiveLimits.allowForwardXTunnel && !manualPaused && !trafficExceeded,
    forwardAccessPauseReason: (effectiveLimits.canAddRules && !manualPaused && !trafficExceeded
      ? null
      : manualPaused
      ? "manual"
      : trafficExceeded
      ? "traffic_limit"
      : pauseReason) as ForwardAccessPauseReason,
  };
  await updateUserTrafficSettings(userId, nextLimits);
  let restoredRuleIds: number[] = [];
  if (!nextLimits.canAddRules) {
    await disableAllUserRules(userId);
  } else if (!options.deferRuleRecovery) {
    const ruleRecovery = await restoreUserForwardRulesIfEligible(userId);
    restoredRuleIds = ruleRecovery.restoredRuleIds;
  }
  return { ...nextLimits, restoredRuleIds };
}

export async function syncUserSubscriptionEntitlements(
  userId: number,
  options: { deferRuleRecovery?: boolean } = {},
) {
  return withTrafficBillingUserTransaction(
    userId,
    () => syncUserSubscriptionEntitlementsUnlocked(userId, options),
  );
}

export async function updateUserManualEntitlements(userId: number, data: {
  manualTrafficLimit?: number;
  manualGostRateLimitIn?: number;
  manualGostRateLimitOut?: number;
  manualExpiresAt?: Date | null;
  manualCanAddRules?: boolean;
  manualMaxRules?: number;
  manualMaxPorts?: number;
  manualMaxConnections?: number;
  manualMaxIPs?: number;
  manualAllowForwardXTunnel?: boolean;
  allowedForwardTypes?: string | null;
  displayRemark?: string | null;
  trafficAutoReset?: boolean;
  trafficResetDay?: number;
  forwardAccessPauseReason?: ForwardAccessPauseReason;
}) {
  return withTrafficBillingUserTransaction(userId, async () => {
    await updateUserTrafficSettings(userId, data as any);
    if (
      Object.prototype.hasOwnProperty.call(data, "trafficAutoReset") ||
      Object.prototype.hasOwnProperty.call(data, "trafficResetDay")
    ) {
      await alignSubscriptionTrafficCycles(nowDate(), { userId });
    }
    return syncUserSubscriptionEntitlementsUnlocked(userId);
  });
}

export async function backfillManualEntitlementsFromEffectiveUsers() {
  if (await getSetting("manual-entitlements-backfill-v1")) return;
  const allUsers = await getAllUsers();
  for (const user of allUsers as any[]) {
    if (user.role === "admin") continue;
    const planLimits = await getEffectiveUserPlanLimits(Number(user.id));
    const hasPlan = !!planLimits.canAddRules;
    const manualCanAddRules = !!user.canAddRules && !hasPlan;
    const overPlan = (effective: unknown, plan: unknown) => {
      const current = positiveInt(effective);
      const planValue = positiveInt(plan);
      if (!hasPlan) return current;
      if (current === 0) return planValue === 0 ? 0 : 0;
      if (planValue === 0) return 0;
      return current > planValue ? current : 0;
    };
    const manualExpiresAt = hasPlan ? null : (user.expiresAt ? new Date(user.expiresAt) : null);
    await updateUserTrafficSettings(Number(user.id), {
      manualCanAddRules,
      manualAllowForwardXTunnel: manualCanAddRules && !!user.allowForwardXTunnel,
      manualMaxRules: overPlan(user.maxRules, planLimits.maxRules),
      manualMaxPorts: overPlan(user.maxPorts, planLimits.maxPorts),
      manualMaxConnections: overPlan(user.maxConnections, planLimits.maxConnections),
      manualMaxIPs: overPlan(user.maxIPs, planLimits.maxIPs),
      manualGostRateLimitIn: overPlan(user.gostRateLimitIn, planLimits.gostRateLimitIn),
      manualGostRateLimitOut: overPlan(user.gostRateLimitOut, planLimits.gostRateLimitOut),
      manualTrafficLimit: overPlan(user.trafficLimit, planLimits.trafficLimit),
      manualExpiresAt,
    } as any);
    await syncUserSubscriptionEntitlements(Number(user.id));
  }
  await setSetting("manual-entitlements-backfill-v1", String(Math.floor(Date.now() / 1000)));
}

export async function repairSubscriptionBillingStateOnce() {
  const marker = "subscription-billing-state-v3";
  if (await getSetting(marker)) return { users: 0, resets: 0 };
  const db = await getDb();
  if (!db) return { users: 0, resets: 0 };
  const now = nowDate();
  const rows = await db.select({
    userId: userSubscriptions.userId,
    role: users.role,
  }).from(userSubscriptions)
    .innerJoin(users, eq(userSubscriptions.userId, users.id));
  const userIds = Array.from(new Set((rows as any[])
    .filter((row) => row.role !== "admin")
    .map((row) => Number(row.userId || 0))
    .filter((userId) => userId > 0)));
  let resets = 0;
  for (const userId of userIds) {
    resets += await withTrafficBillingUserLock(userId, async () => {
      const cycle = await rechargeSubscriptionTrafficCyclesForUserUnlocked(userId, now);
      await syncUserSubscriptionEntitlements(userId);
      return cycle.resetCount;
    });
  }
  await setSetting(marker, String(Math.floor(now.getTime() / 1000)));
  return { users: userIds.length, resets };
}

async function rechargeSubscriptionTrafficCyclesForUserUnlocked(userId: number, now: Date) {
  const db = await getDb();
  if (!db) return { resetCount: 0, settled: false };
  // `users.trafficUsed` is an account-level counter. A periodic subscription
  // must not clear usage that is currently being consumed by a live one-time
  // subscription. The one-time subscription expiry path clears the shared
  // counter once the last one-time allowance ends.
  const activeSubscriptionsBeforeCycle = await getActiveUserSubscriptions(userId);
  const preserveSharedUsage = activeSubscriptionsBeforeCycle.some((row: any) => usesOneTimeTraffic(row));
  await alignSubscriptionTrafficCycles(now, { userId, preserveDue: true });
  const nowSec = Math.floor(now.getTime() / 1000);
  const due = await db.select({
    id: userSubscriptions.id,
    userId: userSubscriptions.userId,
    planSnapshot: userSubscriptions.planSnapshot,
    nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
    lastTrafficResetAt: userSubscriptions.lastTrafficResetAt,
    startedAt: userSubscriptions.startedAt,
    expiresAt: userSubscriptions.expiresAt,
    trafficAutoReset: users.trafficAutoReset,
    trafficResetDay: users.trafficResetDay,
  }).from(userSubscriptions).innerJoin(users, eq(userSubscriptions.userId, users.id)).where(and(
    eq(userSubscriptions.userId, userId),
    eq(userSubscriptions.status, "active"),
    sql`${userSubscriptions.nextTrafficResetAt} IS NOT NULL`,
    sql`${userSubscriptions.nextTrafficResetAt} <= ${nowSec}`,
    sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
  ));
  let dueBoundary = Number.NEGATIVE_INFINITY;
  const cycleUpdates: Array<{ id: number; dueBoundary: Date; nextTrafficResetAt: Date | null }> = [];
  for (const sub of due as any[]) {
    const expiresAt = sub.expiresAt ? new Date(sub.expiresAt) : null;
    let next = sub.nextTrafficResetAt ? new Date(sub.nextTrafficResetAt) : null;
    if (!next) continue;
    const subscriptionDueBoundary = next.getTime();
    if (sub.trafficAutoReset) {
      next = nextConfiguredSubscriptionTrafficReset(
        sub,
        { ...sub, lastTrafficResetAt: now },
        now,
        expiresAt,
      );
    } else {
      next = nextAnchoredSubscriptionTrafficReset(sub.startedAt, now, expiresAt, parsePlanSnapshot(sub.planSnapshot)?.billingAnchorDay);
    }
    const boundedNext = next && (!expiresAt || next.getTime() < expiresAt.getTime()) ? next : null;
    cycleUpdates.push({
      id: Number(sub.id),
      dueBoundary: new Date(subscriptionDueBoundary),
      nextTrafficResetAt: boundedNext,
    });
    dueBoundary = Math.max(dueBoundary, subscriptionDueBoundary);
  }
  if (cycleUpdates.length === 0) return { resetCount: 0, settled: false };
  const reset = preserveSharedUsage
    ? false
    : await resetUserTrafficForCycle(userId, new Date(dueBoundary), now);
  await expireTrafficAddonsForSubscriptionCycles(cycleUpdates);
  for (const cycle of cycleUpdates) {
    await updateUserSubscription(cycle.id, {
      nextTrafficResetAt: cycle.nextTrafficResetAt,
      lastTrafficResetAt: now,
    } as any);
  }
  return { resetCount: reset ? 1 : 0, settled: true };
}

export async function settleSubscriptionTrafficCyclesForUser(userId: number, now = nowDate()) {
  const result = await withTrafficBillingUserLock(
    userId,
    () => rechargeSubscriptionTrafficCyclesForUserUnlocked(userId, now),
  );
  if (result.settled) {
    await recoverUserForwardAccessIfEligible(userId);
  }
  return result.resetCount;
}

export async function rechargeSubscriptionTrafficCycles({ dueOnly = false } = {}) {
  const db = await getDb();
  if (!db) return 0;
  const now = nowDate();
  const nowSec = Math.floor(now.getTime() / 1000);
  const rows = dueOnly
    ? await db.selectDistinct({ userId: userSubscriptions.userId }).from(userSubscriptions).where(and(
      eq(userSubscriptions.status, "active"),
      sql`${userSubscriptions.nextTrafficResetAt} <= ${nowSec}`,
      sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
    ))
    : await subscriptionCycleRows();
  const userIds = Array.from(new Set((rows as any[])
    .map((row) => Number(row.userId || 0))
    .filter((userId) => userId > 0)));
  let resetCount = 0;
  for (const userId of userIds) {
    const result = await withTrafficBillingUserLock(
      userId,
      () => rechargeSubscriptionTrafficCyclesForUserUnlocked(userId, now),
    );
    resetCount += result.resetCount;
    if (result.settled) {
      await recoverUserForwardAccessIfEligible(userId);
    }
  }
  return resetCount;
}

export type SubscriptionPortRange = {
  start: number;
  end: number;
};

export type UserPlanPortRange = SubscriptionPortRange & {
  ranges: SubscriptionPortRange[];
};

function mergeSubscriptionPortRanges(ranges: SubscriptionPortRange[]) {
  const sorted = ranges
    .map((range) => ({ start: Math.max(1, Math.floor(Number(range.start))), end: Math.min(65535, Math.floor(Number(range.end))) }))
    .filter((range) => range.start <= range.end)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: SubscriptionPortRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function userPlanPortRangeResult(ranges: SubscriptionPortRange[]): UserPlanPortRange | null {
  const merged = mergeSubscriptionPortRanges(ranges);
  if (merged.length === 0) return null;
  return {
    start: merged[0].start,
    end: merged[merged.length - 1].end,
    ranges: merged,
  };
}

export async function getUserPlanPortRanges(userId: number, hostId?: number, tunnelId?: number): Promise<SubscriptionPortRange[]> {
  const active = await getActiveUserSubscriptions(userId);
  const ranges: SubscriptionPortRange[] = [];
  for (const sub of active as any[]) {
    const matches = tunnelId
      ? (Array.isArray(sub.tunnelIds) && sub.tunnelIds.includes(tunnelId))
        || (!!hostId && Array.isArray(sub.hostIds) && sub.hostIds.includes(hostId))
      : !!hostId && Array.isArray(sub.hostIds) && sub.hostIds.includes(hostId);
    if (matches) {
      if (Number(sub.portCount) === 0) return [{ start: 1, end: 65535 }];
      if (sub.portRangeStart && sub.portRangeEnd) ranges.push({ start: Number(sub.portRangeStart), end: Number(sub.portRangeEnd) });
    }
  }
  return mergeSubscriptionPortRanges(ranges);
}

export async function getUserPlanPortRange(userId: number, hostId?: number, tunnelId?: number): Promise<UserPlanPortRange | null> {
  return userPlanPortRangeResult(await getUserPlanPortRanges(userId, hostId, tunnelId));
}

export async function getUserForwardGroupPlanPortRanges(userId: number, forwardGroupId: number): Promise<SubscriptionPortRange[]> {
  const active = await getActiveUserSubscriptions(userId);
  const ranges: SubscriptionPortRange[] = [];
  for (const sub of active as any[]) {
    if (Array.isArray(sub.forwardGroupIds) && sub.forwardGroupIds.includes(forwardGroupId)) {
      if (Number(sub.portCount) === 0) return [{ start: 1, end: 65535 }];
      if (sub.portRangeStart && sub.portRangeEnd) ranges.push({ start: Number(sub.portRangeStart), end: Number(sub.portRangeEnd) });
    }
  }
  return mergeSubscriptionPortRanges(ranges);
}

export async function getUserForwardGroupPlanPortRange(userId: number, forwardGroupId: number): Promise<UserPlanPortRange | null> {
  return userPlanPortRangeResult(await getUserForwardGroupPlanPortRanges(userId, forwardGroupId));
}

export function isPortAllowedByUserPlanRange(port: number, range: UserPlanPortRange | null | undefined) {
  if (!range) return true;
  const candidate = Number(port);
  return range.ranges.some((item) => candidate >= item.start && candidate <= item.end);
}

type SubscriptionPortResize = { id: number; userId: number; preferredStart: number; requiredPorts: Set<number> };

async function resizeSubscriptionPortBlock(subscription: {
  id: number; userId: number; portRangeStart: number | null; portRangeEnd: number | null;
}, snapshot: ReturnType<typeof buildPlanSnapshot>) {
  const db = await getDb();
  if (!db) return null;
  const { hostIds, tunnelIds, forwardGroupIds } = snapshot;
  const rules = await db.select({
    port: forwardRules.sourcePort, hostId: forwardRules.hostId, tunnelId: forwardRules.tunnelId, groupId: forwardRules.forwardGroupId,
  }).from(forwardRules).where(and(eq(forwardRules.userId, subscription.userId), eq(forwardRules.pendingDelete, false)));
  const currentStart = Number(subscription.portRangeStart);
  const currentEnd = Number(subscription.portRangeEnd);
  const requiredPorts = new Set<number>();
  for (const rule of rules) {
    const port = Number(rule.port);
    if (port <= 0 || (currentStart && currentEnd && (port < currentStart || port > currentEnd))) continue;
    const usesPlanResource = rule.groupId ? forwardGroupIds.includes(Number(rule.groupId))
      : tunnelIds.includes(Number(rule.tunnelId)) || hostIds.includes(Number(rule.hostId));
    if (usesPlanResource) requiredPorts.add(port);
  }
  return findAvailableSubscriptionPortBlock(snapshot.portCount, hostIds, tunnelIds, forwardGroupIds, {
    id: Number(subscription.id), userId: Number(subscription.userId), preferredStart: currentStart, requiredPorts,
  });
}

export async function findAvailableSubscriptionPortBlock(portCount: number, hostIds: number[], tunnelIds: number[], forwardGroupIds: number[] = [], resize?: SubscriptionPortResize) {
  const db = await getDb();
  if (!db) return null;
  // Unlimited subscriptions do not reserve the entire port space (or one
  // arbitrary port). Resource policies and per-listener conflicts still apply.
  if (portCount === 0) return { start: null, end: null };
  if (!Number.isInteger(portCount) || portCount < 0 || portCount > 65535) return null;
  const count = portCount;
  const ranges: Array<{ start: number; end: number }> = [];
  for (const hostId of hostIds) {
    const host = await getHostById(hostId);
    if (!host) continue;
    const start = Number((host as any).portRangeStart || 10000);
    const end = Number((host as any).portRangeEnd || 65535);
    ranges.push({ start, end });
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await getTunnelById(tunnelId);
    if (!tunnel) continue;
    const start = Number((tunnel as any).portRangeStart || 10000);
    const end = Number((tunnel as any).portRangeEnd || 65535);
    ranges.push({ start, end });
  }
  for (const forwardGroupId of forwardGroupIds) {
    const range = await getForwardGroupEntryPortRange(forwardGroupId);
    if (!range) continue;
    ranges.push(range);
  }
  const start = ranges.length ? Math.max(...ranges.map((r) => r.start)) : 10000;
  const end = ranges.length ? Math.min(...ranges.map((r) => r.end)) : 65535;
  if (start <= 0 || end < start || end - start + 1 < count) return null;

  const used = new Set<number>();
  const ruleRows = await db.select({ port: forwardRules.sourcePort, userId: forwardRules.userId }).from(forwardRules).where(and(
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ));
  for (const row of ruleRows) {
    const port = Number(row.port);
    if (resize?.userId === Number(row.userId) && resize?.requiredPorts.has(port)) continue;
    used.add(port);
  }
  const subRows = await db.select({
    portRangeStart: userSubscriptions.portRangeStart,
    portRangeEnd: userSubscriptions.portRangeEnd,
  }).from(userSubscriptions).where(and(
    resize ? ne(userSubscriptions.id, resize.id) : undefined,
    eq(userSubscriptions.status, "active"),
    sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${Math.floor(Date.now() / 1000)})`,
  ));
  (subRows as any[]).forEach((row: any) => {
    const s = Number(row.portRangeStart || 0);
    const e = Number(row.portRangeEnd || 0);
    for (let p = s; p > 0 && p <= e; p++) used.add(p);
  });

  let first = start;
  let last = end - count + 1;
  for (const port of resize?.requiredPorts ?? []) {
    first = Math.max(first, port - count + 1);
    last = Math.min(last, port);
  }
  const preferred = resize?.preferredStart;
  if (preferred && preferred >= first && preferred <= last) {
    let available = true;
    for (let port = preferred; port < preferred + count; port++) {
      if (used.has(port)) { available = false; break; }
    }
    if (available) return { start: preferred, end: preferred + count - 1 };
  }
  for (let port = first; port <= last; port++) {
    let ok = true;
    for (let p = port; p < port + count; p++) {
      if (used.has(p)) {
        ok = false;
        port = p;
        break;
      }
    }
    if (ok) return { start: port, end: port + count - 1 };
  }
  return null;
}

export type SubscriptionSource = "admin" | "payment" | "redeem" | "balance";

/** Subscriber-only plans allow their holders to renew through the store. */
export function isUserRenewableSubscriptionSource(source: unknown, allowSelfRenew = false, subscribersOnly = false) {
  return source === "payment" || source === "balance" || (source === "admin" && allowSelfRenew)
    || (subscribersOnly && (source === "admin" || source === "redeem"));
}

function planAllowsSubscriberRenewal(plan: { isStoreVisible: boolean | null; allowNewPurchase: boolean | null }) {
  return Boolean(plan.isStoreVisible) && plan.allowNewPurchase != null && !Boolean(plan.allowNewPurchase);
}

/** Prefer a live subscription, then the most recently created eligible record.
 * Cancelled and dismissed records are never selected by a store purchase. */
type StoreRenewalSubscription = {
  id: number; planId: number | null; source: string; allowSelfRenew: boolean | number;
  status: string; expiresAt: Date | null; planSnapshot: string | null;
  allowNewPurchase: boolean | null; isStoreVisible: boolean | null; trafficResetMode?: string | null;
};

export async function listStoreRenewalSubscriptions(userId: number): Promise<StoreRenewalSubscription[]> {
  const db = await getDb();
  if (!db) return [];
  const rows: StoreRenewalSubscription[] = await db.select({
    id: userSubscriptions.id, planId: userSubscriptions.planId,
    source: userSubscriptions.source, allowSelfRenew: userSubscriptions.allowSelfRenew,
    status: userSubscriptions.status, expiresAt: userSubscriptions.expiresAt, planSnapshot: userSubscriptions.planSnapshot,
    allowNewPurchase: subscriptionPlans.allowNewPurchase, isStoreVisible: subscriptionPlans.isStoreVisible,
    trafficResetMode: subscriptionPlans.trafficResetMode,
  }).from(userSubscriptions).leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id)).where(and(
    eq(userSubscriptions.userId, userId),
    inArray(userSubscriptions.status, ["active", "expired"]),
    isNull(userSubscriptions.userDismissedAt), isNull(userSubscriptions.adminDismissedAt),
  )).orderBy(desc(userSubscriptions.id));
  const now = Date.now();
  const live = (row: typeof rows[number]) => row.status === "active"
    && (!row.expiresAt || new Date(row.expiresAt).getTime() > now);
  return rows.filter(row => isUserRenewableSubscriptionSource(row.source, Boolean(row.allowSelfRenew), planAllowsSubscriberRenewal(row)))
    .sort((a, b) => Number(live(b)) - Number(live(a)) || Number(b.id) - Number(a.id));
}

async function getStoreRenewalSubscription(userId: number, planId: number) {
  return (await listStoreRenewalSubscriptions(userId)).find(row => Number(row.planId) === planId);
}

export async function getSubscriptionCheckoutPlan(userId: number, planId: number, subscriptionId?: number | null) {
  const target = subscriptionId ? await getUserSubscriptionById(subscriptionId)
    : await getStoreRenewalSubscription(userId, planId);
  if (subscriptionId) {
    if (!target || !("userId" in target) || Number(target.userId) !== userId) throw new Error("订阅不存在或无权操作");
    if (Number(target.planId) !== planId) throw new Error("续费套餐与目标订阅不一致");
    if (target.status === "cancelled") throw new Error("已取消的订阅不能续费");
    if (target.adminDismissedAt || target.userDismissedAt) throw new Error("该订阅已删除");
  }
  const adminSelfRenewal = !!subscriptionId && target?.source === "admin" && Boolean(target.allowSelfRenew);
  const plan = await getSubscriptionPlanById(planId);
  if (!plan?.isActive || (!adminSelfRenewal && !plan.isStoreVisible) || (!plan.allowNewPurchase && !target)) throw new Error("套餐不可购买");
  if (target && !isUserRenewableSubscriptionSource(target.source, Boolean(target.allowSelfRenew), planAllowsSubscriberRenewal(plan))) {
    throw new Error("管理员分配的套餐不能自行续费，请联系管理员处理");
  }
  return { plan: planWithSubscriptionTerms(plan, target), subscriptionId: target?.id ?? null, adminSelfRenewal };
}

/** Monthly plans end on the same day and time (to the second) of a later month. */
function subscriptionPeriodEnd(base: Date, days: number, previousAnchorDay?: number, quantity = 1) {
  const months = billingPlanMonths(days, quantity);
  if (months === null) return { expiresAt: new Date(base.getTime() + days * 24 * 3600 * 1000), billingAnchorDay: undefined };
  const billingAnchorDay = billingAnchorDayFor(base, previousAnchorDay);
  return { expiresAt: billingAddMonthsClamped(base, months, billingAnchorDay), billingAnchorDay };
}

async function applySubscriptionToUserUnlocked(
  userId: number,
  planId: number,
  source: SubscriptionSource,
  paymentOrderNo?: string | null,
  startsAt?: Date,
  overrideDurationDays?: number | null,
  targetSubscriptionId?: number | null,
  allowSelfRenew = false,
  purchaseQuantity = 1,
) {
  const paymentOrder = source === "payment" && paymentOrderNo ? await getPaymentOrderByOutTradeNoForUpdate(paymentOrderNo) : null;
  if (source === "payment" && paymentOrderNo) {
    if (!paymentOrder || Number(paymentOrder.planId) !== planId || Number(paymentOrder.userId) !== userId) throw new Error("套餐订单不匹配");
    if (!["paid", "processing", "completed"].includes(paymentOrder.status)) throw new Error("套餐订单尚未支付");
    const existing = paymentOrder.status === "completed" && paymentOrder.subscriptionId
      ? await getUserSubscriptionById(Number(paymentOrder.subscriptionId))
      : await getUserSubscriptionByPaymentOrderNo(paymentOrderNo);
    if (existing) {
      if (Number(existing.userId) !== userId || Number(existing.planId) !== planId) throw new Error("套餐订单不匹配");
      return { subscriptionId: Number(existing.id), portRangeStart: existing.portRangeStart, portRangeEnd: existing.portRangeEnd, expiresAt: existing.expiresAt, extended: !!targetSubscriptionId };
    }
  }
  const plan = await getSubscriptionPlanById(planId);
  if (!plan) throw new Error("套餐不存在");
  if (!plan.isActive) throw new Error("套餐已停用");
  const hostIds = (plan as any).hostIds || [];
  const tunnelIds = (plan as any).tunnelIds || [];
  const forwardGroupIds = (plan as any).forwardGroupIds || [];
  if (hostIds.length === 0 && tunnelIds.length === 0 && forwardGroupIds.length === 0) throw new Error("套餐未绑定任何端口转发、隧道、转发链或转发组");
  const now = startsAt || new Date();
  const billingQuantity = Number(paymentOrder?.planQuantity ?? purchaseQuantity);
  const durationDays = paymentOrder?.planDurationDays != null
    ? Number(paymentOrder.planDurationDays)
    : overrideDurationDays === null || overrideDurationDays === undefined
      ? Number(plan.durationDays)
      : Number(overrideDurationDays);
  const activeSubscriptions = await getActiveUserSubscriptions(userId);
  const user = await getUserById(userId);
  const hadActiveSubscription = activeSubscriptions.length > 0;
  // Store purchases renew the same plan. Administrative assignments and
  // redemption grants continue to create independent subscriptions.
  const oneTimePlan = Number(plan.trafficLimit || 0) > 0 && normalizePlanTrafficResetMode(plan.trafficResetMode) === "one_time";
  const automaticTarget = !oneTimePlan && !targetSubscriptionId && isUserRenewableSubscriptionSource(source)
    ? await getStoreRenewalSubscription(userId, planId) : null;
  const renewalId = targetSubscriptionId || automaticTarget?.id;
  let sameActiveSubscription = renewalId
    ? await getUserSubscriptionById(Number(renewalId))
    : null;
  const oneTimeTopUpSubscription = oneTimePlan && sameActiveSubscription?.status === "active"
    && (!sameActiveSubscription.expiresAt || new Date(sameActiveSubscription.expiresAt).getTime() > now.getTime())
    ? sameActiveSubscription
    : null;
  if (renewalId) {
    if (!sameActiveSubscription || Number(sameActiveSubscription.userId) !== Number(userId)) {
      throw new Error("订阅不存在或无权操作");
    }
    if (Number(sameActiveSubscription.planId) !== Number(planId)) {
      throw new Error("续费套餐与目标订阅不一致");
    }
    if (sameActiveSubscription.status === "cancelled") {
      throw new Error("已取消的订阅不能续费");
    }
    if (sameActiveSubscription.adminDismissedAt) throw new Error("该订阅已删除");
    const acceptedRenewal = paymentOrder?.planDurationDays != null
      && Number(paymentOrder.subscriptionId) === Number(sameActiveSubscription.id);
    if (!acceptedRenewal && !isUserRenewableSubscriptionSource(sameActiveSubscription.source, Boolean(sameActiveSubscription.allowSelfRenew), planAllowsSubscriberRenewal(plan))) {
      throw new Error("管理员分配的套餐不能自行续费，请联系管理员处理");
    }
    if (!isUserRenewableSubscriptionSource(source)) {
      throw new Error("当前来源不支持用户续费");
    }
  }
  if (sameActiveSubscription) {
    const snapshot = buildPlanSnapshot(plan, parsePlanSnapshot(sameActiveSubscription.planSnapshot)?.customTerms);
    if (oneTimeTopUpSubscription) {
      const purchasedUnits = Math.max(1, Math.floor(Number(paymentOrder?.planQuantity
        ?? (overrideDurationDays && Number(plan.durationDays) > 0
          ? Number(overrideDurationDays) / Number(plan.durationDays)
          : 1)) || 1));
      const topUpBytes = Math.max(0, Math.floor(Number(plan.trafficLimit || 0) * purchasedUnits));
      if (topUpBytes > 0) {
        await insertAndGetId("user_traffic_addons", {
          userId,
          subscriptionId: oneTimeTopUpSubscription.id,
          planId,
          trafficBytes: topUpBytes,
          priceCents: 0,
          source: "plan_purchase",
          status: "active",
          expiresAt: oneTimeTopUpSubscription.expiresAt,
          cycleResetAt: oneTimeTopUpSubscription.expiresAt,
          createdAt: now,
          updatedAt: now,
        } as any);
        if (paymentOrder?.stockReserved) {
          await releasePlanStock(planId);
          await updatePaymentOrder(paymentOrderNo!, { stockReserved: false });
        }
        await syncUserSubscriptionEntitlements(userId);
        return {
          subscriptionId: Number(oneTimeTopUpSubscription.id),
          portRangeStart: oneTimeTopUpSubscription.portRangeStart,
          portRangeEnd: oneTimeTopUpSubscription.portRangeEnd,
          expiresAt: oneTimeTopUpSubscription.expiresAt,
          extended: false,
        };
      }
    }
    // A one-time package starts with a fresh allowance whenever it is bought
    // again. The account-level counter is shared by all active subscriptions,
    // so clearing it here also makes an exhausted package usable immediately.
    if (snapshot.trafficLimit > 0 && snapshot.trafficResetMode === "one_time") {
      await resetUserTraffic(userId);
    }
    // An order placed before another purchase completed may still hold a new
    // subscription's stock reservation. It now renews, so release that slot.
    if (paymentOrder?.stockReserved) {
      await releasePlanStock(planId);
      await updatePaymentOrder(paymentOrderNo!, { stockReserved: false });
    }
    const currentExpiresAt = sameActiveSubscription.expiresAt ? new Date(sameActiveSubscription.expiresAt) : null;
    const baseExpiresAt = currentExpiresAt && Number.isFinite(currentExpiresAt.getTime()) && currentExpiresAt.getTime() > now.getTime()
      ? currentExpiresAt
      : now;
    const period = currentExpiresAt && durationDays > 0
      ? subscriptionPeriodEnd(baseExpiresAt, durationDays,
        baseExpiresAt === currentExpiresAt ? parsePlanSnapshot(sameActiveSubscription.planSnapshot)?.billingAnchorDay : undefined, billingQuantity)
      : null;
    const expiresAt = period?.expiresAt ?? null;
    const billingAnchorDay = period?.billingAnchorDay;
    const existingNextTrafficResetAt = sameActiveSubscription.nextTrafficResetAt ? new Date(sameActiveSubscription.nextTrafficResetAt) : null;
    let nextTrafficResetAt = existingNextTrafficResetAt && Number.isFinite(existingNextTrafficResetAt.getTime())
      ? existingNextTrafficResetAt
      : null;
    if (snapshot.trafficLimit > 0 && snapshot.trafficResetMode !== "one_time") {
      if (billingAnchorDay && existingNextTrafficResetAt && existingNextTrafficResetAt <= now && baseExpiresAt === currentExpiresAt) {
        nextTrafficResetAt = existingNextTrafficResetAt;
      } else if ((user as any)?.trafficAutoReset) {
        nextTrafficResetAt = nextConfiguredSubscriptionTrafficReset(user as any, sameActiveSubscription, now, expiresAt);
      } else if (billingAnchorDay && expiresAt) {
        nextTrafficResetAt = nextExpiryAlignedTrafficReset(now, expiresAt, billingAnchorDay);
      } else if (!nextTrafficResetAt || !Number.isFinite(nextTrafficResetAt.getTime()) || nextTrafficResetAt.getTime() <= now.getTime()) {
        nextTrafficResetAt = !existingNextTrafficResetAt && currentExpiresAt && expiresAt && currentExpiresAt.getTime() > now.getTime() && currentExpiresAt.getTime() < expiresAt.getTime()
          ? currentExpiresAt
          : nextBillingMonthlyTrafficReset(now, expiresAt, billingAnchorDay);
      }
      if (expiresAt && nextTrafficResetAt && nextTrafficResetAt.getTime() >= expiresAt.getTime()) {
        nextTrafficResetAt = null;
      }
    } else {
      nextTrafficResetAt = null;
    }

    let portRangeStart: number | null = sameActiveSubscription.portRangeStart;
    let portRangeEnd: number | null = sameActiveSubscription.portRangeEnd;
    const updateData: Partial<InsertUserSubscription> = {
      status: "active",
      expiresAt,
      nextTrafficResetAt,
      planSnapshot: JSON.stringify({ ...snapshot, billingAnchorDay, billingQuantity, billingDurationDays: durationDays > 0 ? Math.floor(durationDays) : null }),
    } as any;
    if (paymentOrderNo) {
      (updateData as any).paymentOrderNo = paymentOrderNo;
    }
    if (snapshot.portCount === 0 || !portRangeStart || !portRangeEnd
      || sameActiveSubscription.status === "expired" || (currentExpiresAt && currentExpiresAt.getTime() <= now.getTime())) {
      const block = snapshot.customTerms?.portCount !== undefined && snapshot.portCount > 0
        ? await resizeSubscriptionPortBlock(sameActiveSubscription, snapshot)
        : await findAvailableSubscriptionPortBlock(snapshot.portCount, hostIds, tunnelIds, forwardGroupIds);
      if (!block) throw new Error("套餐可用端口不足，无法分配连续端口段");
      portRangeStart = block.start;
      portRangeEnd = block.end;
      (updateData as any).portRangeStart = block.start;
      (updateData as any).portRangeEnd = block.end;
    }
    await updateUserSubscription(Number(sameActiveSubscription.id), updateData);
    await updateActiveTrafficAddonCycleEnd(Number(sameActiveSubscription.id), nextTrafficResetAt, expiresAt);
    await syncUserSubscriptionEntitlements(userId);
    return {
      subscriptionId: Number(sameActiveSubscription.id),
      portRangeStart,
      portRangeEnd,
      expiresAt,
      extended: true,
    };
  }

  if (source === "payment" && paymentOrderNo) {
    if (!paymentOrder!.stockReserved) {
      await reservePlanStock(planId);
      await updatePaymentOrder(paymentOrderNo, { stockReserved: true });
    }
  } else await reservePlanStock(planId);
  const block = await findAvailableSubscriptionPortBlock(Number(plan.portCount), hostIds, tunnelIds, forwardGroupIds);
  if (!block) throw new Error("套餐可用端口不足，无法分配连续端口段");
  const period = durationDays > 0 ? subscriptionPeriodEnd(now, durationDays, undefined, billingQuantity) : null;
  const expiresAt = period?.expiresAt ?? null;
  const nextTrafficResetAt = Number(plan.trafficLimit || 0) > 0 && normalizePlanTrafficResetMode(plan.trafficResetMode) !== "one_time"
    ? (user as any)?.trafficAutoReset
      ? nextConfiguredSubscriptionTrafficReset(user as any, { startedAt: now }, now, expiresAt)
      : nextBillingMonthlyTrafficReset(now, expiresAt, period?.billingAnchorDay)
    : null;
  const subscriptionId = await createUserSubscription({
    userId,
    planId,
    status: "active",
    source,
    allowSelfRenew: source === "admin" ? Boolean(allowSelfRenew) : false,
    paymentOrderNo: paymentOrderNo ?? null,
    planSnapshot: JSON.stringify({ ...buildPlanSnapshot(plan), billingAnchorDay: period?.billingAnchorDay, billingQuantity, billingDurationDays: durationDays > 0 ? Math.floor(durationDays) : null }),
    portRangeStart: block.start,
    portRangeEnd: block.end,
    nextTrafficResetAt,
    startedAt: now,
    expiresAt,
  } as any);
  await syncUserSubscriptionEntitlements(userId);
  if (!hadActiveSubscription && Number(user?.trafficUsed || 0) >= Number(user?.trafficLimit || 0) && Number(user?.trafficLimit || 0) > 0) {
    await resetUserTraffic(userId);
    await syncUserSubscriptionEntitlements(userId);
  }
  return { subscriptionId, portRangeStart: block.start, portRangeEnd: block.end, expiresAt };
}

export async function applySubscriptionToUser(
  userId: number,
  planId: number,
  source: SubscriptionSource,
  paymentOrderNo?: string | null,
  startsAt?: Date,
  overrideDurationDays?: number | null,
  targetSubscriptionId?: number | null,
  allowSelfRenew?: boolean,
  purchaseQuantity = 1,
) {
  return withTrafficBillingUserTransaction(userId,
    // Port blocks are allocated by reading all active reservations and then
    // inserting the selected range. Hold the shared database marker row for
    // the entire transaction so separate panel instances cannot choose the
    // same range concurrently.
    () => withSubscriptionPortAllocationLock(() => applySubscriptionToUserUnlocked(
      userId,
      planId,
      source,
      paymentOrderNo,
      startsAt,
      overrideDurationDays,
      targetSubscriptionId,
      allowSelfRenew,
      purchaseQuantity,
    )),
  );
}

function getTrafficAddonCycleEnd(subscription: { nextTrafficResetAt?: unknown; expiresAt?: unknown }, now = nowDate()) {
  const nextTrafficResetAt = validDate(subscription?.nextTrafficResetAt);
  if (nextTrafficResetAt && nextTrafficResetAt.getTime() > now.getTime()) return nextTrafficResetAt;
  const expiresAt = validDate(subscription?.expiresAt);
  if (expiresAt && expiresAt.getTime() > now.getTime()) return expiresAt;
  return billingStartOfCalendarDay(billingAddMonthsClamped(now, 1));
}

export async function getTrafficCheckInSettings(): Promise<TrafficCheckInSettings> {
  const stored = await getSetting(TRAFFIC_CHECK_IN_SETTING);
  if (stored) {
    try {
      const parsed = trafficCheckInSettingsSchema.safeParse(JSON.parse(stored));
      if (parsed.success) return parsed.data;
    } catch { /* Invalid stored settings fall back to the disabled default. */ }
  }
  return DEFAULT_TRAFFIC_CHECK_IN_SETTINGS;
}

export async function setTrafficCheckInSettings(input: TrafficCheckInSettings) {
  const settings = trafficCheckInSettingsSchema.parse(input);
  if (settings.enabled) {
    const db = await getDb();
    if (!db) throw new Error("Database not available");
    const rows = await db.select({ id: subscriptionPlans.id }).from(subscriptionPlans)
      .where(inArray(subscriptionPlans.id, settings.planIds));
    if (rows.length !== settings.planIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择仍存在的套餐" });
  }
  await setSetting(TRAFFIC_CHECK_IN_SETTING, JSON.stringify(settings));
  return settings;
}

async function hasTrafficCheckInToday(userId: number, now: Date) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const dayStart = Math.floor(billingStartOfCalendarDay(now).getTime() / 1000);
  const [claimed] = await db.select({ id: userTrafficAddons.id }).from(userTrafficAddons).where(and(
    eq(userTrafficAddons.userId, userId),
    inArray(userTrafficAddons.source, CHECK_IN_SOURCES),
    sql`${userTrafficAddons.createdAt} >= ${dayStart}`,
    sql`${userTrafficAddons.createdAt} < ${dayStart + 86400}`,
  )).limit(1);
  return !!claimed;
}

async function eligibleTrafficCheckInSubscriptions(userId: number, planIds: number[], now: Date) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const nowSec = Math.floor(now.getTime() / 1000);
  const rows = await db.select({
    id: userSubscriptions.id,
    planId: userSubscriptions.planId,
    planName: subscriptionPlans.name,
    planTrafficLimit: subscriptionPlans.trafficLimit,
    planSnapshot: userSubscriptions.planSnapshot,
    nextTrafficResetAt: userSubscriptions.nextTrafficResetAt,
    expiresAt: userSubscriptions.expiresAt,
  }).from(userSubscriptions).innerJoin(subscriptionPlans, eq(subscriptionPlans.id, userSubscriptions.planId)).where(and(
    eq(userSubscriptions.userId, userId),
    inArray(userSubscriptions.planId, planIds),
    eq(userSubscriptions.status, "active"),
    isNull(userSubscriptions.adminDismissedAt),
    sql`(${userSubscriptions.expiresAt} IS NULL OR ${userSubscriptions.expiresAt} > ${nowSec})`,
  )).orderBy(desc(userSubscriptions.createdAt), desc(userSubscriptions.id));
  const latestByPlan = new Map<number, typeof rows[number]>();
  for (const row of rows) {
    const planId = Number(row.planId);
    if (!latestByPlan.has(planId) && subscriptionTrafficLimit(row) > 0) latestByPlan.set(planId, row);
  }
  return [...latestByPlan.values()];
}

export async function getTrafficCheckInStatus(userId: number) {
  const settings = await getTrafficCheckInSettings();
  if (!settings.enabled) return { enabled: false, eligible: false, claimedToday: false };
  const now = nowDate();
  const claimedToday = await hasTrafficCheckInToday(userId, now);
  const eligible = !claimedToday && (await eligibleTrafficCheckInSubscriptions(userId, settings.planIds, now)).length > 0;
  return { enabled: true, eligible, claimedToday };
}

export async function claimTrafficCheckIn(userId: number) {
  const rewards = await withTrafficBillingUserTransaction(userId, async () => {
    const settings = await getTrafficCheckInSettings();
    if (!settings.enabled) throw new TRPCError({ code: "FORBIDDEN", message: "签到送流量未开启" });
    const now = nowDate();
    if (await hasTrafficCheckInToday(userId, now)) throw new TRPCError({ code: "CONFLICT", message: "今天已签到" });
    await rechargeSubscriptionTrafficCyclesForUserUnlocked(userId, now);
    const eligible = await eligibleTrafficCheckInSubscriptions(userId, settings.planIds, now);
    if (!eligible.length) throw new TRPCError({ code: "FORBIDDEN", message: "没有符合签到条件的有效流量套餐" });
    const targets = settings.scope === "random" ? [eligible[crypto.randomInt(eligible.length)]] : eligible;
    const totalWeight = settings.tiers.reduce((total, tier) => total + tier.weight, 0);
    let roll = crypto.randomInt(totalWeight);
    const tier = settings.tiers.find(tier => (roll -= tier.weight) < 0)!;
    const trafficBytes = crypto.randomInt(tier.minMb, tier.maxMb + 1) * CHECK_IN_MB_BYTES;
    const fixedExpiry = settings.validity.kind === "months" ? billingAddMonthsClamped(now, settings.validity.months) : null;
    const rewards = [];
    for (const target of targets) {
      const subscriptionEnd = validDate(target.expiresAt);
      const expiresAt = fixedExpiry ?? getTrafficAddonCycleEnd(target, now);
      await insertAndGetId("user_traffic_addons", {
        userId,
        subscriptionId: target.id,
        planId: target.planId,
        trafficBytes,
        priceCents: 0,
        source: fixedExpiry ? CHECK_IN_FIXED_SOURCE : CHECK_IN_CYCLE_SOURCE,
        status: "active",
        cycleResetAt: fixedExpiry ? null : expiresAt,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      });
      rewards.push({ subscriptionId: target.id, planName: target.planName, trafficBytes, expiresAt: subscriptionEnd && subscriptionEnd < expiresAt ? subscriptionEnd : expiresAt });
    }
    await syncUserSubscriptionEntitlementsUnlocked(userId, { deferRuleRecovery: true });
    return rewards;
  });
  try {
    await recoverUserForwardAccessIfEligible(userId);
  } catch (error) {
    console.warn(`[Billing] check-in access recovery failed user=${userId}:`, error instanceof Error ? error.message : String(error));
  }
  return { rewards };
}

function formatAddonTraffic(bytes: number) {
  const gb = bytes / 1024 / 1024 / 1024;
  return `${Number.isInteger(gb) ? gb.toFixed(0) : gb.toFixed(2)}GB`;
}

async function getTrafficAddonById(addonId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select({
      id: subscriptionPlanTrafficAddons.id,
      planId: subscriptionPlanTrafficAddons.planId,
      planName: subscriptionPlans.name,
      planTrafficLimit: subscriptionPlans.trafficLimit,
      trafficBytes: subscriptionPlanTrafficAddons.trafficBytes,
      priceCents: subscriptionPlanTrafficAddons.priceCents,
      isActive: subscriptionPlanTrafficAddons.isActive,
      sortOrder: subscriptionPlanTrafficAddons.sortOrder,
    })
    .from(subscriptionPlanTrafficAddons)
    .leftJoin(subscriptionPlans, eq(subscriptionPlanTrafficAddons.planId, subscriptionPlans.id))
    .where(eq(subscriptionPlanTrafficAddons.id, addonId))
    .limit(1);
  return rows[0] as any;
}

function pickActiveFiniteTrafficSubscription(activeSubscriptions: any[], planId?: number, subscriptionId?: number) {
  const matched = activeSubscriptions.filter((sub: any) => {
    if (planId && Number(sub.planId) !== Number(planId)) return false;
    if (subscriptionId && Number(sub.id) !== Number(subscriptionId)) return false;
    return Number(sub.trafficLimit || 0) > 0;
  });
  return matched
    .sort((a: any, b: any) => {
      const aEnd = getTrafficAddonCycleEnd(a).getTime();
      const bEnd = getTrafficAddonCycleEnd(b).getTime();
      return aEnd - bEnd;
    })[0];
}

export async function purchaseTrafficAddonWithBalance(userId: number, addonId: number, subscriptionId?: number | null, quantity = 1) {
  validateTrafficAddonQuantity(quantity);
  let cycleSettled = false;
  let entitlementsSynced = false;
  try {
  return await withTrafficBillingUserLock(userId, async () => {
  const cycle = await rechargeSubscriptionTrafficCyclesForUserUnlocked(userId, nowDate());
  cycleSettled = cycle.settled;
  return withDatabaseTransaction(async () => {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await expireDueTrafficAddons(userId);
  const addon = await getTrafficAddonById(addonId);
  if (!addon || !addon.isActive || Number(addon.trafficBytes || 0) <= 0) throw new Error("流量包不可购买");
  if (Number(addon.planTrafficLimit || 0) <= 0) throw new Error("不限流量套餐无需购买流量包");
  const activeSubscriptions = await getActiveUserSubscriptions(userId);
  const subscription = pickActiveFiniteTrafficSubscription(activeSubscriptions as any[], Number(addon.planId), subscriptionId || undefined);
  if (!subscription) throw new Error("当前没有可购买流量包的生效套餐");
  const totals = trafficAddonPurchaseTotals(Number(addon.trafficBytes || 0), Number(addon.priceCents || 0), quantity);
  const amountCents = totals.priceCents;
  const balance = await getUserBalance(userId);
  if (balance < amountCents) throw new Error("余额不足");
  const expiresAt = getTrafficAddonCycleEnd(subscription);
  const description = `购买附加流量：${addon.planName || `套餐 #${addon.planId}`} ${formatAddonTraffic(totals.unitTrafficBytes)}`
    + (quantity > 1 ? ` × ${quantity}（共 ${formatAddonTraffic(totals.trafficBytes)}）` : "");
  if (amountCents > 0) {
    await addUserBalance(userId, -amountCents, {
      type: "traffic_addon_purchase",
      description,
    } as any);
  }
  const now = nowDate();
  const id = await insertAndGetId("user_traffic_addons", {
    userId,
    subscriptionId: subscription.id,
    planId: addon.planId,
    addonId: addon.id,
    trafficBytes: totals.trafficBytes,
    priceCents: amountCents,
    source: "user",
    status: "active",
    description,
    cycleResetAt: expiresAt,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  const limits = await syncUserSubscriptionEntitlements(userId, { deferRuleRecovery: true });
  entitlementsSynced = true;
  return {
    id,
    subscriptionId: subscription.id,
    ...totals,
    expiresAt,
    trafficLimit: limits.trafficLimit,
  };
  });
  });
  } finally {
    if (cycleSettled || entitlementsSynced) {
      try {
        await recoverUserForwardAccessIfEligible(userId);
      } catch (error) {
        console.warn(`[Billing] post-cycle access recovery failed user=${userId}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }
}

export async function adminAddUserTrafficAddon(input: {
  userId: number;
  trafficBytes: number;
  subscriptionId?: number | null;
  operatorUserId?: number | null;
  description?: string | null;
}) {
  let cycleSettled = false;
  let entitlementsSynced = false;
  try {
  return await withTrafficBillingUserLock(input.userId, async () => {
  const cycle = await rechargeSubscriptionTrafficCyclesForUserUnlocked(input.userId, nowDate());
  cycleSettled = cycle.settled;
  return withDatabaseTransaction(async () => {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const trafficBytes = Math.floor(Number(input.trafficBytes || 0));
  if (!Number.isFinite(trafficBytes) || trafficBytes <= 0) throw new Error("附加流量必须大于 0");
  await expireDueTrafficAddons(input.userId);
  const activeSubscriptions = await getActiveUserSubscriptions(input.userId);
  const subscription = pickActiveFiniteTrafficSubscription(activeSubscriptions as any[], undefined, input.subscriptionId || undefined);
  if (!subscription) throw new Error("该用户没有可附加流量的生效流量套餐");
  const expiresAt = getTrafficAddonCycleEnd(subscription);
  const description = input.description?.trim() || `管理员附加本周期流量：${formatAddonTraffic(trafficBytes)}`;
  const now = nowDate();
  const id = await insertAndGetId("user_traffic_addons", {
    userId: input.userId,
    subscriptionId: subscription.id,
    planId: subscription.planId,
    addonId: null,
    trafficBytes,
    priceCents: 0,
    source: "admin",
    status: "active",
    operatorUserId: input.operatorUserId || null,
    description,
    cycleResetAt: expiresAt,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  const limits = await syncUserSubscriptionEntitlements(input.userId, { deferRuleRecovery: true });
  entitlementsSynced = true;
  return {
    id,
    subscriptionId: subscription.id,
    trafficBytes,
    expiresAt,
    trafficLimit: limits.trafficLimit,
  };
  });
  });
  } finally {
    if (cycleSettled || entitlementsSynced) {
      try {
        await recoverUserForwardAccessIfEligible(input.userId);
      } catch (error) {
        console.warn(`[Billing] post-cycle access recovery failed user=${input.userId}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }
}

// ==================== Balance ====================

export async function getUserBalance(userId: number) {
  const user = await getUserById(userId);
  return Number((user as any)?.balanceCents || 0);
}

async function addUserBalanceInTransaction(userId: number, amountCents: number, meta: Omit<InsertBalanceTransaction, "userId" | "amountCents" | "balanceAfterCents">) {
  const q = quoteDbIdentifier;
  const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
  const rows = await queryRaw<{ balanceCents: number }>(
    `SELECT ${q("balanceCents")} AS ${q("balanceCents")} FROM ${q("users")} WHERE ${q("id")} = ?${lock}`,
    [userId],
  );
  const row = rows[0];
  if (!row) throw new Error("用户不存在");
  const current = Number(row.balanceCents || 0);
  const delta = Math.round(amountCents);
  const next = current + delta;
  if (next < 0) throw new Error("余额不足");
  const now = Math.floor(Date.now() / 1000);
  await executeRaw(`UPDATE ${q("users")} SET ${q("balanceCents")} = ?, ${q("updatedAt")} = ? WHERE ${q("id")} = ?`, [next, now, userId]);
  await executeRaw(
    `INSERT INTO ${q("balance_transactions")} (${q("userId")}, ${q("type")}, ${q("amountCents")}, ${q("balanceAfterCents")}, ${q("description")}, ${q("operatorUserId")}, ${q("paymentOrderNo")}, ${q("redemptionCodeId")}, ${q("createdAt")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, meta.type, delta, next, meta.description ?? null, meta.operatorUserId ?? null, meta.paymentOrderNo ?? null, meta.redemptionCodeId ?? null, now],
  );
  return { balanceCents: next };
}


export async function getBillingAdminSummary() {
  const db = await getDb();
  if (!db) {
    return {
      userCount: 0,
      totalBalanceCents: 0,
      activeRedemptionCodes: 0,
      activeDiscountCodes: 0,
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const [userRows, redemptionRows, discountRows] = await Promise.all([
    db.select({
      userCount: sql<number>`COUNT(*)`,
      totalBalanceCents: sql<number>`COALESCE(SUM(${users.balanceCents}), 0)`,
    }).from(users),
    db.select({
      count: sql<number>`COALESCE(SUM(CASE
        WHEN ${redemptionCodes.isActive} = ${sqlBool(true)}
          AND ${redemptionCodes.usedAt} IS NULL
        THEN 1 ELSE 0 END), 0)`,
    }).from(redemptionCodes),
    db.select({
      count: sql<number>`COALESCE(SUM(CASE
        WHEN ${discountCodes.isActive} = ${sqlBool(true)}
          AND (${discountCodes.startsAt} IS NULL OR ${discountCodes.startsAt} <= ${nowSec})
          AND (${discountCodes.expiresAt} IS NULL OR ${discountCodes.expiresAt} > ${nowSec})
          AND (${discountCodes.maxUses} = 0 OR ${discountCodes.usedCount} < ${discountCodes.maxUses})
        THEN 1 ELSE 0 END), 0)`,
    }).from(discountCodes),
  ]);
  return {
    userCount: Number(userRows[0]?.userCount || 0),
    totalBalanceCents: Number(userRows[0]?.totalBalanceCents || 0),
    activeRedemptionCodes: Number(redemptionRows[0]?.count || 0),
    activeDiscountCodes: Number(discountRows[0]?.count || 0),
  };
}

export async function listBalanceTransactions(userId?: number, limit = 100, selectedIds?: number[], includeRemark = false) {
  const db = await getDb();
  if (!db || selectedIds?.length === 0) return [];
  const base = db
    .select({
      id: balanceTransactions.id,
      userId: balanceTransactions.userId,
      username: users.username,
      name: users.name,
      ...(includeRemark ? { displayRemark: users.displayRemark } : {}),
      type: balanceTransactions.type,
      amountCents: balanceTransactions.amountCents,
      balanceAfterCents: balanceTransactions.balanceAfterCents,
      description: balanceTransactions.description,
      operatorUserId: balanceTransactions.operatorUserId,
      paymentOrderNo: balanceTransactions.paymentOrderNo,
      redemptionCodeId: balanceTransactions.redemptionCodeId,
      createdAt: balanceTransactions.createdAt,
    })
    .from(balanceTransactions)
    .innerJoin(users, eq(balanceTransactions.userId, users.id));
  const conditions = [];
  if (userId !== undefined) conditions.push(eq(balanceTransactions.userId, userId));
  if (selectedIds) conditions.push(inArray(balanceTransactions.id, selectedIds));
  const rows = await base.where(and(...conditions)).orderBy(desc(balanceTransactions.createdAt), desc(balanceTransactions.id)).limit(limit);
  return (rows as any[]).map((row) => ({
    ...row,
    typeLabel: balanceTypeLabel(row.type),
  }));
}

export async function listBalanceTransactionsPage(input: PageRequest & { userId?: number }) {
  const db = await getDb();
  if (!db) return pageResult([], 0, input, 20);
  const condition = input.userId === undefined ? undefined : eq(balanceTransactions.userId, input.userId);
  const [count] = await db.select({ count: sql<number>`COUNT(*)` }).from(balanceTransactions)
    .innerJoin(users, eq(balanceTransactions.userId, users.id)).where(condition);
  const total = Number(count?.count || 0);
  const window = pageWindowForTotal(input, total, 20);
  const selected = await db.select({ id: balanceTransactions.id }).from(balanceTransactions)
    .innerJoin(users, eq(balanceTransactions.userId, users.id)).where(condition)
    .orderBy(desc(balanceTransactions.createdAt), desc(balanceTransactions.id)).limit(window.pageSize).offset(window.offset);
  const items = await listBalanceTransactions(input.userId, window.pageSize, selected.map((row: any) => Number(row.id)), true);
  return pageResult(items, total, window, 20);
}

function normalizeBillingLimit(limit = 100) {
  return Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
}

function billingTime(value: unknown) {
  if (!value) return 0;
  const date = value instanceof Date ? value : new Date(value as any);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function paymentStatusLabel(status: string) {
  if (status === "pending") return "待支付";
  if (status === "paid") return "已支付";
  if (status === "processing") return "处理中";
  if (status === "completed") return "已完成";
  if (status === "expired") return "已过期";
  if (status === "cancelled") return "已取消";
  if (status === "failed") return "失败";
  return status || "-";
}

function paymentOrderTypeLabel(type: string | null | undefined) {
  if (type === "plan") return "套餐订单";
  if (type === "test") return "测试订单";
  return "余额充值";
}

export function canDeletePaymentOrder(order: { status: string; orderType?: string | null; paidAt?: unknown }) {
  if (["paid", "processing"].includes(order.status)) return false;
  if (order.orderType === "test") return ["pending", "completed", "expired", "cancelled", "failed"].includes(order.status);
  return !order.paidAt && ["pending", "expired", "cancelled", "failed"].includes(order.status);
}

/** Dismiss from lists, retaining the order for verified late payment recovery. */
export async function deletePaymentOrder(outTradeNo: string) {
  return withDatabaseTransaction(async () => {
    const order = await getPaymentOrderByOutTradeNoForUpdate(outTradeNo);
    if (!order) throw new Error("订单不存在");
    if (!canDeletePaymentOrder(order)) throw new Error("仅支持删除测试订单或未支付订单，支付处理中的订单请稍后再试");
    if (order.adminDismissedAt) return;
    if (order.status === "pending") {
      if (order.discountCodeId && order.discountConsumed) await releaseDiscountCode(Number(order.discountCodeId));
      await updatePaymentOrder(outTradeNo, { status: "cancelled", discountConsumed: false });
    }
    await updatePaymentOrder(outTradeNo, { adminDismissedAt: nowDate() });
  });
}

function balanceTypeLabel(type: string) {
  if (type === "admin_recharge") return "管理员充值";
  if (type === "admin_adjust") return "管理员修改";
  if (type === "payment") return "在线充值入账";
  if (type === "purchase") return "余额消费";
  if (type === "redeem") return "兑换入账";
  if (type === "traffic_billing") return "流量计费";
  if (type === "traffic_addon_purchase") return "购买附加流量";
  return type || "余额变动";
}

function subscriptionSourceLabel(source: string) {
  if (source === "admin") return "管理员分配";
  if (source === "payment") return "在线购买";
  if (source === "redeem") return "兑换套餐";
  if (source === "balance") return "余额购买";
  return source || "套餐变更";
}


async function listUserSubscriptionsForLedger(
  userId: number | undefined,
  limit: number,
  options: { isAdmin: boolean; includeCancelledSubscriptions: boolean },
  selectedIds?: number[],
) {
  const db = await getDb();
  if (!db || selectedIds?.length === 0) return [];
  const query = userSubscriptionsListQuery(db, options.isAdmin);
  const conditions = [or(isNull(userSubscriptions.adminDismissedAt), eq(userSubscriptions.status, "expired"))];
  if (!options.isAdmin) conditions.push(isNull(userSubscriptions.userDismissedAt));
  if (userId !== undefined) conditions.push(eq(userSubscriptions.userId, userId));
  if (!options.includeCancelledSubscriptions) conditions.push(ne(userSubscriptions.status, "cancelled"));
  if (selectedIds) conditions.push(inArray(userSubscriptions.id, selectedIds));
  return query
    .where(and(...conditions))
    .orderBy(desc(userSubscriptions.createdAt), desc(userSubscriptions.id))
    .limit(limit);
}

export async function listBillingLedger(options?: {
  viewerUserId?: number;
  isAdmin?: boolean;
  userId?: number;
  limit?: number;
  includeCancelledSubscriptions?: boolean;
}, selectedIds?: { balance: number[]; payment: number[]; subscription: number[] }) {
  const limit = normalizeBillingLimit(options?.limit);
  const targetUserId = options?.isAdmin ? options?.userId : options?.viewerUserId;
  if (!options?.isAdmin && !targetUserId) return [];

  const [transactions, orders, subscriptions] = await Promise.all([
    listBalanceTransactions(targetUserId, limit, selectedIds?.balance, options?.isAdmin),
    listPaymentOrders(limit, targetUserId, selectedIds?.payment, { includeRemark: options?.isAdmin }),
    listUserSubscriptionsForLedger(targetUserId, limit, {
      isAdmin: !!options?.isAdmin,
      includeCancelledSubscriptions: options?.includeCancelledSubscriptions !== false,
    }, selectedIds?.subscription),
  ]);

  const items = [
    ...transactions.map((tx: any) => ({
      id: `balance-${tx.id}`,
      sourceId: tx.id,
      kind: "balance",
      category: balanceTypeLabel(tx.type),
      title: balanceTypeLabel(tx.type),
      description: tx.description || "-",
      userId: tx.userId,
      username: tx.username,
      name: tx.name,
      ...(options?.isAdmin ? { displayRemark: tx.displayRemark } : {}),
      amountCents: Number(tx.amountCents || 0),
      currency: "CNY",
      balanceAfterCents: Number(tx.balanceAfterCents || 0),
      status: "completed",
      statusLabel: "已完成",
      paymentOrderNo: tx.paymentOrderNo,
      redemptionCodeId: tx.redemptionCodeId,
      operatorUserId: tx.operatorUserId,
      createdAt: tx.createdAt,
    })),
    ...orders.map((order: any) => ({
      id: `payment-${order.id}`,
      sourceId: order.id,
      kind: "payment",
      canDelete: !!options?.isAdmin && canDeletePaymentOrder(order),
      category: paymentOrderTypeLabel(order.orderType),
      title: order.subject || paymentOrderTypeLabel(order.orderType),
      description: order.outTradeNo,
      userId: order.userId,
      username: order.username,
      name: order.name,
      ...(options?.isAdmin ? { displayRemark: order.displayRemark } : {}),
      amountCents: Number(order.amountCents || 0),
      currency: order.currency || "CNY",
      status: order.status,
      statusLabel: paymentStatusLabel(order.status),
      paymentType: order.paymentType,
      provider: order.provider,
      paymentOrderNo: order.outTradeNo,
      tradeNo: order.tradeNo,
      failureReason: order.failureReason,
      planId: order.planId,
      subscriptionId: order.subscriptionId,
      discountAmountCents: Number(order.discountAmountCents || 0),
      createdAt: order.createdAt,
      paidAt: order.paidAt,
    })),
    ...subscriptions.map((sub: any) => ({
      id: `subscription-${sub.id}`,
      sourceId: sub.id,
      kind: "subscription",
      category: "套餐记录",
      title: `${subscriptionSourceLabel(sub.source)}：${sub.planName || `套餐 #${sub.planId}`}`,
      description: Number(sub.portCount) === 0 ? "端口不限" : sub.portRangeStart && sub.portRangeEnd ? `端口段 ${sub.portRangeStart}-${sub.portRangeEnd}` : "-",
      userId: sub.userId,
      username: sub.username,
      name: sub.name,
      ...(options?.isAdmin ? { displayRemark: sub.displayRemark } : {}),
      amountCents: sub.source === "admin" || sub.source === "redeem" ? 0 : Number(sub.priceCents || 0),
      currency: "CNY",
      status: sub.status,
      statusLabel: sub.status === "active" ? "生效中" : sub.status === "expired" ? "已过期" : sub.status === "cancelled" ? "已取消" : sub.status,
      planId: sub.planId,
      planName: sub.planName,
      paymentOrderNo: sub.paymentOrderNo,
      portRangeStart: sub.portRangeStart,
      portRangeEnd: sub.portRangeEnd,
      startedAt: sub.startedAt,
      expiresAt: sub.expiresAt,
      createdAt: sub.createdAt,
    })),
  ];

  return items
    .sort((a, b) => billingTime(b.createdAt) - billingTime(a.createdAt))
    .slice(0, limit);
}

type BillingLedgerOptions = NonNullable<Parameters<typeof listBillingLedger>[0]>;
type BillingLedgerKind = "balance" | "payment" | "subscription";

function billingLedgerUnion(input: BillingLedgerOptions, upperIds?: Map<BillingLedgerKind, number>) {
  const targetUserId = input.isAdmin ? input.userId : input.viewerUserId;
  const q = quoteDbIdentifier;
  const parameters: unknown[] = [];
  const parts = ([
    ["balance", "balance_transactions"], ["payment", "payment_orders"], ["subscription", "user_subscriptions"],
  ] as const).map(([kind, table]) => {
    const conditions: string[] = [];
    if (targetUserId !== undefined) { conditions.push(`${q("userId")} = ?`); parameters.push(targetUserId); }
    if (upperIds) { conditions.push(`${q("id")} <= ?`); parameters.push(upperIds.get(kind) ?? 0); }
    if (kind === "balance") conditions.push(`EXISTS (SELECT 1 FROM ${q("users")} WHERE ${q("users")}.${q("id")} = ${q(table)}.${q("userId")})`);
    if (kind === "payment") conditions.push(`${q("adminDismissedAt")} IS NULL`);
    if (kind === "subscription") {
      conditions.push(`(${q("adminDismissedAt")} IS NULL OR ${q("status")} = 'expired')`);
      if (!input.isAdmin) conditions.push(`${q("userDismissedAt")} IS NULL`);
      if (input.includeCancelledSubscriptions === false) conditions.push(`${q("status")} <> 'cancelled'`);
    }
    return `SELECT '${kind}' AS ${q("kind")}, ${q("id")} AS ${q("sourceId")}, ${q("createdAt")} AS ${q("createdAt")}
      FROM ${q(table)}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}`;
  });
  return { union: parts.join(" UNION ALL "), parameters };
}

export async function listBillingLedgerPage(input: BillingLedgerOptions & PageRequest) {
  if (!input.isAdmin && !input.viewerUserId) return pageResult([], 0, input, 20);
  const q = quoteDbIdentifier;
  // Page IDs in SQL before hydrating details; do not load or cap the entire ledger.
  // The three source types remain separate entries, even when they share an order.
  const { union, parameters } = billingLedgerUnion(input);
  const [count] = await queryRaw<{ totalItems: number }>(`SELECT COUNT(*) AS ${q("totalItems")} FROM (${union}) AS ${q("ledger")}`, parameters);
  const total = Number(count?.totalItems || 0);
  const window = pageWindowForTotal(input, total, 20);
  const selected = await queryRaw<{ kind: "balance" | "payment" | "subscription"; sourceId: number }>(
    `SELECT * FROM (${union}) AS ${q("ledger")} ORDER BY ${q("createdAt")} DESC, ${q("kind")} ASC, ${q("sourceId")} DESC
     LIMIT ${window.pageSize} OFFSET ${window.offset}`, parameters,
  );
  const ids = { balance: [] as number[], payment: [] as number[], subscription: [] as number[] };
  for (const row of selected) ids[row.kind].push(Number(row.sourceId));
  const hydrated = await listBillingLedger({ ...input, limit: window.pageSize }, ids);
  const byId = new Map(hydrated.map(item => [item.id, item]));
  const items = selected.map(row => byId.get(`${row.kind}-${row.sourceId}`)).filter((item): item is NonNullable<typeof item> => !!item);
  return pageResult(items, total, window, 20);
}

/** Bounded keyset batches: no OFFSET drift or moving end while new bills arrive. */
export async function* iterateBillingLedgerExport(input: BillingLedgerOptions, signal?: AbortSignal) {
  if (!input.isAdmin && !input.viewerUserId) return;
  const q = quoteDbIdentifier;
  const upperIds = new Map<BillingLedgerKind, number>();
  for (const [kind, table] of [
    ["balance", "balance_transactions"], ["payment", "payment_orders"], ["subscription", "user_subscriptions"],
  ] as const) {
    signal?.throwIfAborted();
    const [row] = await queryRaw<{ maxId: number }>(`SELECT MAX(${q("id")}) AS ${q("maxId")} FROM ${q(table)}`);
    upperIds.set(kind, Number(row?.maxId || 0));
  }
  const { union, parameters } = billingLedgerUnion(input, upperIds);
  type Cursor = { kind: BillingLedgerKind; sourceId: number; createdAt: unknown };
  let cursor: Cursor | undefined;
  while (true) {
    signal?.throwIfAborted();
    const after = cursor ? ` WHERE ${q("createdAt")} < ? OR (${q("createdAt")} = ? AND
      (${q("kind")} > ? OR (${q("kind")} = ? AND ${q("sourceId")} < ?)))` : "";
    const cursorParams = cursor ? [cursor.createdAt, cursor.createdAt, cursor.kind, cursor.kind, cursor.sourceId] : [];
    const selected = await queryRaw<Cursor>(`SELECT * FROM (${union}) AS ${q("ledger")}${after}
      ORDER BY ${q("createdAt")} DESC, ${q("kind")} ASC, ${q("sourceId")} DESC LIMIT 500`, [...parameters, ...cursorParams]);
    if (!selected.length) return;
    const ids = { balance: [] as number[], payment: [] as number[], subscription: [] as number[] };
    for (const row of selected) ids[row.kind].push(Number(row.sourceId));
    const hydrated = await listBillingLedger({ ...input, limit: 500 }, ids);
    const byId = new Map(hydrated.map(item => [item.id, item]));
    signal?.throwIfAborted();
    yield selected.map(row => byId.get(`${row.kind}-${row.sourceId}`)).filter((item): item is NonNullable<typeof item> => !!item);
    cursor = selected[selected.length - 1];
    if (selected.length < 500) return;
  }
}

export async function addUserBalance(userId: number, amountCents: number, meta: Omit<InsertBalanceTransaction, "userId" | "amountCents" | "balanceAfterCents">) {
  if (!Number.isFinite(amountCents) || amountCents === 0) throw new Error("金额无效");
  return withDatabaseTransaction(() => addUserBalanceInTransaction(userId, amountCents, meta));
}

export async function setUserBalance(userId: number, balanceCents: number, meta: Omit<InsertBalanceTransaction, "userId" | "amountCents" | "balanceAfterCents">) {
  if (!Number.isFinite(balanceCents) || balanceCents < 0) throw new Error("金额无效");
  return withDatabaseTransaction(async () => {
  const q = quoteDbIdentifier;
  const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
  const [user] = await queryRaw<any>(`SELECT ${q("balanceCents")} AS ${q("balanceCents")} FROM ${q("users")} WHERE ${q("id")} = ?${lock}`, [userId]);
  if (!user) throw new Error("用户不存在");
  const previous = Number((user as any).balanceCents || 0);
  const next = Math.round(balanceCents);
  const delta = next - previous;
  if (delta === 0) {
    return { balanceCents: next, previousBalanceCents: previous, amountCents: 0, changed: false };
  }
  const result = await addUserBalance(userId, delta, meta);
  return { ...result, previousBalanceCents: previous, amountCents: delta, changed: true };
  });
}

export async function purchasePlanWithBalance(
  userId: number,
  planId: number,
  discountCodeId?: number | null,
  subscriptionId?: number | null,
  quantity = 1,
  billingCycleDays?: number,
) {
  return withTrafficBillingUserLock(userId, () => withDatabaseTransaction(async () => {
  await lockTrafficBillingUserRow(userId);
  const checkout = await getSubscriptionCheckoutPlan(userId, planId, subscriptionId);
  const { plan } = checkout;
  const discount = discountCodeId ? await getDiscountCodeById(discountCodeId) : null;
  if (discount) {
    const allowedPlanIds = Array.isArray((discount as any).planIds) ? (discount as any).planIds.map(Number) : [];
    if (allowedPlanIds.length > 0 && !allowedPlanIds.includes(Number(planId))) {
      throw new Error("折扣码不适用于该套餐");
    }
  }
  const totals = planCyclePurchaseTotals(plan, quantity, billingCycleDays);
  const amountCents = calculateDiscountedAmount(totals.priceCents, discount);
  if (amountCents > 0) {
    if (String(plan.currency || "CNY").toUpperCase() !== "CNY") throw new Error("余额支付仅支持人民币套餐");
    await addUserBalance(userId, -amountCents, {
      type: "purchase",
      description: `购买套餐：${plan.name}${quantity > 1 ? ` × ${quantity} 期` : ""}`,
    } as any);
  }
  if (discount) await consumeDiscountCode(discount.id);
  const result = await applySubscriptionToUser(
    userId,
    planId,
    "balance",
    null,
    undefined,
    totals.durationDays,
    checkout.subscriptionId,
    false,
    totals.quantity,
  );
  return result;
  }));
}

// ==================== Redemption Codes ====================


function redemptionCodesListQuery(db: any) {
  return db
    .select({
      id: redemptionCodes.id,
      code: redemptionCodes.code,
      type: redemptionCodes.type,
      planId: redemptionCodes.planId,
      planName: subscriptionPlans.name,
      durationDays: redemptionCodes.durationDays,
      amountCents: redemptionCodes.amountCents,
      startsAt: redemptionCodes.startsAt,
      expiresAt: redemptionCodes.expiresAt,
      isActive: redemptionCodes.isActive,
      usedByUserId: redemptionCodes.usedByUserId,
      usedByUsername: users.username,
      usedByDisplayRemark: users.displayRemark,
      usedAt: redemptionCodes.usedAt,
      createdByUserId: redemptionCodes.createdByUserId,
      createdAt: redemptionCodes.createdAt,
      updatedAt: redemptionCodes.updatedAt,
    })
    .from(redemptionCodes)
    .leftJoin(subscriptionPlans, eq(redemptionCodes.planId, subscriptionPlans.id))
    .leftJoin(users, eq(redemptionCodes.usedByUserId, users.id));
}

export async function listRedemptionCodes() {
  const db = await getDb();
  if (!db) return [];
  return redemptionCodesListQuery(db).orderBy(desc(redemptionCodes.createdAt), desc(redemptionCodes.id));
}

export async function listRedemptionCodesPage(input: PageRequest & {
  usage?: "all" | "unused" | "used";
}) {
  const db = await getDb();
  if (!db) return pageResult([], 0, input, 50);
  const condition = input.usage === "unused"
    ? and(isNull(redemptionCodes.usedAt), isNull(redemptionCodes.usedByUserId))
    : input.usage === "used"
      ? or(isNotNull(redemptionCodes.usedAt), isNotNull(redemptionCodes.usedByUserId))
      : undefined;
  const aggregate = db.select({ count: sql<number>`COUNT(*)` }).from(redemptionCodes);
  const [totals] = condition ? await aggregate.where(condition) : await aggregate;
  const totalItems = Number(totals?.count || 0);
  const window = pageWindowForTotal(input, totalItems, 50);
  const query = redemptionCodesListQuery(db);
  const items = condition
    ? await query
      .where(condition)
      .orderBy(desc(redemptionCodes.createdAt), desc(redemptionCodes.id))
      .limit(window.pageSize)
      .offset(window.offset)
    : await query
      .orderBy(desc(redemptionCodes.createdAt), desc(redemptionCodes.id))
      .limit(window.pageSize)
      .offset(window.offset);
  return pageResult(items, totalItems, window, 50);
}

export async function createRedemptionCodes(data: Omit<InsertRedemptionCode, "code"> & { code?: string }, count = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const created: string[] = [];
  const total = Math.max(1, Math.min(500, Math.floor(count)));
  for (let i = 0; i < total; i++) {
    const code = normalizeCode(i === 0 && data.code ? data.code : generateBillingCode("FXR"));
    await db.insert(redemptionCodes).values({ ...data, code } as any);
    created.push(code);
  }
  return created;
}

export async function deleteRedemptionCode(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(redemptionCodes).where(eq(redemptionCodes.id, id));
}

export async function redeemCode(userId: number, code: string, attemptScope?: string | null) {
  return withTrafficBillingUserLock(userId, () => withRedemptionScopeLock(userId, attemptScope, async () => {
    const limited = redemptionAttemptRateLimitState(userId, attemptScope);
    if (limited.limited) {
      throw new Error(`兑换过于频繁，请 ${limited.retryAfterSeconds} 秒后再试`);
    }
    const normalized = normalizeCode(code);
    try {
      return await withRedemptionCodeLock(normalized, async () => {
        return withDatabaseTransaction(async () => {
        const db = await getDb();
        if (!db) throw new Error("Database not available");
        const q = quoteDbIdentifier;
        const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
        const lockedRows = await queryRaw<{ id: number }>(
          `SELECT ${q("id")} AS ${q("id")} FROM ${q("redemption_codes")} WHERE ${q("code")} = ? LIMIT 1${lock}`,
          [normalized],
        );
        const rows = lockedRows[0]
          ? await db.select().from(redemptionCodes).where(eq(redemptionCodes.id, Number(lockedRows[0].id))).limit(1)
          : [];
        const item = rows[0] as any;
        if (!item || !item.isActive) throw new Error("兑换码无效");
        if (item.usedAt || item.usedByUserId) throw new Error("兑换码已被使用");
        const now = new Date();
        if (item.startsAt && new Date(item.startsAt).getTime() > now.getTime()) throw new Error("兑换码尚未生效");
        if (item.expiresAt && new Date(item.expiresAt).getTime() <= now.getTime()) throw new Error("兑换码已过期");
        if (item.type === "balance") {
          if (Number(item.amountCents) <= 0) throw new Error("兑换码金额无效");
          const balance = await addUserBalance(userId, Number(item.amountCents), {
            type: "redeem",
            description: `兑换余额：${normalized}`,
            redemptionCodeId: item.id,
          } as any);
          await db.update(redemptionCodes).set({ usedByUserId: userId, usedAt: nowDate(), updatedAt: nowDate() } as any).where(eq(redemptionCodes.id, item.id));
          clearRedemptionAttemptFailures(userId, attemptScope);
          return {
            success: true,
            type: item.type,
            amountCents: Number(item.amountCents),
            balanceCents: Number((balance as any)?.balanceCents || 0),
          };
        } else if (item.type === "plan") {
          if (!item.planId) throw new Error("兑换码套餐无效");
          const subscription = await applySubscriptionToUser(userId, Number(item.planId), "redeem", null, now, item.durationDays || null);
          const plan = await getSubscriptionPlanById(Number(item.planId));
          await db.update(redemptionCodes).set({ usedByUserId: userId, usedAt: nowDate(), updatedAt: nowDate() } as any).where(eq(redemptionCodes.id, item.id));
          clearRedemptionAttemptFailures(userId, attemptScope);
          return {
            success: true,
            type: item.type,
            planId: Number(item.planId),
            planName: (plan as any)?.name || null,
            durationDays: Number(item.durationDays || 0),
            expiresAt: subscription.expiresAt,
            portRangeStart: subscription.portRangeStart,
            portRangeEnd: subscription.portRangeEnd,
          };
        } else {
          throw new Error("兑换码类型无效");
        }
        });
      });
    } catch (error) {
      const message = String((error as any)?.message || error || "");
      if (message !== "Database not available" && !message.includes("兑换过于频繁")) {
        recordRedemptionAttemptFailure(userId, attemptScope);
      }
      throw error;
    }
  }));
}

// ==================== Discount Codes ====================


export async function listDiscountCodes() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(discountCodes).orderBy(desc(discountCodes.createdAt), desc(discountCodes.id));
  return attachDiscountPlans(rows);
}

export async function listDiscountCodesPage(input: PageRequest) {
  const db = await getDb();
  if (!db) return pageResult([], 0, input, 50);
  const [totals] = await db.select({ count: sql<number>`COUNT(*)` }).from(discountCodes);
  const totalItems = Number(totals?.count || 0);
  const window = pageWindowForTotal(input, totalItems, 50);
  const rows = await db
    .select()
    .from(discountCodes)
    .orderBy(desc(discountCodes.createdAt), desc(discountCodes.id))
    .limit(window.pageSize)
    .offset(window.offset);
  return pageResult(await attachDiscountPlans(rows), totalItems, window, 50);
}

async function attachDiscountPlans<T extends { id: number }>(codes: T[]) {
  const db = await getDb();
  if (!db || codes.length === 0) return codes.map((code) => ({ ...code, planIds: [] as number[] }));
  const ids = codes.map((code) => Number(code.id)).filter((id) => id > 0);
  const rows = await db
    .select({
      discountCodeId: discountCodePlans.discountCodeId,
      planId: discountCodePlans.planId,
    })
    .from(discountCodePlans)
    .where(inArray(discountCodePlans.discountCodeId, ids));
  const planIdsByCode = new Map<number, number[]>();
  for (const row of rows as any[]) {
    const codeId = Number(row.discountCodeId);
    const values = planIdsByCode.get(codeId) || [];
    values.push(Number(row.planId));
    planIdsByCode.set(codeId, values);
  }
  return codes.map((code) => ({
    ...code,
    planIds: planIdsByCode.get(Number(code.id)) || [],
  }));
}

export async function setDiscountCodePlans(discountCodeId: number, planIds: number[]) {
  const db = await getDb();
  if (!db) return;
  await db.delete(discountCodePlans).where(eq(discountCodePlans.discountCodeId, discountCodeId));
  const uniquePlanIds = Array.from(new Set(planIds.filter(id => Number(id) > 0).map(Number)));
  if (uniquePlanIds.length > 0) {
    await db.insert(discountCodePlans).values(uniquePlanIds.map(planId => ({ discountCodeId, planId })));
  }
}

export async function createDiscountCode(data: InsertDiscountCode, planIds: number[] = []) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const code = normalizeCode(data.code || generateBillingCode("FXD"));
  try {
    await db.insert(discountCodes).values({ ...data, code } as any);
  } catch (error) {
    const duplicateCodes = new Set(["SQLITE_CONSTRAINT_UNIQUE", "ER_DUP_ENTRY", "23505"]);
    const failure = error as { code?: string; cause?: { code?: string } };
    if (duplicateCodes.has(failure.code ?? "") || duplicateCodes.has(failure.cause?.code ?? "")) {
      throw new TRPCError({ code: "CONFLICT", message: "该折扣码已存在，请更换折扣码" });
    }
    throw error;
  }
  const created = await getDiscountCodeByCode(code);
  if (created) await setDiscountCodePlans(created.id, planIds);
  return getDiscountCodeByCode(code);
}

export async function deleteDiscountCode(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(discountCodePlans).where(eq(discountCodePlans.discountCodeId, id));
  await db.delete(discountCodes).where(eq(discountCodes.id, id));
}

export async function getDiscountCodeById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(discountCodes).where(eq(discountCodes.id, id)).limit(1);
  if (!rows[0]) return undefined;
  return (await attachDiscountPlans([rows[0]]))[0];
}

export async function getDiscountCodeByCode(code: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(discountCodes).where(eq(discountCodes.code, normalizeCode(code))).limit(1);
  if (!rows[0]) return undefined;
  return (await attachDiscountPlans([rows[0]]))[0];
}

export function discountCodeStatus(code: any) {
  const now = Date.now();
  if (!code?.isActive) return "disabled";
  if (code.startsAt && new Date(code.startsAt).getTime() > now) return "pending";
  if (code.expiresAt && new Date(code.expiresAt).getTime() <= now) return "expired";
  if (Number(code.maxUses || 0) > 0 && Number(code.usedCount || 0) >= Number(code.maxUses)) return "used_up";
  return "active";
}

export function calculateDiscountedAmount(amountCents: number, code: any | null | undefined) {
  const amount = Math.max(0, Math.round(amountCents));
  if (!code) return amount;
  const status = discountCodeStatus(code);
  if (status === "used_up") throw new Error("折扣码使用次数已达上限");
  if (status !== "active") throw new Error("折扣码不可用");
  if (code.discountType === "percent") {
    const pct = Math.max(0, Math.min(100, Number(code.discountValue || 0)));
    return Math.max(0, Math.round(amount * (100 - pct) / 100));
  }
  const discount = Math.max(0, Number(code.discountValue || 0));
  return Math.max(0, amount - discount);
}

export async function previewDiscount(code: string, amountCents: number, planId?: number | null) {
  const item = await getDiscountCodeByCode(code);
  if (!item) throw new Error("折扣码不存在");
  const allowedPlanIds = Array.isArray((item as any).planIds) ? (item as any).planIds.map(Number) : [];
  if (allowedPlanIds.length > 0 && (!planId || !allowedPlanIds.includes(Number(planId)))) {
    throw new Error("折扣码不适用于该套餐");
  }
  const finalAmountCents = calculateDiscountedAmount(amountCents, item);
  return {
    discountCodeId: item.id,
    code: item.code,
    originalAmountCents: amountCents,
    finalAmountCents,
    discountAmountCents: Math.max(0, amountCents - finalAmountCents),
    status: discountCodeStatus(item),
  };
}

export async function consumeDiscountCode(id: number) {
  const q = quoteDbIdentifier;
  const now = Math.floor(Date.now() / 1000);
  const result = await executeRaw(
    `UPDATE ${q("discount_codes")}
        SET ${q("usedCount")} = ${q("usedCount")} + 1, ${q("updatedAt")} = ?
      WHERE ${q("id")} = ?
        AND ${q("isActive")} = ?
        AND (${q("startsAt")} IS NULL OR ${q("startsAt")} <= ?)
        AND (${q("expiresAt")} IS NULL OR ${q("expiresAt")} > ?)
        AND (${q("maxUses")} <= 0 OR ${q("usedCount")} < ${q("maxUses")})`,
    [now, id, true, now, now],
  );
  if (rawAffectedRows(result) !== 1) throw new Error("折扣码已失效或使用次数已达上限");
  return true;
}

export async function releaseDiscountCode(id: number) {
  const q = quoteDbIdentifier;
  const result = await executeRaw(
    `UPDATE ${q("discount_codes")}
        SET ${q("usedCount")} = ${q("usedCount")} - 1, ${q("updatedAt")} = ?
      WHERE ${q("id")} = ? AND ${q("usedCount")} > 0`,
    [Math.floor(Date.now() / 1000), id],
  );
  return rawAffectedRows(result) === 1;
}

function visiblePaymentOrderConditions(userId?: number, pendingOnly = false) {
  const conditions = [isNull(paymentOrders.adminDismissedAt)];
  if (userId !== undefined) conditions.push(eq(paymentOrders.userId, userId));
  if (pendingOnly) {
    conditions.push(eq(paymentOrders.status, "pending"));
    conditions.push(sql`(${paymentOrders.expiresAt} IS NULL OR ${paymentOrders.expiresAt} > ${Math.floor(Date.now() / 1000)})`);
  }
  return conditions;
}

export async function listPaymentOrders(limit = 100, userId?: number, selectedIds?: number[], options?: {
  pendingOnly?: boolean;
  offset?: number;
  includeRemark?: boolean;
}) {
  const db = await getDb();
  if (!db || selectedIds?.length === 0) return [];
  const base = db
    .select({
      id: paymentOrders.id,
      outTradeNo: paymentOrders.outTradeNo,
      userId: paymentOrders.userId,
      username: users.username,
      name: users.name,
      ...(options?.includeRemark ? { displayRemark: users.displayRemark } : {}),
      provider: paymentOrders.provider,
      paymentType: paymentOrders.paymentType,
      status: paymentOrders.status,
      subject: paymentOrders.subject,
      amountCents: paymentOrders.amountCents,
      baseAmountCents: paymentOrders.baseAmountCents,
      feeAmountCents: paymentOrders.feeAmountCents,
      currency: paymentOrders.currency,
      tradeNo: paymentOrders.tradeNo,
      // Old USDT orders can still contain hosted links. Keep them out of
      // wallet history and billing lists as well as the checkout response.
      payUrl: sql<string | null>`CASE WHEN ${paymentOrders.paymentType} = 'usdt' OR ${paymentOrders.provider} = 'gmpay' THEN NULL ELSE ${paymentOrders.payUrl} END`,
      qrCode: sql<string | null>`CASE WHEN ${paymentOrders.paymentType} = 'usdt' OR ${paymentOrders.provider} = 'gmpay' THEN ${paymentOrders.paymentAddress} ELSE ${paymentOrders.qrCode} END`,
      failureReason: paymentOrders.failureReason,
      orderType: paymentOrders.orderType,
      planId: paymentOrders.planId,
      subscriptionId: paymentOrders.subscriptionId,
      discountCodeId: paymentOrders.discountCodeId,
      discountConsumed: paymentOrders.discountConsumed,
      discountAmountCents: paymentOrders.discountAmountCents,
      expiresAt: paymentOrders.expiresAt,
      paidAt: paymentOrders.paidAt,
      createdAt: paymentOrders.createdAt,
      updatedAt: paymentOrders.updatedAt,
    })
    .from(paymentOrders)
    .leftJoin(users, eq(paymentOrders.userId, users.id));
  const conditions = visiblePaymentOrderConditions(userId, options?.pendingOnly);
  if (selectedIds) conditions.push(inArray(paymentOrders.id, selectedIds));
  const orders = base.where(and(...conditions)).orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id)).limit(limit);
  return options?.offset !== undefined ? orders.offset(options.offset) : orders;
}

async function countVisiblePaymentOrders(userId: number, pendingOnly?: boolean) {
  const db = await getDb();
  if (!db) return 0;
  const [row] = await db.select({ count: sql<number>`COUNT(*)` }).from(paymentOrders)
    .where(and(...visiblePaymentOrderConditions(userId, pendingOnly)));
  return Number(row?.count || 0);
}

export function countUserPendingPaymentOrders(userId: number) {
  return countVisiblePaymentOrders(userId, true);
}

type UserPaymentOrder = {
  id: number;
  outTradeNo: string;
  amountCents: number;
  currency: string;
  status: string;
  orderType: string;
  paymentType: string;
  provider: string;
  payUrl: string | null;
  qrCode: string | null;
  expiresAt: Date | null;
  createdAt: Date | null;
};

export async function listUserPaymentOrdersPage(userId: number, input: PageRequest & { pendingOnly?: boolean }) {
  const total = await countVisiblePaymentOrders(userId, input.pendingOnly);
  const window = pageWindowForTotal(input, total);
  const items: UserPaymentOrder[] = await listPaymentOrders(window.pageSize, userId, undefined, { offset: window.offset, pendingOnly: input.pendingOnly });
  return pageResult(items, total, window);
}

export async function updatePaymentOrder(outTradeNo: string, data: Partial<InsertPaymentOrder>) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return undefined;
    if (data.status && ["expired", "failed", "cancelled"].includes(data.status)) {
      const previous = await getPaymentOrderByOutTradeNoForUpdate(outTradeNo);
      if (!previous || previous.status !== "pending") return previous;
      if (previous.stockReserved && previous.planId) await releasePlanStock(Number(previous.planId));
      data = { ...data, stockReserved: false };
    }
    await db
      .update(paymentOrders)
      .set({ ...data, updatedAt: nowDate() } as Partial<InsertPaymentOrder>)
      .where(eq(paymentOrders.outTradeNo, outTradeNo));
    return getPaymentOrderByOutTradeNo(outTradeNo);
  });
}

export async function setPaymentOrderCheckout(outTradeNo: string, data: { tradeNo: string | null; payUrl: string | null; qrCode: string | null; paymentNetwork?: string | null; paymentAddress?: string | null; paymentTokenAmount?: string | null }) {
  const db = await getDb();
  if (!db) return undefined;
  // A fast callback can fulfill the order before the create response arrives.
  // Never overwrite its verified trade number with a precreate placeholder.
  await db.update(paymentOrders).set({ ...data, updatedAt: nowDate() }).where(and(
    eq(paymentOrders.outTradeNo, outTradeNo), eq(paymentOrders.status, "pending"),
  ));
  return getPaymentOrderByOutTradeNo(outTradeNo);
}

export async function recordPaymentOrderFailure(outTradeNo: string, failureReason: string, statuses = ["pending", "expired", "failed", "cancelled"]) {
  const db = await getDb();
  if (!db || statuses.length === 0) return;
  await db.update(paymentOrders).set({ failureReason, updatedAt: nowDate() }).where(and(
    eq(paymentOrders.outTradeNo, outTradeNo), inArray(paymentOrders.status, statuses),
  ));
}

export async function clearPaymentOrderQueryFailure(outTradeNo: string) {
  const db = await getDb();
  if (!db) return;
  await db.update(paymentOrders).set({ failureReason: null }).where(and(
    eq(paymentOrders.outTradeNo, outTradeNo),
    eq(paymentOrders.failureReason, "支付状态核对失败，请管理员按订单号查看支付日志"),
  ));
}

export async function claimPaymentOrderCheck(outTradeNo: string, before: Date) {
  const q = quoteDbIdentifier;
  const result = await executeRaw(
    `UPDATE ${q("payment_orders")} SET ${q("lastPaymentCheckAt")} = ?
     WHERE ${q("outTradeNo")} = ? AND ${q("status")} IN (?, ?, ?, ?)
       AND (${q("lastPaymentCheckAt")} IS NULL OR ${q("lastPaymentCheckAt")} <= ?)`,
    [Math.floor(Date.now() / 1000), outTradeNo, "pending", "expired", "failed", "cancelled", Math.floor(before.getTime() / 1000)],
  );
  return affectedRows(result) > 0;
}

function affectedRows(result: any) {
  return rawAffectedRows(result);
}

export async function claimPaidPaymentOrder(outTradeNo: string) {
  const db = await getDb();
  if (!db) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const result = await executeRaw(
    `UPDATE ${quoteDbIdentifier("payment_orders")}
     SET ${quoteDbIdentifier("status")} = ?, ${quoteDbIdentifier("updatedAt")} = ?
     WHERE ${quoteDbIdentifier("outTradeNo")} = ? AND ${quoteDbIdentifier("status")} = ?`,
    ["processing", now, outTradeNo, "paid"],
  );
  if (affectedRows(result) <= 0) return undefined;
  return getPaymentOrderByOutTradeNo(outTradeNo);
}

export async function resetStaleProcessingPaymentOrder(outTradeNo: string, before: Date) {
  const db = await getDb();
  if (!db) return false;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = Math.floor(before.getTime() / 1000);
  const result = await executeRaw(
    `UPDATE ${quoteDbIdentifier("payment_orders")}
     SET ${quoteDbIdentifier("status")} = ?, ${quoteDbIdentifier("updatedAt")} = ?
     WHERE ${quoteDbIdentifier("outTradeNo")} = ?
       AND ${quoteDbIdentifier("status")} = ?
       AND ${quoteDbIdentifier("updatedAt")} < ?`,
    ["paid", now, outTradeNo, "processing", cutoff],
  );
  return affectedRows(result) > 0;
}

export async function markPaymentOrderPaid(outTradeNo: string, data: { tradeNo?: string | null; rawNotify?: string | null; amountCents?: number; currency?: string }, verifiedRecovery = false) {
  const now = nowDate();
  const result = await executeRaw(
    `UPDATE ${quoteDbIdentifier("payment_orders")}
     SET ${quoteDbIdentifier("status")} = ?,
         ${quoteDbIdentifier("tradeNo")} = COALESCE(?, ${quoteDbIdentifier("tradeNo")}),
         ${quoteDbIdentifier("rawNotify")} = COALESCE(?, ${quoteDbIdentifier("rawNotify")}),
         ${quoteDbIdentifier("currency")} = COALESCE(?, ${quoteDbIdentifier("currency")}),
         ${quoteDbIdentifier("paidAt")} = ?,
         ${quoteDbIdentifier("adminDismissedAt")} = CASE WHEN ${quoteDbIdentifier("orderType")} = 'test' THEN ${quoteDbIdentifier("adminDismissedAt")} ELSE NULL END,
         ${quoteDbIdentifier("updatedAt")} = ?
     WHERE ${quoteDbIdentifier("outTradeNo")} = ?
       AND ${quoteDbIdentifier("status")} IN (${verifiedRecovery ? "?, ?, ?, ?" : "?"})`,
    [
      "paid",
      data.tradeNo || null,
      data.rawNotify || null,
      data.currency || null,
      now,
      now,
      outTradeNo,
      "pending",
      ...(verifiedRecovery ? ["expired", "failed", "cancelled"] : []),
    ],
  );
  if (affectedRows(result) > 0) return getPaymentOrderByOutTradeNo(outTradeNo);

  // Closed orders require explicit, fully verified recovery by the payment service.
  const existing = await getPaymentOrderByOutTradeNo(outTradeNo);
  if (!existing) return undefined;
  if (existing.status === "paid" || existing.status === "processing" || existing.status === "completed") {
    return updatePaymentOrder(outTradeNo, {
      tradeNo: data.tradeNo || existing.tradeNo,
      rawNotify: data.rawNotify || existing.rawNotify,
    } as Partial<InsertPaymentOrder>);
  }
  return existing;
}

/** Return orders needing background maintenance without a recent-row limit. */
export async function listPaymentOrdersForMaintenance(statuses: string[], limit = 1000) {
  const db = await getDb();
  if (!db || statuses.length === 0) return [];
  return db
    .select()
    .from(paymentOrders)
    .where(and(inArray(paymentOrders.status, statuses as any), or(
      eq(paymentOrders.orderType, "test"),
      sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${paymentOrders.userId})`,
    )))
    .orderBy(sql`COALESCE(${paymentOrders.lastPaymentCheckAt}, 0)`, asc(paymentOrders.updatedAt))
    .limit(Math.max(1, Math.min(10000, limit)));
}

export async function listExpiredPendingPaymentOrders(now: number, userId?: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ outTradeNo: paymentOrders.outTradeNo }).from(paymentOrders)
    .where(and(
      eq(paymentOrders.status, "pending"),
      sql`${paymentOrders.expiresAt} <= ${Math.floor(now / 1000)}`,
      userId === undefined ? undefined : eq(paymentOrders.userId, userId),
    ))
    .orderBy(asc(paymentOrders.expiresAt), asc(paymentOrders.id))
    .limit(10000);
}

/** Bounded, fair reconciliation; old/unsupported orders must not starve new payments. */
export async function listPaymentOrdersForReconciliation(since: Date, limit = 20): Promise<PaymentOrder[]> {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(paymentOrders).where(and(
    inArray(paymentOrders.status, ["pending", "expired", "failed", "cancelled"]),
    or(
      inArray(paymentOrders.provider, ["alipay", "wxpay", "easypay"]),
      and(eq(paymentOrders.provider, "paypal"), isNotNull(paymentOrders.tradeNo)),
    ),
    sql`COALESCE(${paymentOrders.expiresAt}, ${paymentOrders.createdAt}) >= ${Math.floor(since.getTime() / 1000)}`,
    sql`(${paymentOrders.lastPaymentCheckAt} IS NULL OR ${paymentOrders.lastPaymentCheckAt} <= ${Math.floor((Date.now() - 30_000) / 1000)})`,
  )).orderBy(sql`COALESCE(${paymentOrders.lastPaymentCheckAt}, 0)`, asc(paymentOrders.createdAt)).limit(limit);
}

export async function getBalanceTransactionByPaymentOrderNo(paymentOrderNo: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(balanceTransactions).where(eq(balanceTransactions.paymentOrderNo, paymentOrderNo)).limit(1);
  return rows[0];
}

export async function getUserSubscriptionByPaymentOrderNo(paymentOrderNo: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(userSubscriptions).where(eq(userSubscriptions.paymentOrderNo, paymentOrderNo)).limit(1);
  return rows[0];
}

export async function getPaymentOrderStats() {
  const db = await getDb();
  if (!db) return { totalOrders: 0, pendingOrders: 0, paidOrders: 0, paidAmountCents: 0, paidAmounts: [] };
  const currency = sql<string>`UPPER(${paymentOrders.currency})`;
  const rows: Array<{
    currency: string;
    totalOrders: number;
    pendingOrders: number;
    paidOrders: number;
    paidAmountCents: number;
  }> = await db
    .select({
      currency,
      totalOrders: sql<number>`COUNT(*)`,
      pendingOrders: sql<number>`SUM(CASE WHEN ${paymentOrders.status} = 'pending' THEN 1 ELSE 0 END)`,
      paidOrders: sql<number>`SUM(CASE WHEN ${paymentOrders.status} IN ('paid', 'processing', 'completed') THEN 1 ELSE 0 END)`,
      paidAmountCents: sql<number>`SUM(CASE WHEN ${paymentOrders.orderType} <> 'test' AND ${paymentOrders.status} IN ('paid', 'processing', 'completed') THEN ${paymentOrders.amountCents} ELSE 0 END)`,
    })
    .from(paymentOrders).where(isNull(paymentOrders.adminDismissedAt))
    .groupBy(currency).orderBy(currency);
  const paidAmounts = rows.flatMap(row => Number(row.paidAmountCents) > 0
    ? [{ currency: row.currency, amountCents: Number(row.paidAmountCents) }]
    : []);
  return {
    totalOrders: rows.reduce((sum, row) => sum + Number(row.totalOrders), 0),
    pendingOrders: rows.reduce((sum, row) => sum + Number(row.pendingOrders), 0),
    paidOrders: rows.reduce((sum, row) => sum + Number(row.paidOrders), 0),
    paidAmountCents: paidAmounts.find(row => row.currency === "CNY")?.amountCents ?? 0,
    paidAmounts,
  };
}


