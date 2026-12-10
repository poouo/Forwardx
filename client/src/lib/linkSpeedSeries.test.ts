import assert from "node:assert/strict";
import test from "node:test";
import { linkSpeedDisplaySamples } from "./linkSpeedSeries";

test("old Agent samples produce one point per full second and skip a short tail spike", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    direction: "upload" as const, elapsedMs: (i + 1) * 100, bytes: (i + 1) * 1_000_000, mbps: 80,
  }));
  samples.push({ direction: "upload", elapsedMs: 2002, bytes: 20_500_000, mbps: 2000 });
  assert.deepEqual(linkSpeedDisplaySamples(samples).map(({ elapsedMs, mbps }) => [elapsedMs, mbps]), [
    [0, 0], [1000, 80], [2000, 80],
  ]);
});

test("display smoothing starts fresh for download and preserves a real sustained rate change", () => {
  const samples = linkSpeedDisplaySamples([
    { direction: "upload", elapsedMs: 1000, bytes: 10_000_000, mbps: 80 },
    { direction: "upload", elapsedMs: 2000, bytes: 30_000_000, mbps: 160 },
    { direction: "upload", elapsedMs: 3000, bytes: 50_000_000, mbps: 160 },
    { direction: "download", elapsedMs: 1000, bytes: 5_000_000, mbps: 40 },
  ]);
  assert.deepEqual(samples.map(({ mbps }) => mbps), [0, 80, 116, 135.8, 0, 40]);
});
