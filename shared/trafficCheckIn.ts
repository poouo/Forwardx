import { z } from "zod";

export const MAX_CHECK_IN_TIERS = 20;
export const MAX_CHECK_IN_TIER_MB = 1_000_000;
export const MAX_CHECK_IN_MONTHS = 12;
export const CHECK_IN_WEIGHT_TOTAL = 10_000;
export const CHECK_IN_MB_BYTES = 1024 ** 2;

const tierSchema = z.object({
  minMb: z.number().int().min(1).max(MAX_CHECK_IN_TIER_MB),
  maxMb: z.number().int().min(1).max(MAX_CHECK_IN_TIER_MB),
  weight: z.number().int().min(1).max(CHECK_IN_WEIGHT_TOTAL),
}).strict().refine(tier => tier.minMb <= tier.maxMb, { message: "签到档位的流量下限不能大于上限" });

export const trafficCheckInSettingsSchema = z.object({
  enabled: z.boolean(),
  scope: z.enum(["specific", "all", "random"]),
  planIds: z.array(z.number().int().positive().safe()).max(500),
  tiers: z.array(tierSchema).min(1).max(MAX_CHECK_IN_TIERS),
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
  if (settings.tiers.reduce((total, tier) => total + tier.weight, 0) !== CHECK_IN_WEIGHT_TOTAL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["tiers"], message: "签到档位的概率合计必须为 100%" });
  }
});

export type TrafficCheckInSettings = z.infer<typeof trafficCheckInSettingsSchema>;

export const DEFAULT_TRAFFIC_CHECK_IN_SETTINGS: TrafficCheckInSettings = {
  enabled: false,
  scope: "specific",
  planIds: [],
  tiers: [{ minMb: 100, maxMb: 400, weight: CHECK_IN_WEIGHT_TOTAL }],
  validity: { kind: "cycle" },
};
