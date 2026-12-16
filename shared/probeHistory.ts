import { z } from "zod";

export const probeHistorySettingsSchema = z.object({
  precision: z.enum(["raw", "lossless", "lossy", "deep"]),
  retentionDays: z.number().int().min(3).max(90),
});
export type ProbeHistorySettings = z.infer<typeof probeHistorySettingsSchema>;
export const defaultProbeHistory: ProbeHistorySettings = { precision: "raw", retentionDays: 30 };
