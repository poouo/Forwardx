import { buildRuleAgentSelfTestPayload } from "./agentRouteUtils";
import * as db from "./db";
import { effectiveFamilies, familyTarget } from "./forwardFamily";

// Heartbeats and the dedicated pull endpoint can both claim the same kind of test.
export async function pendingRuleSelfTest(test: { id: number; ruleId: number }) {
  const rule = await db.getForwardRuleById(test.ruleId);
  if (!rule) {
    await db.completeForwardTestIfActive(test.id, { status: "failed", message: "规则不存在" });
    return null;
  }
  const { targetFamily } = effectiveFamilies(rule);
  if (!targetFamily) return buildRuleAgentSelfTestPayload(test, rule);
  try {
    const targetIp = await familyTarget(rule.targetIp, targetFamily);
    return buildRuleAgentSelfTestPayload(test, rule, targetIp);
  } catch (error) {
    await db.completeForwardTestIfActive(test.id, {
      status: "failed",
      message: error instanceof Error ? error.message : "目标地址解析失败",
    });
    return null;
  }
}
