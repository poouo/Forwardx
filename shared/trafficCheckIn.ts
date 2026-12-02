import { z } from "zod";

export const MAX_CHECK_IN_TIERS = 20;
export const MAX_CHECK_IN_TIER_MB = 1_000_000;
export const MAX_CHECK_IN_MONTHS = 12;
// Store hundredths of a weight so existing percentages keep their exact ratios.
export const CHECK_IN_WEIGHT_SCALE = 100;
export const MAX_CHECK_IN_TIER_WEIGHT = 10_000;
export const CHECK_IN_MB_BYTES = 1024 ** 2;

export const trafficCheckInTierSchema = z.object({
  minMb: z.number().int().min(1).max(MAX_CHECK_IN_TIER_MB),
  maxMb: z.number().int().min(1).max(MAX_CHECK_IN_TIER_MB),
  weight: z.number().int().min(1).max(MAX_CHECK_IN_TIER_WEIGHT * CHECK_IN_WEIGHT_SCALE),
}).strict().refine(tier => tier.minMb <= tier.maxMb, { message: "签到档位的流量下限不能大于上限" });

export const trafficCheckInSettingsSchema = z.object({
  enabled: z.boolean(),
  scope: z.enum(["specific", "all", "random"]),
  planIds: z.array(z.number().int().positive().safe()).max(500),
  tiers: z.array(trafficCheckInTierSchema).min(1).max(MAX_CHECK_IN_TIERS),
  validity: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("cycle") }).strict(),
    z.object({ kind: z.literal("months"), months: z.number().int().min(1).max(MAX_CHECK_IN_MONTHS) }).strict(),
  ]),
}).strict().superRefine((settings, context) => {
  if (new Set(settings.planIds).size !== settings.planIds.length
      || (settings.enabled && settings.planIds.length === 0)
      || (settings.scope === "specific" && settings.planIds.length > 1)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["planIds"], message: "请选择符合发放范围的套餐" });
  }
});

export type TrafficCheckInSettings = z.infer<typeof trafficCheckInSettingsSchema>;

export const DEFAULT_TRAFFIC_CHECK_IN_SETTINGS: TrafficCheckInSettings = {
  enabled: false,
  scope: "specific",
  planIds: [],
  tiers: [{ minMb: 100, maxMb: 400, weight: 100 * CHECK_IN_WEIGHT_SCALE }],
  validity: { kind: "cycle" },
};
