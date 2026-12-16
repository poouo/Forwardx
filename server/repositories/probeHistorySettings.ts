import { defaultProbeHistory, probeHistorySettingsSchema, type ProbeHistorySettings } from "../../shared/probeHistory";
import { getSetting, setSetting } from "./settingsRepository";

const key = "hostProbeHistory";

export async function readProbeHistorySettings(): Promise<ProbeHistorySettings> {
  const stored = await getSetting(key);
  // Do not silently revert a longer retention period on corrupt settings.
  return stored == null ? defaultProbeHistory : probeHistorySettingsSchema.parse(JSON.parse(stored));
}

export async function saveProbeHistorySettings(input: ProbeHistorySettings) {
  const settings = probeHistorySettingsSchema.parse(input);
  await setSetting(key, JSON.stringify(settings));
  return settings;
}
