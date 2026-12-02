import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_DYNAMIC_RATE_LIMIT,
  averageUserMbps,
  dynamicRateLimitTransition,
  normalizeDynamicRateLimit,
} from "./dynamicRateLimit";

test("dynamic rate limit is disabled by default and clamps configuration bounds", () => {
  assert.deepEqual(DEFAULT_DYNAMIC_RATE_LIMIT, {
    enabled: false,
    triggerWindowMinutes: 5,
    triggerMbps: 0,
    limitMbps: 50,
    releaseWindowMinutes: 1,
  });
  assert.deepEqual(normalizeDynamicRateLimit({
    enabled: true,
    triggerWindowMinutes: 0,
    triggerMbps: -1,
    limitMbps: 2_000_000,
    releaseWindowMinutes: 99,
  }), {
    enabled: true,
    triggerWindowMinutes: 1,
    triggerMbps: 0,
    limitMbps: 1_000_000,
    releaseWindowMinutes: 60,
  });
});

test("averages sum both traffic directions over a fixed window", () => {
  const now = 600_000;
  const samples = [
    { at: now - 300_000, bytesIn: 100_000_000, bytesOut: 100_000_000 },
    { at: now - 150_000, bytesIn: 50_000_000, bytesOut: 50_000_000 },
    { at: now - 301_000, bytesIn: 9_000_000_000, bytesOut: 9_000_000_000 },
  ];
  assert.equal(averageUserMbps(samples, now, 5), 8);
});

test("dynamic throttling activates over the threshold and releases below the original limit", () => {
  const policy = { ...DEFAULT_DYNAMIC_RATE_LIMIT, enabled: true, triggerMbps: 200, releaseMbps: 200 };
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 201, policy }), true);
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 199, policy }), false);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 199, policy }), false);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 200, policy }), true);
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 400, policy, triggerWindowReady: false }), false);
});
