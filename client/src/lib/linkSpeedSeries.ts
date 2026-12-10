import { LINK_SPEED_SAMPLE_INTERVAL_MS, type LinkSpeedSample } from "@shared/linkSpeed";

export function linkSpeedDisplaySamples(samples: readonly LinkSpeedSample[]) {
  const display: LinkSpeedSample[] = [];
  let previous: LinkSpeedSample | undefined;
  for (const sample of samples) {
    if (sample.direction !== previous?.direction) {
      previous = { direction: sample.direction, elapsedMs: 0, bytes: 0, mbps: 0 };
      display.push(previous);
    }
    const elapsedMs = sample.elapsedMs - previous.elapsedMs;
    // Older Agents send subsecond samples, including a very short last sample.
    // Use the difference in cumulative bytes across a full window instead.
    if (elapsedMs < LINK_SPEED_SAMPLE_INTERVAL_MS) continue;
    const mbps = (sample.bytes - previous.bytes) * 8 / elapsedMs / 1000;
    const weight = 1 - 0.55 ** (elapsedMs / LINK_SPEED_SAMPLE_INTERVAL_MS);
    previous = {
      ...sample,
      mbps: previous.elapsedMs ? previous.mbps + weight * (mbps - previous.mbps) : mbps,
    };
    display.push(previous);
  }
  return display;
}
