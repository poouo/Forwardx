export type DynamicRateLimitConfig = {
  enabled: boolean;
  triggerWindowMinutes: number;
  triggerMbps: number;
  limitMbps: number;
  releaseMbps: number;
  releaseWindowMinutes: number;
};

const DYNAMIC_RATE_LIMIT_RELEASE_PERCENT = 80;

export const DEFAULT_DYNAMIC_RATE_LIMIT: DynamicRateLimitConfig = {
  enabled: false,
  triggerWindowMinutes: 5,
  triggerMbps: 100,
  limitMbps: 50,
  releaseMbps: 0,
  releaseWindowMinutes: 1,
};

export function normalizeDynamicRateLimit(value: unknown): DynamicRateLimitConfig {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const parsed = Number(source[key]);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
  };
  const limitMbps = integer("limitMbps", DEFAULT_DYNAMIC_RATE_LIMIT.limitMbps, 1, 1_000_000);
  const defaultTriggerMbps = DEFAULT_DYNAMIC_RATE_LIMIT.triggerMbps;
  return {
    enabled: source.enabled === true,
    triggerWindowMinutes: integer("triggerWindowMinutes", DEFAULT_DYNAMIC_RATE_LIMIT.triggerWindowMinutes, 1, 60),
    triggerMbps: integer("triggerMbps", defaultTriggerMbps, 0, 1_000_000) || (limitMbps < defaultTriggerMbps ? defaultTriggerMbps : 0),
    limitMbps,
    releaseMbps: integer("releaseMbps", DEFAULT_DYNAMIC_RATE_LIMIT.releaseMbps, 0, 1_000_000),
    releaseWindowMinutes: integer("releaseWindowMinutes", DEFAULT_DYNAMIC_RATE_LIMIT.releaseWindowMinutes, 1, 60),
  };
}

export function parseDynamicRateLimit(value: unknown): DynamicRateLimitConfig {
  if (typeof value === "string") {
    try { return normalizeDynamicRateLimit(JSON.parse(value)); } catch { return { ...DEFAULT_DYNAMIC_RATE_LIMIT }; }
  }
  return normalizeDynamicRateLimit(value);
}

export function resolveDynamicRateLimitTriggerMbps(config: DynamicRateLimitConfig, legacyMbps = 200) {
  const defaultMbps = DEFAULT_DYNAMIC_RATE_LIMIT.triggerMbps;
  return config.triggerMbps || (config.limitMbps < defaultMbps ? defaultMbps : legacyMbps || 200);
}

export function validateDynamicRateLimit(config: DynamicRateLimitConfig, legacyMbps = 200) {
  if (!config.enabled) return;
  if (config.limitMbps <= 0) throw new Error("动态限速值必须大于 0");
  const triggerMbps = resolveDynamicRateLimitTriggerMbps(config, legacyMbps);
  if (config.limitMbps >= triggerMbps) throw new Error("触发后限速必须低于动态限速触发带宽");
  if (config.releaseMbps >= config.limitMbps) throw new Error("解除带宽必须低于触发后限速");
}

export function resolveDynamicRateLimitReleaseMbps({ limitMbps, releaseMbps }: Pick<DynamicRateLimitConfig, "limitMbps" | "releaseMbps">) {
  return releaseMbps > 0 && releaseMbps < limitMbps
    ? releaseMbps
    : limitMbps * DYNAMIC_RATE_LIMIT_RELEASE_PERCENT / 100;
}

export function dynamicRateLimitTransition(input: {
  active: boolean;
  averageMbps: number;
  policy: DynamicRateLimitConfig;
  windowReady?: boolean;
}) {
  const { active, averageMbps, policy, windowReady = true } = input;
  if (!windowReady) return active;
  return active
    ? averageMbps > resolveDynamicRateLimitReleaseMbps(policy)
    : averageMbps >= policy.triggerMbps;
}

export function averageUserMbps(
  samples: Array<{ at: number; bytesIn: number; bytesOut: number }>,
  now: number,
  windowMinutes: number,
) {
  const windowMs = Math.max(1, windowMinutes) * 60_000;
  const start = now - windowMs;
  const bytes = samples.reduce((total, sample) => sample.at >= start && sample.at <= now
    ? total + sample.bytesIn + sample.bytesOut
    : total, 0);
  return bytes * 8 / (windowMs / 1000) / 1_000_000;
}
