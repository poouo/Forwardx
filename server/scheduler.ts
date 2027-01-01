import { appEnabled, needsCommerceMaintenance } from "./panelApps";
import * as db from "./db";
import { LATENCY_HISTORY_HOURS } from "../shared/latencyHistory";
import { pushAgentRefresh } from "./agentEvents";
import { reconcileRuleLimits } from "./ruleLimits";
import { reconcileDynamicRateLimits } from "./dynamicRateLimit";
import { appendPanelLog } from "./_core/panelLogger";
import { parseSelfTestMeta } from "./agentRouteUtils";
import { runEmailReminderSweep } from "./emailReminders";
import { sendUserNotification, notificationRecipientId } from "./notifications";
import { notificationSettings } from "./notificationSettings";
import { recordTunnelHopTestResult } from "./tunnelHopTestState";
import { recoverManualTunnelProbeBatches, settleManualTunnelProbeBatch } from "./tunnelManualProbe";
import { recoverManualForwardChainBatches, settleManualForwardChainBatch } from "./forwardChainManualProbe";
import { recoverRuleTunnelProbeBatches, settleRuleTunnelProbeBatch } from "./ruleTunnelManualProbe";
import { recordHopTestResult } from "./hopTestState";
import { primeHostStatusNotifier, sweepOfflineHostsAndNotify } from "./hostStatusNotifier";
import { readProbeHistorySettings } from "./repositories/probeHistorySettings";
import { archiveProbeHistory } from "./repositories/probeHistoryBlocks";
import { checkpointHostAvailability, cleanOldHostAvailability } from "./repositories/hostAvailabilityRepository";
import { normalizeLinkProbeMethod } from "@shared/latencyProbe";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { structuredLinkTestMessage, tunnelHopLatencyMode, tunnelHopModeText } from "./linkTestMessages";
import { cleanOldAddressGeoCache } from "./hostGeo";
import { cleanOperationsHistory } from "./repositories/operationsRepository";
import { runHistoryMaintenance } from "./historyMaintenance";
import { cleanMonitorHistory } from "./operationsMonitor";
import { cleanProbeHealthHistory } from "./hostProbeHealth";
import { reconcileIpSwitchAddresses } from "./hostIpSwitchObservation";
import { reconcileHostDdnsRecords } from "./hostDdns";
import { createNonOverlappingScheduledTask as createScheduledTask } from "./scheduledTask";
import { databaseHealth } from "./databaseHealthState";
import { runAppTask } from "./appPackages";
import {
  SELF_TEST_TIMEOUT_SECONDS,
  selfTestTimeoutSeconds,
  selfTestSweepActivity,
  startSelfTestSweepTimer,
} from "./selfTestTiming";
import { BILLING_TIME_ZONE, billingCalendarDayKey, billingMonthlyBoundary, billingStartOfCalendarDay } from "@shared/billingTime";
import { expireStalePendingOrders, recoverStaleProcessingPaymentOrders, reconcilePendingPaymentOrders } from "./paymentCore";
import { settleAffiliateCommissions } from "./repositories/affiliateRepository";

type TimedOutForwardTest = {
  id: number;
  ruleId: number;
  hostId: number;
  message: string | null;
  requestMessage?: string | null;
  batchId?: string | null;
  timeoutSeconds?: number;
};

function timeoutSecondsForForwardTest(test: TimedOutForwardTest) {
  return selfTestTimeoutSeconds(parseSelfTestMeta(test.requestMessage ?? test.message));
}

let hostStatusPrimePromise: Promise<void> | null = null;

async function refreshUserRuleAgents(userId: number, reason: string) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (rule.hostId) hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    await db.updateTunnel(tunnelId, { isRunning: false } as any);
    let entryHostIds = [Number(tunnel.entryHostId)].filter((hostId) => Number.isFinite(hostId) && hostId > 0);
    const entryGroupId = Number((tunnel as any).entryGroupId || 0);
    if (entryGroupId > 0) {
      const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
      const entryMembers = entryGroup && entryGroup.isEnabled && String(entryGroup.groupMode || "") === "entry"
        ? (entryGroup.members || [])
        : [];
      const groupHostIds = entryMembers
        .filter((member: any) => member && member.isEnabled !== false && member.memberType === "host")
        .map((member: any) => Number(member.hostId))
        .filter((hostId: number) => Number.isFinite(hostId) && hostId > 0);
      if (groupHostIds.length > 0) entryHostIds = groupHostIds;
    }
    for (const entryHostId of entryHostIds) hostIds.add(entryHostId);
    hostIds.add(Number(tunnel.exitHostId));
  }
  for (const hostId of hostIds) {
    if (hostId > 0) pushAgentRefresh(hostId, reason);
  }
}

async function runMonthlyTrafficReset() {
  try {
    const now = new Date();
    const usersToReset = await db.getUsersForAutoReset(now);
    for (const user of usersToReset) {
      const resetDay = Math.min(28, Math.max(1, Math.floor(Number(user.trafficResetDay) || 1)));
      const boundary = billingMonthlyBoundary(now, resetDay);
      if (!await db.resetUserTrafficForCycle(user.id, boundary, now)) continue;
      const recovery = await db.recoverUserForwardAccessIfEligible(user.id);
      if (recovery.restored) {
        await refreshUserRuleAgents(user.id, "traffic-reset-forward-restored");
      }
      console.log(`[Scheduler] Auto-reset traffic for user ${user.id} (${user.username})`);
    }
    if (usersToReset.length > 0) {
      console.log(`[Scheduler] Monthly traffic reset: ${usersToReset.length} user(s) reset`);
    }

    const resetAt = new Date();
    const hostsToReset = await db.getHostsForTrafficAutoReset(resetAt);
    let resetHostCount = 0;
    for (const host of hostsToReset as any[]) {
      const reset = await db.withDatabaseTransaction(async () => {
        if (!await db.claimHostTrafficAutoReset(Number(host.id), resetAt)) return false;
        await db.resetHostTraffic(Number(host.id));
        return true;
      }, { retryConflicts: true });
      if (!reset) continue;
      resetHostCount++;
      console.log(`[Scheduler] Auto-reset host traffic for host ${host.id} (${host.name})`);
    }
    if (resetHostCount > 0) {
      console.log(`[Scheduler] Monthly host traffic reset: ${resetHostCount} host(s) reset`);
    }

    const recharged = await db.rechargeSubscriptionTrafficCycles();
    if (recharged > 0) {
      console.log(`[Scheduler] Subscription traffic recharge: ${recharged} user(s) reset`);
    }

  } catch (error) {
    console.error("[Scheduler] Monthly traffic reset error:", error);
  }
}

async function runSubscriptionExpirationCheck() {
  try {
    const expired = await db.expireUserSubscriptions();
    if (expired > 0) {
      console.log(`[Scheduler] Subscription expiration check: ${expired} subscription(s) expired`);
    }
    // Only due subscriptions need a per-minute check. The hourly job also repairs missing schedules.
    await db.rechargeSubscriptionTrafficCycles({ dueOnly: true });
  } catch (error) {
    console.error("[Scheduler] Subscription expiration check error:", error);
  }
}

async function runExpirationCheck() {
  try {
    const expiredUsers = await db.getExpiredUsers();
    for (const user of expiredUsers) {
      await db.setUserForwardAccess(user.id, false, "expired");
      await refreshUserRuleAgents(user.id, "user-expired");
      console.log(`[Scheduler] User ${user.id} (${user.username}) expired, disabled all rules`);
    }
    if (expiredUsers.length > 0) {
      console.log(`[Scheduler] Expiration check: ${expiredUsers.length} user(s) expired`);
    }
  } catch (error) {
    console.error("[Scheduler] Expiration check error:", error);
  }
}

async function settleTimedOutTunnelTests(timedOutTests: TimedOutForwardTest[], defaultTimeoutSeconds: number) {
  const settledTunnelIds = new Set<number>();
  const settledBatchIds = new Set<string>();

  const settleTunnel = async (tunnelId: number, message: string, logSuffix: string, timeoutSeconds: number) => {
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || settledTunnelIds.has(tunnelId)) return;
    settledTunnelIds.add(tunnelId);
    await db.updateTunnelTestResult(tunnelId, { status: "failed", latencyMs: null, message });
    await db.insertTunnelLatencyStat({ tunnelId, latencyMs: null, isTimeout: true }, { message });
    appendPanelLog("warn", `[TunnelTest] tunnel=${tunnelId} timeout after ${timeoutSeconds}s ${logSuffix}`);
  };

  const settleTunnelAggregate = async (
    aggregate: NonNullable<ReturnType<typeof recordTunnelHopTestResult>>,
    message: string,
    logSuffix: string,
  ) => {
    const tunnelId = Number(aggregate.tunnelId);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || settledTunnelIds.has(tunnelId)) return;
    settledTunnelIds.add(tunnelId);
    if (aggregate.success) await db.updateTunnelRunningStatus(tunnelId, true);
    await db.updateTunnelTestResult(tunnelId, {
      status: aggregate.success ? "success" : "failed",
      latencyMs: aggregate.success ? aggregate.latencyMs : null,
      message,
    });
    await db.insertTunnelLatencyStat({
      tunnelId,
      latencyMs: aggregate.success ? aggregate.latencyMs : null,
      isTimeout: !aggregate.success,
    }, { message });
    appendPanelLog(
      aggregate.success ? "info" : "warn",
      `[TunnelTest] tunnel=${tunnelId} timeout aggregation success=${aggregate.success} ${logSuffix}`,
    );
  };

  for (const test of timedOutTests) {
    const timeoutSeconds = Number(test.timeoutSeconds) > 0
      ? Number(test.timeoutSeconds)
      : defaultTimeoutSeconds;
    const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
    if (!meta) continue;
    if (test.batchId && settledBatchIds.has(test.batchId)) continue;
    if (test.batchId?.startsWith("rt-")) {
      settledBatchIds.add(test.batchId);
      await settleRuleTunnelProbeBatch(test.batchId);
      continue;
    }
    if (test.batchId?.startsWith("tp-")) {
      settledBatchIds.add(test.batchId);
      await settleManualTunnelProbeBatch(test.batchId);
      continue;
    }
    if (test.batchId?.startsWith("fc-")) {
      settledBatchIds.add(test.batchId);
      await settleManualForwardChainBatch(test.batchId);
      continue;
    }

    if (meta.kind === "tunnel") {
      await settleTunnel(
        meta.tunnelId,
        `隧道链路自测超时：Agent 未在 ${timeoutSeconds} 秒内上报结果`,
        `test=${test.id} host=${test.hostId}`,
        timeoutSeconds,
      );
      continue;
    }

    if (meta.kind === "tunnel-hop") {
      const hopLabel = String((meta as any).hopLabel || "hop");
      const routeLabel = typeof (meta as any).routeLabel === "string" ? (meta as any).routeLabel : null;
      const groupKey = typeof (meta as any).groupKey === "string" ? (meta as any).groupKey : null;
      const groupLabel = typeof (meta as any).groupLabel === "string" ? (meta as any).groupLabel : null;
      const latencyMode = tunnelHopLatencyMode(meta as any);
      const modeText = tunnelHopModeText(latencyMode);
      const message = `${modeText.label}超时：${hopLabel} 未在 ${timeoutSeconds} 秒内上报结果`;
      const aggregate = recordTunnelHopTestResult(Number(test.id), {
        success: false,
        latencyMs: null,
        message,
        hopLabel,
        routeLabel,
        groupKey,
        groupLabel,
      }, {
        latencyMode,
        successPrefix: modeText.successPrefix,
        failurePrefix: modeText.failurePrefix,
        totalLabel: modeText.totalLabel,
      });
      if (aggregate) {
        const aggregateMessage = structuredLinkTestMessage({
          kind: modeText.kind,
          tunnelId: aggregate.tunnelId,
          message: aggregate.message,
          details: aggregate.details,
          totalLatencyMs: aggregate.latencyMs,
        });
        await settleTunnelAggregate(aggregate, aggregateMessage, `test=${test.id} aggregate=true`);
      } else {
        appendPanelLog("warn", `[TunnelTest] tunnel=${meta.tunnelId} branch timeout test=${test.id} host=${test.hostId} hop=${hopLabel}`);
      }
    }

    if (meta.kind === "forward-chain") {
      const hopLabel = String((meta as any).hopLabel || "hop");
      const routeLabel = typeof (meta as any).routeLabel === "string" ? (meta as any).routeLabel : null;
      const latencyMode = (meta as any).latencyMode === "multi-source-remaining-path"
        ? "multi-source-remaining-path"
        : (meta as any).latencyMode === "remaining-path" ? "remaining-path" : "sum";
      const message = `转发链逐跳测试超时：${hopLabel} 未在 ${timeoutSeconds} 秒内上报结果`;
      const aggregate = recordHopTestResult(Number(test.id), {
        success: false,
        latencyMs: null,
        message,
        hopLabel,
        routeLabel,
        method: normalizeLinkProbeMethod((meta as any).method),
      }, {
        successPrefix: "转发链逐跳测试成功",
        failurePrefix: "转发链逐跳测试失败",
        latencyMode,
      });
      if (aggregate) {
        const aggregateMessage = structuredLinkTestMessage({
          kind: "forward-chain-hop-summary",
          groupId: aggregate.ownerId,
          message: aggregate.message,
          details: aggregate.details,
          totalLatencyMs: aggregate.latencyMs,
        });
        await db.updateForwardTestResult(Number(test.id), {
          status: "failed",
          listenOk: false,
          targetReachable: false,
          forwardOk: false,
          latencyMs: null,
          message: aggregateMessage,
        });
        await db.insertForwardGroupLatencyStat({
          groupId: aggregate.ownerId,
          latencyMs: null,
          isTimeout: true,
        });
        appendPanelLog("warn", `[SelfTest] forward-chain group=${aggregate.ownerId} timeout aggregate=true test=${test.id}`);
      } else {
        appendPanelLog("warn", `[SelfTest] forward-chain group=${meta.groupId} timeout test=${test.id} host=${test.hostId} hop=${hopLabel}`);
      }
    }
  }
}

async function runSelfTestTimeoutSweep() {
  if (!selfTestSweepActivity.shouldSweep()) return;
  try {
    const timedOutTests = await db.timeoutStaleForwardTests(
      SELF_TEST_TIMEOUT_SECONDS,
      timeoutSecondsForForwardTest,
    );
    if (timedOutTests.length > 0) {
      await settleTimedOutTunnelTests(timedOutTests, SELF_TEST_TIMEOUT_SECONDS);
      for (const test of timedOutTests) {
        const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
        if (test.batchId?.startsWith("tp-") || test.batchId?.startsWith("fc-") || test.batchId?.startsWith("rt-")) continue;
        if (meta?.kind === "tunnel" || meta?.kind === "tunnel-hop") continue;
        if (!meta || meta.kind === "forward-via-tunnel") {
          await db.insertTcpingStat({
            ruleId: Number(test.ruleId),
            hostId: Number(test.hostId),
            latencyMs: null,
            isTimeout: true,
          });
          clearRuleLatencyQueryCaches();
        }
        const targetPart = meta?.kind === "forward-chain"
          ? ` group=${meta.groupId}`
          : meta && "tunnelId" in meta && typeof meta.tunnelId === "number"
            ? ` tunnel=${meta.tunnelId}`
            : "";
        const timeoutSeconds = Number(test.timeoutSeconds) > 0
          ? Number(test.timeoutSeconds)
          : SELF_TEST_TIMEOUT_SECONDS;
        appendPanelLog("warn", `[SelfTest] rule=${test.ruleId}${targetPart} host=${test.hostId} timeout after ${timeoutSeconds}s test=${test.id}`);
      }
      console.log(`[Scheduler] Self-test timeout sweep: ${timedOutTests.length} test(s) marked as timeout`);
    }
    await recoverManualTunnelProbeBatches();
    await recoverManualForwardChainBatches();
    await recoverRuleTunnelProbeBatches();
  } catch (error) {
    console.error("[Scheduler] Self-test timeout sweep error:", error);
  }
}

async function recoverPendingSelfTestSweep() {
  try {
    await recoverManualTunnelProbeBatches();
    await recoverManualForwardChainBatches();
    await recoverRuleTunnelProbeBatches();
    if (await db.hasActiveForwardTests()) selfTestSweepActivity.markActive();
  } catch (error) {
    console.error("[Scheduler] Self-test recovery check error:", error);
    selfTestSweepActivity.markActive();
  }
}

async function runTcpingCleanup() {
  await runHistoryMaintenance([
    ["host-metrics", () => db.cleanOldHostMetrics(72)],
    ["traffic-stats", () => db.cleanOldTrafficStats(72)],
    ["traffic-buckets", () => db.cleanOldTrafficStatBuckets(72)],
    ["tcping", () => db.cleanOldTcpingStats(LATENCY_HISTORY_HOURS)],
    ["tunnel-latency", () => db.cleanOldTunnelLatencyStats(LATENCY_HISTORY_HOURS)],
    ["forward-tests", () => db.cleanOldForwardTests(72)],
    ["forward-group-events", () => db.cleanOldForwardGroupEvents(72)],
    ["address-geo", cleanOldAddressGeoCache],
    ["operations", cleanOperationsHistory],
    ["operations-monitor", cleanMonitorHistory],
    ["probe-health", cleanProbeHealthHistory],
    ["reminder-markers", () => db.cleanOldReminderMarkers()],
  ], { shouldContinue: () => databaseHealth.snapshot().state !== "unavailable" });
}

function dayKey(prefix: string, userId: number) {
  return `${prefix}:${userId}:${billingCalendarDayKey(new Date())}`;
}

async function runEmailReminders() {
  try {
    await runEmailReminderSweep();
  } catch (error) {
    console.error("[Scheduler] Email reminder error:", error);
  }
}

async function runTelegramReminders() {
  try {
    const settings = await db.getAllSettings();
    const channel = notificationSettings(settings);
    if (!channel.active) return;

    const expiryReminder = channel.expiryReminder;
    const trafficReminder = channel.trafficReminder;
    const trafficReminderThreshold = channel.trafficReminderThreshold;
    const hostRows = await db.getHosts();
    const hostTrafficAlertHosts = (hostRows as any[]).filter((host) => !!host.telegramTrafficAlertEnabled && Number(host.trafficLimit || 0) > 0);
    const hostRenewalReminderHosts = (hostRows as any[]).filter((host) => !!host.telegramRenewalReminderEnabled && !!host.stoppedAt);
    if (!expiryReminder && !trafficReminder && hostTrafficAlertHosts.length === 0 && hostRenewalReminderHosts.length === 0) return;

    const users = await db.getUserTrafficSummaries();
    const usersById = new Map((users as any[]).map((user) => [Number(user.id), user]));
    const now = Date.now();

    for (const user of users as any[]) {
      if (user.accountEnabled === false) continue;
      if (!notificationRecipientId(user, channel.channel)) continue;

      if (expiryReminder && !user.autoRenewEnabled && user.expiresAt) {
        const expiresAt = new Date(user.expiresAt).getTime();
        const daysLeft = Math.ceil((expiresAt - now) / (24 * 60 * 60 * 1000));
        const key = dayKey(`telegramReminder:expiry:${daysLeft}`, user.id);
        if (daysLeft >= 0 && daysLeft <= 3 && !(await db.getSetting(key))) {
          await sendUserNotification(
            user,
            [
              "ForwardX 到期提醒",
              "",
              `你的套餐将在 ${daysLeft} 天后到期。`,
              `到期时间：${new Date(user.expiresAt).toLocaleDateString("zh-CN", { timeZone: BILLING_TIME_ZONE })}`,
              "请及时续费或联系管理员。",
            ].join("\n"),
          );
          await db.setSetting(key, "sent");
        }
      }

      if (trafficReminder && Number(user.trafficLimit || 0) > 0) {
        const used = Number(user.trafficUsed || 0);
        const limit = Number(user.trafficLimit || 0);
        const leftPercent = Math.max(0, Math.round(((limit - used) / limit) * 100));
        const key = dayKey("telegramReminder:traffic", user.id);
        if (leftPercent <= trafficReminderThreshold && !(await db.getSetting(key))) {
          await sendUserNotification(
            user,
            [
              "ForwardX 流量提醒",
              "",
              `你的流量剩余约 ${leftPercent}%。`,
              `已用：${formatBytesLocal(used)}`,
              `总量：${formatBytesLocal(limit)}`,
              "请及时续费或联系管理员。",
            ].join("\n"),
          );
          await db.setSetting(key, "sent");
        }
      }
    }

    if (hostTrafficAlertHosts.length > 0) {
      const hostIds = hostTrafficAlertHosts.map((host) => Number(host.id)).filter((id) => Number.isInteger(id) && id > 0);
      const hostTrafficRows = await db.getHostTrafficSummary(hostIds);
      const trafficByHostId = new Map((hostTrafficRows as any[]).map((traffic) => [Number(traffic.hostId), traffic]));

      for (const host of hostTrafficAlertHosts as any[]) {
        const owner = usersById.get(Number(host.userId));
        if (owner?.accountEnabled === false) continue;
        if (!notificationRecipientId(owner, channel.channel)) continue;

        const limit = Number(host.trafficLimit || 0);
        const traffic = trafficByHostId.get(Number(host.id));
        const used = hostTrafficUsageBytes(traffic, host.trafficMeasureMode);
        const leftPercent = Math.max(0, Math.round(((limit - used) / limit) * 100));
        const hostTrafficReminderThreshold = Math.min(99, Math.max(1, Math.floor(Number(host.trafficAlertThresholdPercent || 20))));
        const key = dayKey(`telegramReminder:hostTraffic:${host.id}`, owner.id);
        if (leftPercent <= hostTrafficReminderThreshold && !(await db.getSetting(key))) {
          await sendUserNotification(
            owner,
            [
              "ForwardX 主机流量提醒",
              "",
              `主机：${escapeHtmlLocal(host.name || `#${host.id}`)}`,
              `剩余约 ${leftPercent}%`,
              `已用：${formatBytesLocal(used)}`,
              `总量：${formatBytesLocal(limit)}`,
              `计算方式：${hostTrafficMeasureModeLabel(host.trafficMeasureMode)}`,
            ].join("\n"),
          );
          await db.setSetting(key, "sent");
        }
      }
    }

    for (const host of hostRenewalReminderHosts as any[]) {
      const owner = usersById.get(Number(host.userId));
      if (owner?.accountEnabled === false) continue;
      if (!notificationRecipientId(owner, channel.channel)) continue;
      const stoppedAt = new Date(host.stoppedAt).getTime();
      if (!Number.isFinite(stoppedAt)) continue;
      const daysLeft = Math.ceil((stoppedAt - now) / (24 * 60 * 60 * 1000));
      const reminderDays = Math.min(365, Math.max(1, Math.floor(Number(host.renewalReminderDays || 3))));
      if (daysLeft < 0 || daysLeft > reminderDays) continue;
      // Include the expiry timestamp so a cycle extension can send the same
      // configured reminder again for the new billing period.
      const expiryKey = Math.floor(stoppedAt / 1000);
      const key = dayKey(`telegramReminder:hostRenewal:${host.id}:${expiryKey}:${daysLeft}`, owner.id);
      if (await db.getSetting(key)) continue;
      await sendUserNotification(
        owner,
        [
          "ForwardX 主机续费提醒",
          "",
          `主机：${escapeHtmlLocal(host.name || `#${host.id}`)}`,
          `剩余：${daysLeft} 天`,
          `到期时间：${new Date(host.stoppedAt).toLocaleDateString("zh-CN", { timeZone: BILLING_TIME_ZONE })}`,
          "请及时续费或联系管理员。",
        ].join("\n"),
      );
      await db.setSetting(key, "sent");
    }
  } catch (error) {
    console.error("[Scheduler] Notification reminder error:", error);
  }
}

async function runForwardGroupFailover() {
  try {
    await db.runForwardGroupFailoverSweep();
  } catch (error) {
    console.error("[Scheduler] Forward group failover error:", error);
  }
}

async function runHostDdnsReconcile() {
  try {
    const queued = await reconcileHostDdnsRecords();
    if (queued > 0) console.log(`[Scheduler] Host DDNS reconcile queued ${queued} update(s)`);
  } catch (error) {
    console.error("[Scheduler] Host DDNS reconcile error:", error);
  }
}

async function runHostStatusSweep() {
  try {
    if (hostStatusPrimePromise) await hostStatusPrimePromise;
    await sweepOfflineHostsAndNotify();
    await checkpointHostAvailability();
  } catch (error) {
    console.error("[Scheduler] Host status sweep error:", error);
  }
}

async function runHostBillingCycleExtension() {
  try {
    const extendedHosts = await db.extendDueHostBillingPeriods();
    if (extendedHosts > 0) {
      console.log(`[Scheduler] Host billing cycle extension: ${extendedHosts} host(s) advanced`);
    }
  } catch (error) {
    console.error("[Scheduler] Host billing cycle extension error:", error);
  }
}

const FORWARD_GROUP_LIVENESS_PRIME_RETRY_MS = [0, 1_000, 3_000, 7_000, 15_000] as const;

async function primeForwardGroupLivenessWithRetry() {
  for (let attempt = 0; attempt < FORWARD_GROUP_LIVENESS_PRIME_RETRY_MS.length; attempt += 1) {
    const delayMs = FORWARD_GROUP_LIVENESS_PRIME_RETRY_MS[attempt];
    if (delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
      });
    }
    try {
      await db.primeForwardGroupHostLivenessDeadlines();
      return;
    } catch (error) {
      const finalAttempt = attempt === FORWARD_GROUP_LIVENESS_PRIME_RETRY_MS.length - 1;
      console.warn(
        `[ForwardGroup] Liveness deadline prime failed attempt=${attempt + 1}/${FORWARD_GROUP_LIVENESS_PRIME_RETRY_MS.length}${finalAttempt ? " giving-up=true" : ""}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function hostTrafficUsageBytes(traffic: any, mode: unknown) {
  const bytesIn = Number(traffic?.bytesIn || 0);
  const bytesOut = Number(traffic?.bytesOut || 0);
  if (mode === "outbound") return bytesOut;
  if (mode === "max") return Math.max(bytesIn, bytesOut);
  return bytesIn + bytesOut;
}

function hostTrafficMeasureModeLabel(mode: unknown) {
  if (mode === "outbound") return "仅出向";
  if (mode === "max") return "取最大值";
  return "双向";
}

function escapeHtmlLocal(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatBytesLocal(bytes: number) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${parseFloat((bytes / 1024 ** index).toFixed(index === 0 ? 0 : 2))} ${units[index]}`;
}

export function startScheduler() {
  const createNonOverlappingScheduledTask: typeof createScheduledTask = (name, task, options = {}) => createScheduledTask(name, task, {
    ...options,
    shouldRun: () => databaseHealth.snapshot().state !== "unavailable",
  });
  hostStatusPrimePromise = primeHostStatusNotifier().then(() => checkpointHostAvailability()).catch((error) => {
    console.warn(`[HostAvailability] Initial observation failed: ${error instanceof Error ? error.message : String(error)}`);
  }).finally(() => {
    hostStatusPrimePromise = null;
  });
  void primeForwardGroupLivenessWithRetry();

  const monthlyTrafficReset = createNonOverlappingScheduledTask("monthly traffic reset", async () => {
    await runMonthlyTrafficReset();
  });
  const subscriptionExpirationCheck = createNonOverlappingScheduledTask("subscription expiration and auto-renewal", async () => {
    if (await needsCommerceMaintenance()) await runSubscriptionExpirationCheck();
  });
  const expirationCheck = createNonOverlappingScheduledTask("account expiration", async () => {
    await runExpirationCheck();
  });
  const hostBillingCycleCheck = createNonOverlappingScheduledTask("host billing cycle extension", async () => {
    await runHostBillingCycleExtension();
  });
  const selfTestTimeoutSweep = createNonOverlappingScheduledTask("self-test timeout sweep", async () => {
    await runSelfTestTimeoutSweep();
  });
  const probeHistoryCleanup = createNonOverlappingScheduledTask("probe history cleanup", async () => {
    const settings = await readProbeHistorySettings();
    const retainHours = settings.retentionDays * 24;
    await runHistoryMaintenance([
      ["host-probe-services", () => db.cleanOldHostProbeServiceStats(retainHours)],
      ["host-availability", () => cleanOldHostAvailability(retainHours)],
      ["host-probe-archive", () => archiveProbeHistory(settings)],
    ], { shouldContinue: () => databaseHealth.snapshot().state !== "unavailable" });
  }, { slowTaskMs: 10_000 });
  const historyCleanup = createNonOverlappingScheduledTask("history cleanup", async () => {
    await runTcpingCleanup();
  }, { slowTaskMs: 15_000 });
  const forwardingMaintenance = createNonOverlappingScheduledTask("forward-group and DDNS maintenance", async () => {
    await runForwardGroupFailover();
    await runHostDdnsReconcile();
  });
  const ipSwitchObservation = createNonOverlappingScheduledTask("IP change observation and runtime sync", reconcileIpSwitchAddresses);
  const portEntryMaintenance = createNonOverlappingScheduledTask("port entry-group reconciliation", async () => {
    await db.reconcilePortEntryGroups();
  });
  const hostStatusSweep = createNonOverlappingScheduledTask("host status sweep", async () => {
    await runHostStatusSweep();
    await db.clearStaleHostAgentUpgradeRequests();
  });
  const ruleLimitSweep = createNonOverlappingScheduledTask("rule quota and expiration", async () => {
    await reconcileRuleLimits();
  });
  const dynamicRateLimitSweep = createNonOverlappingScheduledTask("dynamic rate limits", async () => {
    await reconcileDynamicRateLimits();
  });
  const reminderSweep = createNonOverlappingScheduledTask("email and bot reminders", async () => {
    await runEmailReminders();
    if (await appEnabled("messaging")) await runTelegramReminders();
  }, { slowTaskMs: 15_000 });
  const databasePoolSizing = createNonOverlappingScheduledTask("database pool sizing", async () => {
    await db.refreshDatabasePoolSettings();
  });
  const paymentMaintenance = createNonOverlappingScheduledTask("payment order maintenance", async () => {
    if (!await needsCommerceMaintenance()) return;
    await expireStalePendingOrders();
    await reconcilePendingPaymentOrders();
    await recoverStaleProcessingPaymentOrders();
    await settleAffiliateCommissions();
  });
  const operationsDailyReport = createNonOverlappingScheduledTask("operations daily report", async () => { if (await appEnabled("operations")) await runAppTask("operations"); }, { slowTaskMs: 15_000 });
  const announcementPublishing = createNonOverlappingScheduledTask("announcement publishing", async () => { if (await appEnabled("announcements")) await runAppTask("announcements"); });

  const repeatAfter = (task: () => Promise<boolean>, intervalMs: number, delayMs: number) => {
    const startTimer = setTimeout(() => {
      void task();
      const intervalTimer = setInterval(() => { void task(); }, intervalMs);
      intervalTimer.unref?.();
    }, delayMs);
    startTimer.unref?.();
  };

  const runAtBillingMidnight = (task: () => Promise<boolean>) => {
    const scheduleNext = () => {
      const now = Date.now();
      const nextMidnight = billingStartOfCalendarDay(now).getTime() + 24 * 60 * 60 * 1000 + 1_000;
      const timer = setTimeout(async () => {
        await task();
        scheduleNext();
      }, Math.max(1_000, nextMidnight - now));
      timer.unref?.();
    };
    scheduleNext();
  };

  repeatAfter(hostStatusSweep, 30 * 1000, 5_000);
  repeatAfter(announcementPublishing, 5_000, 1_000);
  repeatAfter(ruleLimitSweep, 30_000, 7_000);
  repeatAfter(dynamicRateLimitSweep, 15_000, 12_000);
  startSelfTestSweepTimer(async () => { await selfTestTimeoutSweep(); });
  void recoverPendingSelfTestSweep();
  // Agent probe reports and host state transitions trigger failover work.
  // This sweep is only a recovery path for missed events or a panel restart.
  // Let the liveness prime's startup grace accept a live Agent presence before
  // the broad recovery sweep evaluates persisted heartbeat timestamps.
  repeatAfter(forwardingMaintenance, 5 * 60 * 1000, 20_000);
  repeatAfter(ipSwitchObservation, 30_000, 22_000);
  repeatAfter(portEntryMaintenance, 60_000, 25_000);
  // Renewals are processed just before their expiry boundary. A minute cadence
  // gives the wallet charge and entitlement update time to settle before the
  // account-level expiration sweep.
  repeatAfter(subscriptionExpirationCheck, 60 * 1000, 16_000);
  repeatAfter(expirationCheck, 60 * 60 * 1000, 16_000);
  // Keep host expiry dates responsive without changing the account-expiration
  // scan cadence or creating a timer per host.
  repeatAfter(hostBillingCycleCheck, 5 * 60 * 1000, 18_000);
  repeatAfter(monthlyTrafficReset, 60 * 60 * 1000, 20_000);
  runAtBillingMidnight(monthlyTrafficReset);
  repeatAfter(databasePoolSizing, 5 * 60 * 1000, 25_000);
  repeatAfter(paymentMaintenance, 60 * 1000, 35_000);
  repeatAfter(operationsDailyReport, 60_000, 40_000);
  repeatAfter(reminderSweep, 6 * 60 * 60 * 1000, 30_000);
  // Remote version/announcement checks are visit-triggered, not scheduled.
  // Short, paced passes catch up old backlogs without a single hourly burst.
  repeatAfter(historyCleanup, 5 * 60_000, 2 * 60_000);
  // Spread a retention change or first archive across small, staggered passes.
  repeatAfter(probeHistoryCleanup, 60_000, 90_000);

  console.log("[Scheduler] Scheduled tasks started with overlap guards and staggered startup");
}
