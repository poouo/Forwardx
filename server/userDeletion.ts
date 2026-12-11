import { and, eq, isNull } from "drizzle-orm";
import { forwardRules, paymentOrders } from "../drizzle/schema";
import * as db from "./db";
import { pushAgentRefresh } from "./agentEvents";
import { afterDatabaseCommit, executeRaw, getDatabaseKind, getDb, nowDate, queryRaw, quoteDbIdentifier as q, withDatabaseTransaction } from "./dbRuntime";
import { invalidateAgentAuthTokenCandidates } from "./repositories/tokenRepository";
import { withTrafficBillingUserLock } from "./keyedTaskLock";
import { clearLinkAccessScopeCache } from "./linkAccessView";
import { pushTunnelEndpointRefresh } from "./routers/helpers";
import { dashboardSummaries } from "./backgroundSummaryCache";

const userRecords = [
  "auth_sessions", "external_mcp_tokens", "user_forward_group_permissions", "user_traffic_billing_permissions",
  "user_traffic_addons", "announcement_reads", "support_ticket_reads", "forward_tests",
  "traffic_billing_usage", "traffic_billing_rule_usage", "traffic_stat_buckets", "forward_rule_traffic_counters", "user_traffic_counters",
  "operations_traffic_daily", "operations_source_daily",
  "agent_tokens",
] as const;

const ownedResources = ["hosts", "tunnels", "forward_groups", "host_groups", "host_probe_services"] as const;

export async function deleteAccountWithRecords(userId: number) {
  const endpoints = await withTrafficBillingUserLock(userId, () => withDatabaseTransaction(async () => {
    const connection = await getDb();
    if (!connection) throw new Error("Database not available");
    const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
    const [owner] = await queryRaw(`SELECT ${q("id")} FROM ${q("users")} WHERE ${q("id")} = ?${lock}`, [userId]);
    if (!owner) return [];

    for (const table of ownedResources) {
      const [resource] = await queryRaw(`SELECT ${q("id")} FROM ${q(table)} WHERE ${q("userId")} = ? LIMIT 1`, [userId]);
      if (resource) throw new Error("该账户仍拥有主机、隧道、转发组、主机组或探针服务，请先转移或删除这些资源");
    }

    const rules: { id: number; hostId: number; tunnelId: number | null; pendingDelete: boolean }[] = await connection.select({ id: forwardRules.id, hostId: forwardRules.hostId, tunnelId: forwardRules.tunnelId, pendingDelete: forwardRules.pendingDelete })
      .from(forwardRules).where(eq(forwardRules.userId, userId));
    // Keep runtime tombstones until each Agent has removed its listeners.
    for (const rule of rules) {
      if (!rule.pendingDelete) await db.markForwardRulePendingDelete(Number(rule.id));
    }

    const pendingOrders = await queryRaw<{ outTradeNo: string }>(`SELECT ${q("outTradeNo")} FROM ${q("payment_orders")}
      WHERE ${q("userId")} = ? AND ${q("status")} = 'pending' AND ${q("paidAt")} IS NULL AND ${q("adminDismissedAt")} IS NULL
      ORDER BY ${q("id")}${lock}`, [userId]);
    for (const order of pendingOrders) await db.deletePaymentOrder(order.outTradeNo);
    // Keep provider receipts available by order number for late callbacks and reconciliation.
    await connection.update(paymentOrders).set({ adminDismissedAt: nowDate() })
      .where(and(eq(paymentOrders.userId, userId), isNull(paymentOrders.adminDismissedAt)));

    const ticketIds = `SELECT ${q("id")} FROM ${q("support_tickets")} WHERE ${q("userId")} = ?`;
    for (const table of ["support_ticket_attachments", "support_ticket_messages", "support_ticket_reads"]) {
      await executeRaw(`DELETE FROM ${q(table)} WHERE ${q("ticketId")} IN (${ticketIds})`, [userId]);
    }
    await executeRaw(`DELETE FROM ${q("support_tickets")} WHERE ${q("userId")} = ?`, [userId]);
    await executeRaw(`UPDATE ${q("support_tickets")} SET ${q("assignedTo")} = NULL WHERE ${q("assignedTo")} = ?`, [userId]);
    await executeRaw(`DELETE FROM ${q("traffic_stats")} WHERE ${q("ruleId")} IN (SELECT ${q("id")} FROM ${q("forward_rules")} WHERE ${q("userId")} = ?)`, [userId]);
    for (const table of userRecords) {
      await executeRaw(`DELETE FROM ${q(table)} WHERE ${q("userId")} = ?`, [userId]);
    }

    await db.deleteUserPermissions(userId);
    await db.deleteUser(userId);
    await afterDatabaseCommit(invalidateAgentAuthTokenCandidates);
    return rules;
  }, { retryConflicts: true }));

  clearLinkAccessScopeCache();
  dashboardSummaries.clear([userId]);
  const hostIds = new Set(endpoints.map(rule => Number(rule.hostId)).filter(id => id > 0));
  const tunnelIds = new Set(endpoints.map(rule => Number(rule.tunnelId)).filter(id => id > 0));
  for (const id of hostIds) pushAgentRefresh(id, "user-deleted", { urgent: true });
  const refreshed = await Promise.allSettled([...tunnelIds].map(async id => {
    const tunnel = await db.getTunnelById(id);
    if (tunnel) await pushTunnelEndpointRefresh(tunnel, "user-deleted", { urgent: true });
  }));
  for (const result of refreshed) {
    if (result.status === "rejected") console.warn(`[Users] Deferred tunnel refresh after deletion userId=${userId}:`, result.reason);
  }
}
