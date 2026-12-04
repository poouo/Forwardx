import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_DYNAMIC_RATE_LIMIT,
  averageUserMbps,
  dynamicRateLimitTransition,
  normalizeDynamicRateLimit,
  parseDynamicRateLimit,
  resolveDynamicRateLimitReleaseMbps,
  resolveDynamicRateLimitTriggerMbps,
  validateDynamicRateLimit,
} from "./dynamicRateLimit";

test("dynamic rate limit is disabled by default and clamps configuration bounds", () => {
  assert.deepEqual(DEFAULT_DYNAMIC_RATE_LIMIT, {
    enabled: false,
    triggerWindowMinutes: 5,
    triggerMbps: 100,
    limitMbps: 50,
    releaseMbps: 0,
    releaseWindowMinutes: 1,
  });
  assert.deepEqual(normalizeDynamicRateLimit({
    enabled: true,
    triggerWindowMinutes: 0,
    triggerMbps: -1,
    limitMbps: 2_000_000,
    releaseMbps: -1,
    releaseWindowMinutes: 99,
  }), {
    enabled: true,
    triggerWindowMinutes: 1,
    triggerMbps: 0,
    limitMbps: 1_000_000,
    releaseMbps: 0,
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

test("dynamic throttling uses different thresholds for triggering and release", () => {
  const policy = { ...DEFAULT_DYNAMIC_RATE_LIMIT, enabled: true, triggerMbps: 200 };
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 201, policy }), true);
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 199, policy }), false);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 50, policy }), true);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 40, policy }), false);
  const custom = { ...policy, releaseMbps: 30 };
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 31, policy: custom }), true);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 30, policy: custom }), false);
  assert.equal(dynamicRateLimitTransition({ active: true, averageMbps: 0, policy, windowReady: false }), true);
  assert.equal(dynamicRateLimitTransition({ active: false, averageMbps: 400, policy, windowReady: false }), false);
});

test("legacy configurations use an automatic release threshold and saves reject thresholds at or above the cap", () => {
  const legacy = parseDynamicRateLimit('{"enabled":true,"limitMbps":50,"triggerMbps":200}');
  assert.equal(legacy.releaseMbps, 0);
  assert.equal(resolveDynamicRateLimitReleaseMbps(legacy), 40);
  assert.doesNotThrow(() => validateDynamicRateLimit({ ...legacy, releaseMbps: 30 }));
  for (const releaseMbps of [50, 51]) {
    assert.throws(() => validateDynamicRateLimit({ ...legacy, releaseMbps }), /解除带宽必须低于触发后限速/);
  }
});

test("uses a 100 Mbps trigger by default and preserves valid legacy high-cap policies", () => {
  assert.equal(parseDynamicRateLimit('{"enabled":true,"limitMbps":50,"triggerMbps":0}').triggerMbps, 100);
  const legacy = parseDynamicRateLimit('{"enabled":true,"limitMbps":150,"triggerMbps":0}');
  assert.equal(resolveDynamicRateLimitTriggerMbps(legacy, 250), 250);
  assert.equal(resolveDynamicRateLimitTriggerMbps({ ...legacy, triggerMbps: 300 }, 250), 300);
});
