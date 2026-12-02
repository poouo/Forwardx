import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { appendPanelLog } from "../_core/panelLogger";
import * as db from "../db";
import { reconcileTrafficBillingAuthorization } from "../trafficBillingAuthorization";
import { reorderProducts } from "../repositories/productOrder";
import { PLAN_DESCRIPTION_MAX_LENGTH } from "../../shared/planDescription";
import { MAX_PRODUCT_STOCK } from "../../shared/productStock";
import { DEFAULT_DYNAMIC_RATE_LIMIT, normalizeDynamicRateLimit } from "../../shared/dynamicRateLimit";

const resourceTypeSchema = z.enum(["host", "tunnel", "forward_group"]);

export const trafficBillingRouter = router({
  status: protectedProcedure.query(async ({ ctx }) => {
    const [summary, usableResourceIds] = await Promise.all([
      db.getTrafficBillingSummary(ctx.user.id),
      ctx.user.role === "admin"
        ? Promise.resolve({ hostIds: [], tunnelIds: [], forwardGroupIds: [] })
        : db.getUserUsableTrafficBillingResourceIds(ctx.user.id),
    ]);
    return {
      ...summary,
      usableResourceIds,
      hasUsableResources: usableResourceIds.hostIds.length > 0 || usableResourceIds.tunnelIds.length > 0 || usableResourceIds.forwardGroupIds.length > 0,
    };
  }),

  configs: adminProcedure.query(async () => {
    const [enabled, configs] = await Promise.all([
      db.isTrafficBillingEnabled(),
      db.listTrafficBillingConfigs(),
    ]);
    return { enabled, configs };
  }),
  reorder: adminProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1), startIndex: z.number().int().min(0).default(0) }))
    .mutation(({ input }) => reorderProducts("traffic_billing_configs", input.ids, input.startIndex)),

  storeResources: protectedProcedure.query(async ({ ctx }) => {
    const enabled = await db.isTrafficBillingEnabled();
    if (!enabled) return { enabled, configs: [] };
    return {
      enabled,
      configs: (await db.listTrafficBillingConfigs(ctx.user.id)).filter((item: any) => item.enabled && !item.requiresPermission),
    };
  }),

  setEnabled: adminProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ input }) => {
      await db.setTrafficBillingEnabled(input.enabled);
      const reconciliation = await reconcileTrafficBillingAuthorization(
        `traffic-billing-${input.enabled ? "enabled" : "disabled"}`,
      );
      appendPanelLog(
        reconciliation.failures.length > 0 ? "warn" : "info",
        `[TrafficBilling] feature ${input.enabled ? "enabled" : "disabled"} affectedUsers=${reconciliation.affectedUsers} disabledRules=${reconciliation.disabledRules} failures=${reconciliation.failures.length}`,
      );
      return { enabled: input.enabled };
    }),

  saveConfig: adminProcedure
    .input(z.object({
      id: z.number().optional(),
      name: z.string().trim().max(255).optional(),
      stockLimit: z.number().int().min(0).max(MAX_PRODUCT_STOCK).optional(),
      maxRulesPerUser: z.number().int().min(0).max(MAX_PRODUCT_STOCK).optional(),
      resourceType: resourceTypeSchema,
      resourceId: z.number().int().positive(),
      enabled: z.boolean().default(true),
      requiresPermission: z.boolean().default(false),
      description: z.string().trim().max(PLAN_DESCRIPTION_MAX_LENGTH).optional(),
      pricePerGbCents: z.number().int().min(0).max(100_000_000).optional(),
      pricePerGbMilliCents: z.number().int().min(0).max(100_000_000_000).optional(),
      multiplier: z.number().int().min(1).max(5000).optional(),
      dynamicRateLimit: z.object({
        enabled: z.boolean().default(false),
        triggerWindowMinutes: z.number().int().min(1).max(60).default(DEFAULT_DYNAMIC_RATE_LIMIT.triggerWindowMinutes),
        triggerMbps: z.number().int().min(0).max(1_000_000).default(0),
        limitMbps: z.number().int().min(1).max(1_000_000).default(DEFAULT_DYNAMIC_RATE_LIMIT.limitMbps),
        releaseWindowMinutes: z.number().int().min(1).max(60).default(DEFAULT_DYNAMIC_RATE_LIMIT.releaseWindowMinutes),
      }).optional(),
    }))
    .mutation(async ({ input }) => {
      const config = await db.upsertTrafficBillingConfig({
        ...input,
        ...(input.dynamicRateLimit === undefined ? {} : { dynamicRateLimit: JSON.stringify(normalizeDynamicRateLimit(input.dynamicRateLimit)) }),
      } as any);
      const reconciliation = await reconcileTrafficBillingAuthorization(
        `traffic-billing-config-saved-${input.resourceType}-${input.resourceId}`,
      );
      appendPanelLog(
        reconciliation.failures.length > 0 ? "warn" : "info",
        `[TrafficBilling] config saved ${input.resourceType}=${input.resourceId} priceMilli=${input.pricePerGbMilliCents ?? 0} requiresPermission=${input.requiresPermission} affectedUsers=${reconciliation.affectedUsers} disabledRules=${reconciliation.disabledRules} failures=${reconciliation.failures.length}`,
      );
      return config;
    }),

  deleteConfig: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      await db.deleteTrafficBillingConfig(input.id);
      const reconciliation = await reconcileTrafficBillingAuthorization(
        `traffic-billing-config-deleted-${input.id}`,
      );
      appendPanelLog(
        reconciliation.failures.length > 0 ? "warn" : "info",
        `[TrafficBilling] config deleted id=${input.id} affectedUsers=${reconciliation.affectedUsers} disabledRules=${reconciliation.disabledRules} failures=${reconciliation.failures.length}`,
      );
      return { success: true };
    }),

  records: protectedProcedure
    .input(z.object({
      userId: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }).optional())
    .query(async ({ input, ctx }) => {
      const isAdmin = ctx.user.role === "admin";
      return db.listTrafficBillingRecords({
        userId: isAdmin ? input?.userId : ctx.user.id,
        limit: input?.limit || 100,
      });
    }),
});
