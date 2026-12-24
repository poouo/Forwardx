import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { appendPanelLog } from "../_core/panelLogger";
import * as db from "../db";
import { refreshUserForwardEndpoints } from "./helpers";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { reorderProducts } from "../repositories/productOrder";
import { PLAN_DESCRIPTION_MAX_LENGTH } from "../../shared/planDescription";
import { MAX_PRODUCT_STOCK } from "../../shared/productStock";
import { PLAN_TRAFFIC_MODES, PLAN_TRAFFIC_RESET_MODES } from "../../shared/planTraffic";
import { trafficCheckInSettingsSchema } from "../../shared/trafficCheckIn";
import { MAX_PLAN_ORDER_TIMEOUT_MINUTES, MAX_PLAN_PURCHASE_AMOUNT_CENTS, PLAN_BILLING_CYCLE_DAYS, planBillingCycles, readPlanCyclePrices, type PlanCyclePriceRule } from "../../shared/planPurchase";
import { DEFAULT_DYNAMIC_RATE_LIMIT, normalizeDynamicRateLimit, parseDynamicRateLimit, validateDynamicRateLimit } from "../../shared/dynamicRateLimit";

const cycleDays = z.number().refine(days => PLAN_BILLING_CYCLE_DAYS.some(cycle => cycle === days));

const planInput = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(PLAN_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  priceCents: z.number().int().min(0).max(100_000_000),
  cyclePrices: z.array(z.discriminatedUnion("kind", [
    z.object({ durationDays: cycleDays.refine(days => days !== 30), kind: z.literal("fixed"), priceCents: z.number().int().min(0).max(MAX_PLAN_PURCHASE_AMOUNT_CENTS) }).strict(),
    z.object({ durationDays: cycleDays, kind: z.literal("percent"), pricePercent: z.number().min(1).max(100) }).strict(),
  ])).max(PLAN_BILLING_CYCLE_DAYS.length).optional(),
  stockLimit: z.number().int().min(0).max(MAX_PRODUCT_STOCK).optional(),
  orderTimeoutMinutes: z.number().int().min(0).max(MAX_PLAN_ORDER_TIMEOUT_MINUTES).optional(),
  currency: z.string().trim().min(3).max(8).default("CNY"),
  durationDays: z.union([
    z.literal(30),
    z.literal(90),
    z.literal(180),
    z.literal(365),
    z.literal(730),
  ]).default(30),
  portCount: z.number().int().min(0).max(65535).default(20),
  trafficLimit: z.number().int().min(0).default(0),
  trafficMode: z.enum(PLAN_TRAFFIC_MODES).default("both"),
  trafficResetMode: z.enum(PLAN_TRAFFIC_RESET_MODES).default("periodic"),
  allowAutoRenew: z.boolean().default(false),
  rateLimitMbps: z.number().int().min(0).max(1_000_000).default(0),
  dynamicRateLimit: z.object({
    enabled: z.boolean().default(false),
    triggerWindowMinutes: z.number().int().min(1).max(60).default(DEFAULT_DYNAMIC_RATE_LIMIT.triggerWindowMinutes),
    triggerMbps: z.number().int().min(0).max(1_000_000).optional(),
    limitMbps: z.number().int().min(1).max(1_000_000).default(DEFAULT_DYNAMIC_RATE_LIMIT.limitMbps),
    releaseMbps: z.number().int().min(0).max(1_000_000).optional(),
    releaseWindowMinutes: z.number().int().min(1).max(60).default(DEFAULT_DYNAMIC_RATE_LIMIT.releaseWindowMinutes),
  }).optional(),
  maxRules: z.number().int().min(0).default(20),
  maxConnections: z.number().int().min(0).max(1_000_000).default(2000),
  maxIPs: z.number().int().min(0).max(100_000).default(10),
  isActive: z.boolean().default(true),
  isStoreVisible: z.boolean().default(true),
  allowNewPurchase: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
  hostIds: z.array(z.number().int().positive()).default([]),
  tunnelIds: z.array(z.number().int().positive()).default([]),
  forwardGroupIds: z.array(z.number().int().positive()).default([]),
  trafficAddons: z.array(z.object({
    trafficBytes: z.number().int().positive(),
    priceCents: z.number().int().min(0).max(100_000_000),
    isActive: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(9999).default(0),
  })).max(20).default([]),
});

function serializeCyclePrices(durationDays: number, priceCents: number, cyclePrices: PlanCyclePriceRule[] = []) {
  if (durationDays !== 30 && cyclePrices.length) throw new Error("只有月付套餐可配置多种付款周期");
  const durations = new Set<number>();
  for (const cycle of cyclePrices) {
    if (durations.has(cycle.durationDays)) throw new Error("付款周期不能重复");
    durations.add(cycle.durationDays);
  }
  const stored = cyclePrices.length ? JSON.stringify(cyclePrices) : null;
  if (planBillingCycles({ durationDays, priceCents, cyclePrices: stored }).some(cycle => cycle.priceCents > MAX_PLAN_PURCHASE_AMOUNT_CENTS)) {
    throw new Error("套餐金额或有效期超出有效范围");
  }
  return { cyclePrices: stored };
}

async function updatePlan(input: z.infer<typeof planInput> & { id: number; syncExistingSubscribers: boolean }, actorId: number) {
  const { id, hostIds, tunnelIds, forwardGroupIds, trafficAddons, syncExistingSubscribers, cyclePrices, orderTimeoutMinutes, dynamicRateLimit: inputDynamicRateLimit, ...data } = input;
  const existingPlan = await db.getSubscriptionPlanById(id);
  const rules = cyclePrices ?? (data.durationDays === 30 ? readPlanCyclePrices((await db.getSubscriptionPlanById(id))?.cyclePrices) : []);
  const pricing = serializeCyclePrices(data.durationDays, data.priceCents, rules);
  const dynamicRateLimit = normalizeDynamicRateLimit({
    ...parseDynamicRateLimit(existingPlan?.dynamicRateLimit),
    ...inputDynamicRateLimit,
  });
  validateDynamicRateLimit(dynamicRateLimit, Number(data.rateLimitMbps) || 200);
  if (hostIds.length === 0 && tunnelIds.length === 0 && forwardGroupIds.length === 0) throw new Error("套餐至少需要绑定一个端口转发、隧道、转发链或转发组");
  if (!syncExistingSubscribers) await db.freezePlanSubscriberSnapshots(id);
  const result = await db.updateSubscriptionPlan(id, {
    ...data, dynamicRateLimit: JSON.stringify(dynamicRateLimit), ...pricing, ...(orderTimeoutMinutes === undefined ? {} : { orderTimeoutMinutes }),
    description: data.description || null, currency: data.currency.toUpperCase(),
  } as any, hostIds, tunnelIds, forwardGroupIds, trafficAddons);
  if (syncExistingSubscribers) {
    const userIds = await db.syncPlanSubscribers(id);
    for (const userId of userIds) await refreshUserForwardEndpoints(userId, "plan-updated");
    appendPanelLog("info", `[Plan] updated plan=${id} syncSubscribers=true users=${userIds.length} operator=${actorId}`);
  } else appendPanelLog("info", `[Plan] updated plan=${id} syncSubscribers=false operator=${actorId}`);
  return result;
}

export const plansRouter = router({
  trafficCheckInSettings: adminProcedure.query(() => db.getTrafficCheckInSettings()),
  setTrafficCheckInSettings: adminProcedure.input(trafficCheckInSettingsSchema).mutation(async ({ input, ctx }) => {
    const settings = await db.setTrafficCheckInSettings(input);
    appendPanelLog("info", `[Plan] updated traffic check-in enabled=${settings.enabled} scope=${settings.scope} operator=${ctx.user.id}`);
    return settings;
  }),
  trafficCheckInStatus: protectedProcedure.query(({ ctx }) => db.getTrafficCheckInStatus(ctx.user.id)),
  claimTrafficCheckIn: protectedProcedure.mutation(async ({ ctx }) => {
    const result = await db.claimTrafficCheckIn(ctx.user.id);
    await refreshUserForwardEndpoints(ctx.user.id, "traffic-check-in");
    return result;
  }),
  storeStatus: protectedProcedure.query(async () => {
    return { enabled: (await db.getSetting("storeEnabled")) === "true" };
  }),
  setStoreEnabled: adminProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ input }) => {
      await db.setSetting("storeEnabled", input.enabled ? "true" : "false");
      appendPanelLog("info", `[Store] ${input.enabled ? "enabled" : "disabled"}`);
      return { success: true };
    }),
  list: adminProcedure.query(async () => {
    return db.listSubscriptionPlans(true);
  }),
  reorder: adminProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(100), startIndex: z.number().int().min(0).default(0) }))
    .mutation(({ input }) => reorderProducts("subscription_plans", input.ids, input.startIndex)),
  options: adminProcedure.query(async () => {
    return db.listSubscriptionPlanOptions(true);
  }),
  summary: adminProcedure.query(async () => {
    return db.getSubscriptionPlanSummary();
  }),
  listPage: adminProcedure
    .input(z.object({
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(12),
    }))
    .query(async ({ input }) => {
      return db.listSubscriptionPlansPage(input);
    }),
  storeList: protectedProcedure.query(async ({ ctx }) => {
    if ((await db.getSetting("storeEnabled")) !== "true") return [];
    const subscriptions = await db.listStoreRenewalSubscriptions(ctx.user.id);
    const byPlan = new Map<number, typeof subscriptions[number]>();
    for (const subscription of subscriptions) {
      const planId = Number(subscription.planId);
      if (!byPlan.has(planId)) byPlan.set(planId, subscription);
    }
    const plans = await db.listSubscriptionPlans(false, [...byPlan.keys()]);
    return plans.map(plan => {
      const subscription = byPlan.get(Number(plan.id));
      return { ...db.planWithSubscriptionTerms(plan, subscription), renewalSubscriptionId: subscription?.id ?? null };
    });
  }),
  create: adminProcedure
    .input(planInput)
    .mutation(async ({ input }) => {
      const { hostIds, tunnelIds, forwardGroupIds, trafficAddons, cyclePrices, ...data } = input;
      if (hostIds.length === 0 && tunnelIds.length === 0 && forwardGroupIds.length === 0) {
        throw new Error("套餐至少需要绑定一个端口转发、隧道、转发链或转发组");
      }
      const dynamicRateLimit = normalizeDynamicRateLimit(data.dynamicRateLimit);
      validateDynamicRateLimit(dynamicRateLimit, Number(data.rateLimitMbps) || 200);
      return db.createSubscriptionPlan({
        ...data,
        dynamicRateLimit: JSON.stringify(dynamicRateLimit),
        ...serializeCyclePrices(data.durationDays, data.priceCents, cyclePrices),
        description: data.description || null,
        currency: data.currency.toUpperCase(),
      } as any, hostIds, tunnelIds, forwardGroupIds, trafficAddons);
    }),
  update: adminProcedure
    .input(planInput.extend({
      id: z.number().int().positive(),
      syncExistingSubscribers: z.boolean().default(true),
    }))
    .mutation(async ({ input, ctx }) => withKeyedTaskLock(`subscription-plan:${input.id}`, () => updatePlan(input, ctx.user.id))),
  updateFields: adminProcedure
    .input(planInput.partial().extend({ id: z.number().int().positive(), syncExistingSubscribers: z.boolean() }).strict())
    .mutation(async ({ input, ctx }) => withKeyedTaskLock(`subscription-plan:${input.id}`, async () => {
      const existing = await db.getSubscriptionPlanById(input.id) as any;
      if (!existing) throw new Error("套餐不存在");
      const current = Object.fromEntries(Object.keys(planInput.shape).filter(key => key !== "sortOrder" && existing[key] !== undefined && existing[key] !== null).map(key => [key, existing[key]]));
      current.cyclePrices = Number(input.durationDays ?? existing.durationDays) === 30 ? readPlanCyclePrices(existing.cyclePrices) : [];
      current.dynamicRateLimit = parseDynamicRateLimit(existing.dynamicRateLimit);
      const merged = planInput.parse({ ...current, ...input });
      return updatePlan({ ...merged, id: input.id, syncExistingSubscribers: input.syncExistingSubscribers }, ctx.user.id);
    })),
  updateStatus: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      isActive: z.boolean(),
      isStoreVisible: z.boolean(),
    }))
    .mutation(async ({ input }) => withKeyedTaskLock(`subscription-plan:${input.id}`, async () => {
      return db.updateSubscriptionPlan(input.id, {
        isActive: input.isActive,
        isStoreVisible: input.isActive && input.isStoreVisible,
      } as any);
    })),
  delete: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => withKeyedTaskLock(`subscription-plan:${input.id}`, async () => {
      await db.deleteSubscriptionPlan(input.id);
      return { success: true };
    })),
  subscriptions: adminProcedure
    .input(z.object({ userId: z.number().optional() }).optional())
    .query(async ({ input }) => {
      await db.expireUserSubscriptions();
      return db.listUserSubscriptions(input?.userId, { visibility: "admin", excludeCancelled: true });
    }),
  subscriptionsPage: adminProcedure
    .input(z.object({
      userId: z.number().optional(),
      status: z.enum(["active", "expired", "exhausted"]).optional(),
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(12),
    }))
    .query(async ({ input }) => {
      await db.expireUserSubscriptions();
      return db.listUserSubscriptionsPage({
        ...input,
        excludeCancelled: true,
        visibility: "admin",
      });
    }),
  mySubscriptions: protectedProcedure.query(async ({ ctx }) => {
    await db.expireUserSubscriptions();
    return db.listUserSubscriptions(ctx.user.id, { visibility: "user", excludeCancelled: true });
  }),
  renewalPlan: protectedProcedure
    .input(z.object({ subscriptionId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const subscriptions = await db.listStoreRenewalSubscriptions(ctx.user.id);
      const subscription = subscriptions.find(item => Number(item.id) === input.subscriptionId);
      if (!subscription?.planId) return null;

      // This list already checks ownership, visibility and the admin opt-in.
      const adminSelfRenewal = subscription.source === "admin" && Boolean(subscription.allowSelfRenew);
      if (!adminSelfRenewal && (await db.getSetting("storeEnabled")) !== "true") return null;
      const plan = await db.getSubscriptionPlanById(Number(subscription.planId));
      if (!plan?.isActive || (!adminSelfRenewal && !plan.isStoreVisible)) return null;
      return db.planWithSubscriptionTerms(plan, subscription);
    }),
  updateSubscriptionTerms: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      portCount: z.number().int().min(0).max(65535).optional(),
      trafficLimit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      renewalPrices: z.array(z.object({
        durationDays: z.number().int().min(0).max(3650),
        priceCents: z.number().int().min(0).max(MAX_PLAN_PURCHASE_AMOUNT_CENTS),
      }).strict()).max(PLAN_BILLING_CYCLE_DAYS.length).optional(),
    }).strict().refine(input => input.portCount !== undefined || input.trafficLimit !== undefined || input.renewalPrices !== undefined))
    .mutation(async ({ input, ctx }) => {
      const { id, ...changes } = input;
      const result = await db.updateUserSubscriptionTerms(id, changes);
      if (changes.portCount !== undefined || changes.trafficLimit !== undefined) {
        await refreshUserForwardEndpoints(result.userId, "subscription-terms-updated");
      }
      appendPanelLog("info", `[Plan] updated subscription terms subscription=${id} user=${result.userId} operator=${ctx.user.id} ${JSON.stringify(changes)}`);
      return result;
    }),
  assign: adminProcedure
    .input(z.object({
      userId: z.number().int().positive(),
      planId: z.number().int().positive(),
      durationDays: z.union([z.literal(0), z.literal(30), z.literal(90), z.literal(180), z.literal(365)]).optional(),
      allowSelfRenew: z.boolean().default(false),
    }))
    .mutation(async ({ input }) => {
      const plan = await db.getSubscriptionPlanById(input.planId);
      if (!plan) throw new Error("套餐不存在");
      const overrideDurationDays = input.durationDays !== undefined && Number(plan.durationDays) === 30
        ? input.durationDays
        : null;
      const result = await db.applySubscriptionToUser(input.userId, input.planId, "admin", null, undefined, overrideDurationDays, undefined, input.allowSelfRenew);
      await refreshUserForwardEndpoints(input.userId, "plan-assigned");
      appendPanelLog("info", `[Plan] assigned user=${input.userId} plan=${input.planId} duration=${overrideDurationDays ?? plan.durationDays} ports=${result.portRangeStart && result.portRangeEnd ? `${result.portRangeStart}-${result.portRangeEnd}` : "unlimited"}`);
      return result;
    }),
  setSubscriptionSelfRenewal: adminProcedure
    .input(z.object({ id: z.number().int().positive(), allowSelfRenew: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const result = await db.setUserSubscriptionSelfRenewal(input.id, input.allowSelfRenew);
      appendPanelLog("info", `[Plan] updated self-renewal subscription=${input.id} user=${result.userId} enabled=${input.allowSelfRenew} operator=${ctx.user.id}`);
      return result;
    }),
  setSubscriptionAutoRenewal: protectedProcedure
    .input(z.object({ id: z.number().int().positive(), enabled: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const result = await db.setUserSubscriptionAutoRenewal(input.id, ctx.user.id, input.enabled);
      return result;
    }),
  cancelSubscription: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const subscription = await db.cancelUserSubscription(input.id);
      await refreshUserForwardEndpoints(subscription.userId, "subscription-cancelled");
      return { success: true };
    }),
  deleteCancelledSubscription: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await db.dismissCancelledUserSubscription({
        id: input.id,
        viewerUserId: ctx.user.id,
        isAdmin: ctx.user.role === "admin",
      });
      appendPanelLog("info", `[Plan] dismissed cancelled subscription=${result.id} user=${result.userId} operator=${ctx.user.id}`);
      return { success: true };
    }),
  deleteExpiredSubscription: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      await db.expireUserSubscriptions();
      await db.dismissExpiredUserSubscription(input.id);
      appendPanelLog("info", `[Plan] dismissed expired subscription=${input.id} operator=${ctx.user.id}`);
      return { success: true };
    }),
  extendSubscription: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      days: z.number().int().min(1).max(3650).optional(),
      expiresAt: z.string().nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const hasExpiresAtInput = Object.prototype.hasOwnProperty.call(input, "expiresAt");
      const result = hasExpiresAtInput
        ? await db.setUserSubscriptionExpiresAt(input.id, input.expiresAt ? new Date(input.expiresAt) : null)
        : await db.extendUserSubscription(input.id, input.days || 0);
      await refreshUserForwardEndpoints(result.userId, hasExpiresAtInput ? "subscription-expiry-updated" : "subscription-extended");
      appendPanelLog("info", hasExpiresAtInput
        ? `[Plan] updated subscription expiry subscription=${input.id} user=${result.userId} expiresAt=${input.expiresAt || "permanent"} operator=${ctx.user.id}`
        : `[Plan] extended subscription=${input.id} user=${result.userId} days=${input.days} operator=${ctx.user.id}`);
      return result;
    }),
});
