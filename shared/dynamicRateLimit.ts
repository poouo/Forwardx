export type DynamicRateLimitConfig = {
  enabled: boolean;
  triggerWindowMinutes: number;
  triggerMbps: number;
  limitMbps: number;
  releaseWindowMinutes: number;
};

export type DynamicRateLimitPolicy = DynamicRateLimitConfig & {
  triggerMbps: number;
  releaseMbps: number;
};

export const DEFAULT_DYNAMIC_RATE_LIMIT: DynamicRateLimitConfig = {
  enabled: false,
  triggerWindowMinutes: 5,
  triggerMbps: 0,
  limitMbps: 50,
  releaseWindowMinutes: 1,
};

export function normalizeDynamicRateLimit(value: unknown): DynamicRateLimitConfig {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const parsed = Number(source[key]);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
  };
  return {
    enabled: source.enabled === true,
    triggerWindowMinutes: integer("triggerWindowMinutes", DEFAULT_DYNAMIC_RATE_LIMIT.triggerWindowMinutes, 1, 60),
    triggerMbps: integer("triggerMbps", 0, 0, 1_000_000),
    limitMbps: integer("limitMbps", DEFAULT_DYNAMIC_RATE_LIMIT.limitMbps, 1, 1_000_000),
    releaseWindowMinutes: integer("releaseWindowMinutes", DEFAULT_DYNAMIC_RATE_LIMIT.releaseWindowMinutes, 1, 60),
  };
}

export function parseDynamicRateLimit(value: unknown): DynamicRateLimitConfig {
  if (typeof value === "string") {
    try { return normalizeDynamicRateLimit(JSON.parse(value)); } catch { return { ...DEFAULT_DYNAMIC_RATE_LIMIT }; }
  }
  return normalizeDynamicRateLimit(value);
}

export function validateDynamicRateLimit(config: DynamicRateLimitConfig, fallbackMbps = 200) {
  if (!config.enabled) return;
  if (config.limitMbps <= 0) throw new Error("动态限速值必须大于 0");
  const triggerMbps = config.triggerMbps || fallbackMbps || 200;
  if (config.limitMbps >= triggerMbps) throw new Error("触发后限速必须低于动态限速触发带宽");
}

export function dynamicRateLimitTransition(input: {
  active: boolean;
  averageMbps: number;
  policy: DynamicRateLimitPolicy;
  triggerWindowReady?: boolean;
}) {
  const { active, averageMbps, policy, triggerWindowReady = true } = input;
  if (!active && !triggerWindowReady) return false;
  if (!active && averageMbps >= policy.triggerMbps) return true;
  if (active && averageMbps < policy.releaseMbps) return false;
  return active;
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
