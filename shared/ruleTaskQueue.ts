import { z } from "zod";

export const ruleTaskActionSchema = z.object({
  operation: z.enum(["create", "update", "toggle", "restart", "delete"]),
  input: z.record(z.unknown()),
  conflictStrategy: z.enum(["error", "auto", "skip"]).default("error"),
});
export const enqueueRuleTaskSchema = z.object({
  requestId: z.string().min(8).max(80),
  title: z.string().trim().min(1).max(80),
  actions: z.array(ruleTaskActionSchema).min(1).max(5000),
});
export type RuleTaskAction = z.infer<typeof ruleTaskActionSchema>;
export type RuleTaskResult = {
  index: number;
  status: "succeeded" | "failed" | "skipped" | "cancelled";
  error?: string;
  value?: { id?: number; sourcePort?: number; skipped?: boolean };
};
export type RuleTaskSnapshot = {
  id: string;
  requestId: string;
  title: string;
  state: "queued" | "running" | "completed" | "cancelled";
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  cancelled: number;
  queuePosition: number;
  createdAt: number;
  finishedAt?: number;
  recovered?: boolean;
  results?: RuleTaskResult[];
};
