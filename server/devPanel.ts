import { eq } from "drizzle-orm";
import { users } from "../drizzle/schema";
import { MIGRATION_TABLES } from "./dbSchema";
import { executeRaw, getDb, insertAndGetId, nowDate, queryRaw, quoteDbIdentifier, withDatabaseTransaction } from "./dbRuntime";
import { getSetting, setSetting, setSettings } from "./repositories/settingsRepository";
import { getUserByUsername } from "./repositories/userRepository";
import { hashPassword } from "./password";
import { builtinAvatarForSeed } from "../shared/avatar";
import { syncForwardGroupRules } from "./repositories/forwardGroupRepository";
import { getTunnelById, reconcileForwardRuleTunnelExits } from "./repositories/tunnelRepository";
import { AGENT_VERSION } from "../shared/versions";
import { operationsDay } from "../shared/operations";
import { seedDevHistoryTrend } from "./devHistoryTrend";
import { seedDevStreamUnlockResults } from "./devStreamUnlock";

export const DEV_PANEL_FLAG = "FORWARDX_DEV_PANEL";
export const DEV_ADMIN_USERNAME = "dev.admin@forwardx.local";
export const DEV_ADMIN_PASSWORD = "forwardx-dev";

type DevUsers = {
  adminId: number;
  activeUserId: number;
  pausedUserId: number;
  expiredUserId: number;
};

type DevResources = {
  tunnels: {
    primaryTunnelId: number;
    multiEntryMultiExitTunnelId: number;
    sgUsWssTunnelId: number;
    relayTcpTunnelId: number;
    reverseTunnelId: number;
  };
  groups: {
    entryGroupId: number;
    exitGroupId: number;
    portForwardGroupId: number;
    failoverGroupId: number;
    chainGroupId: number;
    apiFailoverGroupId: number;
    mediaFailoverGroupId: number;
    apiChainGroupId: number;
    longChainGroupId: number;
  };
};

type DevRules = {
  allRuleIds: number[];
  adminRuleIds: number[];
  userRuleIds: {
    activeUserRuleId: number;
    pausedUserRuleId: number;
    expiredUserRuleId: number;
  };
};

type DevCatalog = {
  starterPlanId: number;
  proPlanId: number;
  addonIds: {
    burstAddonId: number;
    monthlyAddonId: number;
  };
  announcementIds: {
    normalAnnouncementId: number;
    popupAnnouncementId: number;
  };
};

type DevPlanSnapshot = {
  name: string;
  portCount: number;
  trafficLimit: number;
  rateLimitMbps: number;
  maxRules: number;
  maxConnections: number;
  maxIPs: number;
  hostIds?: number[];
  tunnelIds?: number[];
  forwardGroupIds?: number[];
};

export function isDevPanelMode() {
  if (process.env.NODE_ENV === "production") return false;
  return process.env[DEV_PANEL_FLAG] === "1" || process.env[DEV_PANEL_FLAG] === "true";
}

function daysFromNow(days: number) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60 * 1000);
}

function buildPlanSnapshot(plan: DevPlanSnapshot) {
  return JSON.stringify({
    name: plan.name,
    portCount: plan.portCount,
    trafficLimit: plan.trafficLimit,
    rateLimitMbps: plan.rateLimitMbps,
    maxRules: plan.maxRules,
    maxConnections: plan.maxConnections,
    maxIPs: plan.maxIPs,
    hostIds: plan.hostIds || [],
    tunnelIds: plan.tunnelIds || [],
    forwardGroupIds: plan.forwardGroupIds || [],
  });
}

async function clearDevData() {
  const preserved = new Set(["users", "system_settings"]);
  await executeRaw("DELETE FROM rule_task_receipts");
  for (const table of [...MIGRATION_TABLES].reverse()) {
    if (preserved.has(table)) continue;
    await executeRaw(`DELETE FROM ${quoteDbIdentifier(table)}`);
  }
  await executeRaw(
    `DELETE FROM ${quoteDbIdentifier("users")} WHERE ${quoteDbIdentifier("username")} <> ?`,
    [DEV_ADMIN_USERNAME],
  );
}

async function ensureDevAdmin() {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const existing = await getUserByUsername(DEV_ADMIN_USERNAME);
  const patch = {
    username: DEV_ADMIN_USERNAME,
    password: hashPassword(DEV_ADMIN_PASSWORD),
    name: "Local Dev Admin",
    email: DEV_ADMIN_USERNAME,
    emailVerified: true,
    role: "admin",
    accountEnabled: true,
    canAddRules: true,
    allowForwardXTunnel: true,
    manualCanAddRules: true,
    manualAllowForwardXTunnel: true,
    maxRules: 0,
    maxPorts: 0,
    maxConnections: 0,
    maxIPs: 0,
    manualMaxRules: 0,
    manualMaxPorts: 0,
    manualMaxConnections: 0,
    manualMaxIPs: 0,
    trafficLimit: 0,
    balanceCents: 100_000,
    updatedAt: nowDate(),
  };
  if (existing) {
    await db.update(users).set(patch).where(eq(users.id, existing.id));
    return existing.id;
  }

  return insertAndGetId("users", {
    ...patch,
    avatar: builtinAvatarForSeed("forwardx-dev-admin"),
    createdAt: nowDate(),
    lastSignedIn: nowDate(),
  });
}

async function seedUsers(adminId: number): Promise<DevUsers> {
  const rows = [
    {
      username: "edge.user@forwardx.local",
      password: "forwardx-edge",
      name: "Edge User",
      email: "edge.user@forwardx.local",
      role: "user",
      accountEnabled: true,
      canAddRules: true,
      allowForwardXTunnel: true,
      manualCanAddRules: true,
      manualAllowForwardXTunnel: true,
      maxRules: 12,
      maxPorts: 24,
      maxConnections: 4000,
      maxIPs: 24,
      manualMaxRules: 12,
      manualMaxPorts: 24,
      manualMaxConnections: 4000,
      manualMaxIPs: 24,
      trafficLimit: Math.round(420 * 1024 ** 3),
      trafficUsed: Math.round(188 * 1024 ** 3),
      manualTrafficLimit: Math.round(420 * 1024 ** 3),
      balanceCents: 12_800,
      expiresAt: daysFromNow(18),
      manualExpiresAt: daysFromNow(18),
      trafficAutoReset: true,
      trafficResetDay: 1,
      lastTrafficReset: daysFromNow(-6),
      lastSignedIn: minutesAgo(6),
    },
    {
      username: "billing.pause@forwardx.local",
      password: "forwardx-billing",
      name: "Billing Pause",
      email: "billing.pause@forwardx.local",
      role: "user",
      accountEnabled: true,
      canAddRules: false,
      allowForwardXTunnel: false,
      manualCanAddRules: true,
      manualAllowForwardXTunnel: true,
      forwardAccessPauseReason: "traffic_billing_balance",
      maxRules: 8,
      maxPorts: 16,
      maxConnections: 1500,
      maxIPs: 8,
      manualMaxRules: 8,
      manualMaxPorts: 16,
      manualMaxConnections: 1500,
      manualMaxIPs: 8,
      trafficLimit: Math.round(160 * 1024 ** 3),
      trafficUsed: Math.round(149 * 1024 ** 3),
      manualTrafficLimit: Math.round(160 * 1024 ** 3),
      balanceCents: 0,
      expiresAt: daysFromNow(40),
      manualExpiresAt: daysFromNow(40),
      trafficAutoReset: true,
      trafficResetDay: 8,
      lastTrafficReset: daysFromNow(-8),
      lastSignedIn: minutesAgo(90),
    },
    {
      username: "expired.user@forwardx.local",
      password: "forwardx-expired",
      name: "Expired User",
      email: "expired.user@forwardx.local",
      role: "user",
      accountEnabled: true,
      canAddRules: false,
      allowForwardXTunnel: false,
      manualCanAddRules: false,
      manualAllowForwardXTunnel: false,
      forwardAccessPauseReason: "expired",
      maxRules: 4,
      maxPorts: 8,
      maxConnections: 500,
      maxIPs: 4,
      manualMaxRules: 4,
      manualMaxPorts: 8,
      manualMaxConnections: 500,
      manualMaxIPs: 4,
      trafficLimit: Math.round(80 * 1024 ** 3),
      trafficUsed: Math.round(82 * 1024 ** 3),
      manualTrafficLimit: Math.round(80 * 1024 ** 3),
      balanceCents: 5_000,
      expiresAt: daysFromNow(-5),
      manualExpiresAt: daysFromNow(-5),
      trafficAutoReset: false,
      trafficResetDay: 1,
      lastTrafficReset: daysFromNow(-38),
      lastSignedIn: daysFromNow(-11),
    },
  ] as const;

  const ids: number[] = [];
  for (const [index, row] of rows.entries()) {
    ids.push(await insertAndGetId("users", {
      ...row,
      password: hashPassword(row.password),
      emailVerified: true,
      emailVerifiedAt: daysFromNow(-60),
      avatar: builtinAvatarForSeed(`dev-user-${row.username}`),
      createdAt: daysFromNow(-120 + index * 16),
      updatedAt: nowDate(),
    }));
  }

  return {
    adminId,
    activeUserId: ids[0],
    pausedUserId: ids[1],
    expiredUserId: ids[2],
  };
}

/** Backfill only missing addresses on known demo hosts; preserve local edits. */
async function seedDevHostIpv6Entries() {
  if (!isDevPanelMode()) return;
  const admin = await getUserByUsername(DEV_ADMIN_USERNAME);
  if (!admin) return;
  const entries = [
    ["HK entry 01", "2001:db8:21::10"],
  ];
  for (const [name, ipv6] of entries) {
    await executeRaw(
      `UPDATE hosts SET ipv6 = ? WHERE ${quoteDbIdentifier("userId")} = ? AND name = ? AND TRIM(COALESCE(ipv6, '')) = ''`,
      [ipv6, admin.id, name],
    );
  }
}

async function seedHosts(adminId: number) {
  const common = {
    userId: adminId,
    trafficMeasureMode: "both",
    telegramTrafficAlertEnabled: true,
    trafficAlertThresholdPercent: 80,
    telegramRenewalReminderEnabled: true,
    renewalReminderDays: 3,
    trafficAutoReset: true,
    trafficResetDay: 1,
  };
  const now = nowDate();
  const hostRows = [
    {
      name: "HK entry 01",
      hostType: "master",
      ip: "192.0.2.21",
      ipv4: "192.0.2.21",
      entryIp: "hk-entry.dev.forwardx.local",
      tunnelEntryIp: "10.10.1.10",
      osInfo: "Ubuntu 24.04 LTS",
      cpuInfo: "Intel Xeon Gold 6148",
      memoryTotal: 8 * 1024 ** 3,
      agentVersion: AGENT_VERSION,
      isOnline: true,
      lastHeartbeat: now,
      purchasedAt: daysFromNow(-28),
      stoppedAt: daysFromNow(58),
      trafficLimit: Math.round(720 * 1024 ** 3),
      portRangeStart: 10000,
      portRangeEnd: 29999,
      ddnsEnabled: true,
      ddnsDomain: "hk-entry.dev.forwardx.local",
      ddnsRecordType: "A",
      ddnsIpVersion: "ipv4",
      lastDdnsValue: "192.0.2.21",
      lastDdnsAt: minutesAgo(20),
      networkInterface: "eth0",
      geoCountryCode: "HK",
      geoCountryName: "Hong Kong",
      geoRegion: "Central",
      geoEmoji: "HK",
      geoLatitudeMicro: 22319000,
      geoLongitudeMicro: 114169000,
      geoUpdatedAt: minutesAgo(15),
      sortOrder: 1,
      ...common,
    },
    {
      name: "JP exit 02",
      ip: "2001:db8:10::41d",
      ipv6: "2001:db8:10::41d",
      entryIp: "jp-exit.dev.forwardx.local",
      tunnelEntryIp: "fd00:10:10::20",
      osInfo: "Debian 12",
      cpuInfo: "AMD EPYC 7763",
      memoryTotal: 16 * 1024 ** 3,
      agentVersion: AGENT_VERSION,
      isOnline: true,
      lastHeartbeat: now,
      purchasedAt: daysFromNow(-90),
      stoppedAt: daysFromNow(120),
      trafficLimit: Math.round(1.4 * 1024 ** 4),
      portRangeStart: 10000,
      portRangeEnd: 29999,
      portAllowlist: "32000,33000",
      ddnsEnabled: true,
      ddnsDomain: "jp-exit.dev.forwardx.local",
      ddnsRecordType: "AAAA",
      ddnsIpVersion: "ipv6",
      lastDdnsValue: "2001:db8:10::41d",
      lastDdnsAt: minutesAgo(25),
      networkInterface: "ens18",
      geoCountryCode: "JP",
      geoCountryName: "Japan",
      geoRegion: "Tokyo",
      geoEmoji: "JP",
      geoLatitudeMicro: 35676000,
      geoLongitudeMicro: 139650000,
      geoUpdatedAt: minutesAgo(25),
      sortOrder: 2,
      ...common,
    },
    {
      name: "SG relay 03",
      ip: "198.51.100.16",
      ipv4: "198.51.100.16",
      entryIp: "sg-relay.dev.forwardx.local",
      tunnelEntryIp: "10.10.3.10",
      osInfo: "AlmaLinux 9",
      cpuInfo: "Ampere Altra",
      memoryTotal: 12 * 1024 ** 3,
      agentVersion: AGENT_VERSION,
      agentUpgradeRequested: true,
      agentUpgradeTargetVersion: "2.2.129",
      agentUpgradeReleaseVersion: "2.3.219",
      agentUpgradeRequestedAt: minutesAgo(2),
      isOnline: true,
      lastHeartbeat: now,
      purchasedAt: daysFromNow(-12),
      stoppedAt: daysFromNow(90),
      trafficLimit: Math.round(860 * 1024 ** 3),
      ddnsEnabled: true,
      ddnsDomain: "sg-relay.dev.forwardx.local",
      ddnsRecordType: "A",
      ddnsIpVersion: "ipv4",
      lastDdnsValue: "198.51.100.16",
      lastDdnsAt: minutesAgo(35),
      networkInterface: "eth0",
      geoCountryCode: "SG",
      geoCountryName: "Singapore",
      geoRegion: "Singapore",
      geoEmoji: "SG",
      geoLatitudeMicro: 1290000,
      geoLongitudeMicro: 103850000,
      geoUpdatedAt: minutesAgo(30),
      sortOrder: 3,
      ...common,
    },
    {
      name: "US backup 04",
      ip: "203.0.113.18",
      ipv4: "203.0.113.18",
      entryIp: "us-backup.dev.forwardx.local",
      osInfo: "Rocky Linux 9",
      cpuInfo: "Intel Xeon E5",
      memoryTotal: 6 * 1024 ** 3,
      agentVersion: "2.2.124",
      agentUpgradeRequested: true,
      agentUpgradeTargetVersion: "2.2.129",
      agentUpgradeReleaseVersion: "2.3.219",
      agentUpgradeRequestedAt: minutesAgo(20),
      isOnline: false,
      lastHeartbeat: minutesAgo(18),
      purchasedAt: daysFromNow(-180),
      stoppedAt: daysFromNow(-1),
      trafficLimit: 0,
      portRangeStart: 10000,
      portRangeEnd: 39999,
      ddnsEnabled: false,
      networkInterface: "eth1",
      geoCountryCode: "US",
      geoCountryName: "United States",
      geoRegion: "Los Angeles",
      geoEmoji: "US",
      geoLatitudeMicro: 34052000,
      geoLongitudeMicro: -118244000,
      geoUpdatedAt: minutesAgo(50),
      sortOrder: 4,
      ...common,
    },
  ];

  const ids: number[] = [];
  for (const host of hostRows) {
    ids.push(await insertAndGetId("hosts", { ...host, createdAt: nowDate(), updatedAt: nowDate() }));
  }
  return ids;
}

async function seedAgentTokens(adminId: number, hostIds: number[]) {
  const tokens = [
    { token: "dev-token-hk-entry-01", hostId: hostIds[0], description: "Bound to HK entry host", isUsed: true },
    { token: "dev-token-jp-exit-02", hostId: hostIds[1], description: "Bound to JP exit host", isUsed: true },
    { token: "dev-token-sg-relay-03", hostId: hostIds[2], description: "Bound to SG relay host", isUsed: true },
    { token: "dev-token-us-backup-04", hostId: hostIds[3], description: "Bound to US backup host", isUsed: true },
    { token: "dev-token-spare-standby", hostId: null, description: "Unused standby install token", isUsed: false },
  ];

  for (const item of tokens) {
    await insertAndGetId("agent_tokens", {
      token: item.token,
      hostId: item.hostId,
      description: item.description,
      isUsed: item.isUsed,
      userId: adminId,
      createdAt: nowDate(),
    });
    if (item.hostId) {
      await executeRaw(
        `UPDATE ${quoteDbIdentifier("hosts")}
            SET ${quoteDbIdentifier("agentToken")} = ?, ${quoteDbIdentifier("updatedAt")} = ?
          WHERE ${quoteDbIdentifier("id")} = ?`,
        [item.token, nowDate(), item.hostId],
      );
    }
  }
}

async function seedHostMetrics(hostIds: number[]) {
  const metricRows = [
    { cpuUsage: 18, memoryUsage: 42, memoryUsed: 3.4 * 1024 ** 3, swapUsage: 6, swapUsed: 180 * 1024 ** 2, swapTotal: 3 * 1024 ** 3, diskUsage: 36, diskUsed: 72 * 1024 ** 3, diskTotal: 200 * 1024 ** 3, uptime: 16 * 86400 + 5 * 3600, inSpeed: 8.42 * 1024 ** 2, outSpeed: 11.6 * 1024 ** 2 },
    { cpuUsage: 72, memoryUsage: 68, memoryUsed: 10.8 * 1024 ** 3, swapUsage: 18, swapUsed: 720 * 1024 ** 2, swapTotal: 4 * 1024 ** 3, diskUsage: 51, diskUsed: 122 * 1024 ** 3, diskTotal: 240 * 1024 ** 3, uptime: 42 * 86400 + 11 * 3600, inSpeed: 3.18 * 1024 ** 2, outSpeed: 24.9 * 1024 ** 2 },
    { cpuUsage: 34, memoryUsage: 56, memoryUsed: 6.8 * 1024 ** 3, swapUsage: 3, swapUsed: 96 * 1024 ** 2, swapTotal: 2 * 1024 ** 3, diskUsage: 29, diskUsed: 58 * 1024 ** 3, diskTotal: 200 * 1024 ** 3, uptime: 5 * 86400 + 4 * 3600, inSpeed: 912 * 1024, outSpeed: 1.74 * 1024 ** 2 },
    { cpuUsage: 0, memoryUsage: 0, memoryUsed: 0, swapUsage: 0, swapUsed: 0, swapTotal: 2 * 1024 ** 3, diskUsage: 47, diskUsed: 94 * 1024 ** 3, diskTotal: 200 * 1024 ** 3, uptime: 0, inSpeed: 0, outSpeed: 0 },
  ];
  const counters = [
    { bytesIn: 469.56 * 1024 ** 3, bytesOut: 471.24 * 1024 ** 3 },
    { bytesIn: 1.02 * 1024 ** 4, bytesOut: 1.14 * 1024 ** 4 },
    { bytesIn: 227.1 * 1024 ** 3, bytesOut: 248.8 * 1024 ** 3 },
    { bytesIn: 88.2 * 1024 ** 3, bytesOut: 96.3 * 1024 ** 3 },
  ];

  for (const [index, hostId] of hostIds.entries()) {
    const item = metricRows[index];
    const baseIn = (index + 5) * 1024 ** 4;
    const baseOut = (index + 6) * 1024 ** 4;
    await insertAndGetId("host_metrics", {
      hostId,
      cpuUsage: Math.max(0, item.cpuUsage - 3),
      memoryUsage: Math.max(0, item.memoryUsage - 2),
      memoryUsed: Math.max(0, Math.round(item.memoryUsed - 180 * 1024 ** 2)),
      swapUsage: item.swapUsage,
      swapUsed: Math.round(item.swapUsed),
      swapTotal: Math.round(item.swapTotal),
      networkIn: Math.round(baseIn),
      networkOut: Math.round(baseOut),
      diskUsage: item.diskUsage,
      diskUsed: Math.round(item.diskUsed),
      diskTotal: Math.round(item.diskTotal),
      uptime: Math.max(0, item.uptime - 60),
      recordedAt: minutesAgo(1),
    });
    await insertAndGetId("host_metrics", {
      hostId,
      cpuUsage: item.cpuUsage,
      memoryUsage: item.memoryUsage,
      memoryUsed: Math.round(item.memoryUsed),
      swapUsage: item.swapUsage,
      swapUsed: Math.round(item.swapUsed),
      swapTotal: Math.round(item.swapTotal),
      networkIn: Math.round(baseIn + item.inSpeed * 60),
      networkOut: Math.round(baseOut + item.outSpeed * 60),
      diskUsage: item.diskUsage,
      diskUsed: Math.round(item.diskUsed),
      diskTotal: Math.round(item.diskTotal),
      uptime: item.uptime,
      recordedAt: nowDate(),
    });
    await insertAndGetId("host_traffic_counters", {
      hostId,
      bytesIn: Math.round(counters[index].bytesIn),
      bytesOut: Math.round(counters[index].bytesOut),
      lastDeltaIn: Math.round((index + 1) * 1024 ** 2),
      lastDeltaOut: Math.round((index + 2) * 1024 ** 2),
      lastReportedAt: nowDate(),
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
  }
}

async function seedHostGroups(adminId: number, hostIds: number[]) {
  const groupRows = [
    { name: "Entry nodes", isEnabled: true, sortOrder: 1, hostIds: [hostIds[0], hostIds[1]] },
    { name: "Exit nodes", isEnabled: true, sortOrder: 2, hostIds: [hostIds[2], hostIds[3]] },
    { name: "Game relay pool", isEnabled: true, sortOrder: 3, hostIds: [hostIds[0], hostIds[2], hostIds[3]] },
    { name: "Disabled sample", isEnabled: false, sortOrder: 4, hostIds: [hostIds[1]] },
  ];
  for (const group of groupRows) {
    const id = await insertAndGetId("host_groups", {
      name: group.name,
      isEnabled: group.isEnabled,
      sortOrder: group.sortOrder,
      userId: adminId,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
    for (const [index, hostId] of group.hostIds.entries()) {
      await insertAndGetId("host_group_members", {
        groupId: id,
        hostId,
        sortOrder: index,
        createdAt: nowDate(),
      });
    }
  }
}

async function seedTunnelsAndGroups(adminId: number, hostIds: number[]): Promise<DevResources> {
  const primaryTunnelId = await insertAndGetId("tunnels", {
    userId: adminId,
    name: "HK -> JP TLS tunnel",
    entryHostId: hostIds[0],
    exitHostId: hostIds[1],
    mode: "tls",
    certDomain: "dev.forwardx.local",
    secret: "dev-secret",
    listenPort: 24001,
    rateLimitMbps: 300,
    portRangeStart: 24000,
    portRangeEnd: 24999,
    networkType: "public",
    connectHost: "jp-exit.dev.forwardx.local",
    isEnabled: true,
    isRunning: true,
    lastLatencyMs: 46,
    lastTestStatus: "success",
    lastTestMessage: "Primary dev tunnel healthy",
    lastTestAt: nowDate(),
    sortOrder: 0,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("tunnel_latency_stats", {
    tunnelId: primaryTunnelId,
    seriesKey: "total",
    seriesLabel: "Total latency",
    latencyMs: 46,
    isTimeout: false,
    recordedAt: nowDate(),
  });
  await insertAndGetId("tunnel_latency_stats", {
    tunnelId: primaryTunnelId,
    seriesKey: "entry-1",
    seriesLabel: "HK entry -> JP exit",
    latencyMs: 42,
    isTimeout: false,
    recordedAt: nowDate(),
  });

  const entryGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Asia entry group",
    remark: "Used to verify multi-entry failover and entry-domain UI.",
    groupType: "host",
    groupMode: "entry",
    forwardType: "iptables",
    domain: "entry.dev.forwardx.local",
    recordType: "A",
    sourcePort: 10001,
    protocol: "both",
    targetIp: "198.51.100.10",
    targetPort: 443,
    lastDdnsValue: "103.88.45.21, 8.219.73.16",
    lastStatus: "healthy",
    lastMessage: "HK entry active, SG entry standby",
    isEnabled: true,
    sortOrder: 0,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const entryPrimaryMemberId = await insertAndGetId("forward_group_members", {
    groupId: entryGroupId,
    memberType: "host",
    hostId: hostIds[0],
    priority: 1,
    isEnabled: true,
    healthStatus: "healthy",
    lastLatencyMs: 18,
    chinaHealthStatus: "healthy",
    chinaHealthLatencyMs: 32,
    lastCheckedAt: nowDate(),
    healthySince: minutesAgo(30),
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("forward_group_members", {
    groupId: entryGroupId,
    memberType: "host",
    hostId: hostIds[2],
    priority: 2,
    isEnabled: true,
    healthStatus: "healthy",
    lastLatencyMs: 34,
    chinaHealthStatus: "failed",
    chinaHealthLatencyMs: null,
    failureSince: minutesAgo(8),
    lastCheckedAt: nowDate(),
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });

  const failoverGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Game failover group",
    remark: "Auto-switch alert and health-check coverage for local dev.",
    groupType: "host",
    groupMode: "failover",
    failoverRuntimeInheritanceEnabled: true,
    entryGroupId,
    forwardType: "nginx_stream",
    sourcePort: 15566,
    protocol: "both",
    targetIp: "10.20.0.88",
    targetPort: 25565,
    chinaHealthCheckEnabled: true,
    chinaHealthCheckTarget: "www.189.cn:80",
    telegramSwitchNotifyEnabled: true,
    activeMemberId: null,
    lastStatus: "healthy",
    lastMessage: "HK path currently active",
    isEnabled: true,
    sortOrder: 0,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const activeFailoverMemberId = await insertAndGetId("forward_group_members", {
    groupId: failoverGroupId,
    memberType: "host",
    hostId: hostIds[0],
    priority: 1,
    isEnabled: true,
    healthStatus: "healthy",
    lastLatencyMs: 18,
    chinaHealthStatus: "healthy",
    chinaHealthLatencyMs: 32,
    lastCheckedAt: nowDate(),
    healthySince: minutesAgo(30),
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("forward_group_members", {
    groupId: failoverGroupId,
    memberType: "host",
    hostId: hostIds[2],
    priority: 2,
    isEnabled: true,
    healthStatus: "healthy",
    lastLatencyMs: 34,
    chinaHealthStatus: "failed",
    chinaHealthLatencyMs: null,
    failureSince: minutesAgo(8),
    lastCheckedAt: nowDate(),
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await executeRaw(
    `UPDATE ${quoteDbIdentifier("forward_groups")}
        SET ${quoteDbIdentifier("activeMemberId")} = ?
      WHERE ${quoteDbIdentifier("id")} = ?`,
    [activeFailoverMemberId, failoverGroupId],
  );
  await insertAndGetId("forward_group_events", {
    groupId: failoverGroupId,
    memberId: entryPrimaryMemberId,
    type: "auto_switch",
    message: "Recovered health-check path switched traffic back to HK entry.",
    createdAt: minutesAgo(12),
  });
  await insertAndGetId("forward_group_latency_stats", {
    groupId: failoverGroupId,
    latencyMs: 36,
    isTimeout: false,
    recordedAt: nowDate(),
  });

  const exitGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Multi-exit group",
    remark: "Multiple exits for tunnel load-balance and status UI.",
    groupType: "host",
    groupMode: "exit",
    forwardType: "nginx_stream",
    sourcePort: 24443,
    protocol: "both",
    targetIp: "10.30.0.44",
    targetPort: 443,
    lastStatus: "healthy",
    lastMessage: "Three exits available",
    isEnabled: true,
    sortOrder: 0,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const member of [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 42, priority: 1, status: "healthy" },
    { hostId: hostIds[2], connectHost: "10.10.3.10", latency: 63, priority: 2, status: "healthy" },
    { hostId: hostIds[3], connectHost: null, latency: null, priority: 3, status: "failed" },
  ]) {
    await insertAndGetId("forward_group_members", {
      groupId: exitGroupId,
      memberType: "host",
      hostId: member.hostId,
      connectHost: member.connectHost,
      priority: member.priority,
      isEnabled: true,
      healthStatus: member.status,
      lastLatencyMs: member.latency,
      chinaHealthStatus: member.status,
      chinaHealthLatencyMs: member.latency ? member.latency + 16 : null,
      failureSince: member.status === "failed" ? minutesAgo(18) : null,
      healthySince: member.status === "failed" ? null : minutesAgo(45),
      lastCheckedAt: nowDate(),
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
  }

  const chainGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Entry-group chain",
    remark: "Chain mode using the entry group as the front door.",
    groupType: "host",
    groupMode: "chain",
    entryGroupId,
    forwardType: "realm",
    sourcePort: 18080,
    protocol: "tcp",
    targetIp: "10.40.0.80",
    targetPort: 8080,
    lastStatus: "healthy",
    lastMessage: "Multi-entry chain ready",
    isEnabled: true,
    sortOrder: 0,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const member of [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", priority: 1 },
    { hostId: hostIds[3], connectHost: "172.86.92.18", priority: 2 },
  ]) {
    await insertAndGetId("forward_group_members", {
      groupId: chainGroupId,
      memberType: "host",
      hostId: member.hostId,
      connectHost: member.connectHost,
      priority: member.priority,
      isEnabled: true,
      healthStatus: "healthy",
      lastLatencyMs: 28 + member.priority * 11,
      chinaHealthStatus: "healthy",
      chinaHealthLatencyMs: 45 + member.priority * 12,
      healthySince: minutesAgo(50),
      lastCheckedAt: nowDate(),
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
  }

  const multiEntryMultiExitTunnelId = await insertAndGetId("tunnels", {
    userId: adminId,
    name: "Multi-entry / multi-exit TLS",
    entryGroupId,
    exitGroupId,
    entryHostId: hostIds[0],
    exitHostId: hostIds[1],
    mode: "tls",
    certDomain: "multi.dev.forwardx.local",
    secret: "dev-multi-secret",
    listenPort: 24443,
    rateLimitMbps: 800,
    portRangeStart: 24400,
    portRangeEnd: 24999,
    networkType: "private",
    connectHost: "fd00:10:10::20",
    loadBalanceEnabled: true,
    loadBalanceStrategy: "random",
    isEnabled: true,
    isRunning: true,
    lastLatencyMs: 68,
    lastTestStatus: "success",
    lastTestMessage: "Dev multi-entry/multi-exit probe succeeded",
    lastTestAt: nowDate(),
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("tunnel_hops", {
    tunnelId: multiEntryMultiExitTunnelId,
    seq: 0,
    hostId: hostIds[0],
    listenPort: 24443,
    connectHost: null,
  });
  await insertAndGetId("tunnel_hops", {
    tunnelId: multiEntryMultiExitTunnelId,
    seq: 1,
    hostId: hostIds[1],
    listenPort: 24443,
    connectHost: "fd00:10:10::20",
  });
  await insertAndGetId("tunnel_exit_nodes", {
    tunnelId: multiEntryMultiExitTunnelId,
    seq: 1,
    hostId: hostIds[2],
    listenPort: 24445,
    connectHost: "10.10.3.10",
    isEnabled: true,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("tunnel_exit_nodes", {
    tunnelId: multiEntryMultiExitTunnelId,
    seq: 2,
    hostId: hostIds[3],
    listenPort: 24446,
    connectHost: "172.86.92.18",
    isEnabled: true,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const [seriesKey, seriesLabel, latencyMs] of [
    ["total", "Total", 68],
    ["entry-hk", "HK entry -> JP exit", 42],
    ["entry-sg", "SG entry -> JP exit", 63],
    ["exit-jp", "Entry -> JP exit", 46],
    ["exit-sg", "Entry -> SG exit", 71],
    ["exit-us", "Entry -> US backup exit", 138],
  ] as const) {
    await insertAndGetId("tunnel_latency_stats", {
      tunnelId: multiEntryMultiExitTunnelId,
      seriesKey,
      seriesLabel,
      latencyMs,
      isTimeout: false,
      recordedAt: nowDate(),
    });
  }

  const sgUsWssTunnelId = await insertAndGetId("tunnels", {
    userId: adminId,
    name: "SG -> US WSS tunnel",
    entryHostId: hostIds[2],
    exitHostId: hostIds[3],
    mode: "wss",
    certDomain: "sg-us.dev.forwardx.local",
    secret: "dev-wss-secret",
    listenPort: 25001,
    rateLimitMbps: 120,
    trafficMultiplier: 150,
    portRangeStart: 25000,
    portRangeEnd: 25999,
    networkType: "public",
    connectHost: "172.86.92.18",
    proxyProtocolReceive: true,
    proxyProtocolSend: true,
    proxyProtocolVersion: 2,
    isEnabled: true,
    isRunning: false,
    lastLatencyMs: 156,
    lastTestStatus: "failed",
    lastTestMessage: "US backup node is offline in dev data",
    lastTestAt: nowDate(),
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("tunnel_latency_stats", {
    tunnelId: sgUsWssTunnelId,
    seriesKey: "total",
    seriesLabel: "Total",
    latencyMs: 156,
    isTimeout: true,
    recordedAt: nowDate(),
  });

  const relayTcpTunnelId = await insertAndGetId("tunnels", {
    userId: adminId,
    name: "HK -> SG -> JP TCP relay",
    entryHostId: hostIds[0],
    exitHostId: hostIds[1],
    mode: "tcp",
    secret: "dev-tcp-relay-secret",
    listenPort: 25101,
    rateLimitMbps: 500,
    trafficMultiplier: 85,
    portRangeStart: 25100,
    portRangeEnd: 25199,
    networkType: "private",
    connectHost: "fd00:10:10::20",
    tcpFastOpen: true,
    isEnabled: true,
    isRunning: true,
    lastLatencyMs: 74,
    lastTestStatus: "success",
    lastTestMessage: "Three-hop relay probe succeeded",
    lastTestAt: nowDate(),
    sortOrder: 3,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const [seq, hostId, listenPort, connectHost] of [
    [0, hostIds[0], 25101, null],
    [1, hostIds[2], 25102, "10.10.3.10"],
    [2, hostIds[1], 25101, "fd00:10:10::20"],
  ] as const) {
    await insertAndGetId("tunnel_hops", {
      tunnelId: relayTcpTunnelId,
      seq,
      hostId,
      listenPort,
      connectHost,
    });
  }
  for (const [seriesKey, seriesLabel, latencyMs] of [
    ["total", "Total", 74],
    ["hop-hk-sg", "HK entry -> SG relay", 28],
    ["hop-sg-jp", "SG relay -> JP exit", 46],
  ] as const) {
    await insertAndGetId("tunnel_latency_stats", {
      tunnelId: relayTcpTunnelId,
      seriesKey,
      seriesLabel,
      latencyMs,
      isTimeout: false,
      recordedAt: nowDate(),
    });
  }

  const reverseTunnelId = await insertAndGetId("tunnels", {
    userId: adminId,
    name: "内网出口反向隧道",
    entryHostId: hostIds[0],
    exitHostId: hostIds[1],
    mode: "tcp",
    secret: "dev-reverse-secret",
    listenPort: 0,
    reverseConnectHost: "hk-entry.dev.forwardx.local",
    reverseListenPort: 24101,
    connectionDirection: "reverse",
    rateLimitMbps: 300,
    trafficMultiplier: 100,
    portRangeStart: 24100,
    portRangeEnd: 24199,
    networkType: "public",
    connectHost: "hk-entry.dev.forwardx.local",
    isEnabled: true,
    isRunning: true,
    lastLatencyMs: 58,
    lastTestStatus: "success",
    lastTestMessage: "Reverse tunnel demo is ready",
    lastTestAt: nowDate(),
    sortOrder: 4,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("tunnel_latency_stats", {
    tunnelId: reverseTunnelId,
    seriesKey: "total",
    seriesLabel: "Reverse entry -> private exit",
    latencyMs: 58,
    isTimeout: false,
    recordedAt: nowDate(),
  });

  const addForwardGroupMembers = async (
    groupId: number,
    members: Array<{
      hostId: number;
      connectHost?: string | null;
      priority?: number;
      latency?: number | null;
      status?: string;
      chinaStatus?: string;
      chinaLatency?: number | null;
      enabled?: boolean;
    }>,
  ) => {
    const ids: number[] = [];
    for (const [index, member] of members.entries()) {
      const priority = member.priority ?? index + 1;
      const status = member.status || "healthy";
      ids.push(await insertAndGetId("forward_group_members", {
        groupId,
        memberType: "host",
        hostId: member.hostId,
        connectHost: member.connectHost ?? null,
        priority,
        isEnabled: member.enabled ?? true,
        healthStatus: status,
        lastLatencyMs: member.latency ?? null,
        chinaHealthStatus: member.chinaStatus || status,
        chinaHealthLatencyMs: member.chinaLatency ?? (member.latency == null ? null : member.latency + 14),
        failureSince: status === "healthy" ? null : minutesAgo(10 + priority),
        healthySince: status === "healthy" ? minutesAgo(20 + priority * 4) : null,
        lastCheckedAt: nowDate(),
        createdAt: nowDate(),
        updatedAt: nowDate(),
      }));
    }
    return ids;
  };

  const addGroupLatency = async (groupId: number, latencyMs: number | null, isTimeout = false) => {
    await insertAndGetId("forward_group_latency_stats", {
      groupId,
      latencyMs,
      isTimeout,
      recordedAt: nowDate(),
    });
  };

  const portForwardGroups = [
    {
      name: "Port forward - HK web",
      remark: "Single-host port forward item used for drag testing.",
      hostId: hostIds[0],
      sortOrder: 0,
      forwardType: "iptables",
      sourcePort: 15280,
      protocol: "tcp",
      targetIp: "10.60.0.80",
      targetPort: 80,
      lastStatus: "healthy",
      lastMessage: "HK web forwarding ready",
      latency: 16,
    },
    {
      name: "Port forward - JP game",
      remark: "TCP and UDP port forward with a wider card body.",
      hostId: hostIds[1],
      sortOrder: 1,
      forwardType: "realm",
      sourcePort: 21002,
      protocol: "both",
      targetIp: "10.61.0.25",
      targetPort: 25565,
      trafficMultiplier: 120,
      proxyProtocolSend: true,
      lastStatus: "healthy",
      lastMessage: "JP game route is healthy",
      latency: 42,
    },
    {
      name: "Port forward - SG UDP",
      remark: "UDP over TCP sample for compact-card drag testing.",
      hostId: hostIds[2],
      sortOrder: 2,
      forwardType: "gost",
      sourcePort: 32002,
      protocol: "udp",
      targetIp: "10.62.0.53",
      targetPort: 53,
      udpOverTcp: true,
      udpOverTcpPort: 32003,
      lastStatus: "healthy",
      lastMessage: "SG DNS relay ready",
      latency: 31,
    },
  ];
  let portForwardGroupId = 0;
  for (const group of portForwardGroups) {
    const groupId = await insertAndGetId("forward_groups", {
      userId: adminId,
      name: group.name,
      remark: group.remark,
      groupType: "host",
      groupMode: "port",
      forwardType: group.forwardType,
      sourcePort: group.sourcePort,
      protocol: group.protocol,
      targetIp: group.targetIp,
      targetPort: group.targetPort,
      trafficMultiplier: group.trafficMultiplier ?? 100,
      proxyProtocolSend: !!group.proxyProtocolSend,
      udpOverTcp: !!group.udpOverTcp,
      udpOverTcpPort: group.udpOverTcpPort ?? null,
      lastStatus: group.lastStatus,
      lastMessage: group.lastMessage,
      isEnabled: true,
      sortOrder: group.sortOrder,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
    if (!portForwardGroupId) portForwardGroupId = groupId;
    await addForwardGroupMembers(groupId, [{ hostId: group.hostId, latency: group.latency }]);
  }

  const backupEntryGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Backup entry group",
    remark: "Extra entry group so entry tab can test drag sorting.",
    groupType: "host",
    groupMode: "entry",
    forwardType: "iptables",
    domain: "backup-entry.dev.forwardx.local",
    recordType: "A",
    sourcePort: 10002,
    protocol: "both",
    targetIp: "198.51.100.20",
    targetPort: 443,
    lastDdnsValue: "8.219.73.16",
    lastStatus: "healthy",
    lastMessage: "SG entry preferred, HK entry standby",
    isEnabled: true,
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(backupEntryGroupId, [
    { hostId: hostIds[2], latency: 24, priority: 1 },
    { hostId: hostIds[0], latency: 28, priority: 2 },
  ]);

  const dualStackEntryGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Dual-stack entry group",
    remark: "AAAA entry data with one healthy IPv6 member.",
    groupType: "host",
    groupMode: "entry",
    forwardType: "iptables",
    domain: "v6-entry.dev.forwardx.local",
    recordType: "AAAA",
    sourcePort: 10003,
    protocol: "tcp",
    targetIp: "2001:db8:30::10",
    targetPort: 443,
    lastDdnsValue: "2a0e:97c0:3f4:1::41d",
    lastStatus: "healthy",
    lastMessage: "IPv6 entry available",
    isEnabled: true,
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(dualStackEntryGroupId, [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 38, priority: 1 },
    { hostId: hostIds[3], latency: null, status: "failed", chinaStatus: "failed", priority: 2 },
  ]);

  const ipv6ExitGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "IPv6 exit pool",
    remark: "Extra exit group with mixed connect addresses.",
    groupType: "host",
    groupMode: "exit",
    forwardType: "nginx_stream",
    sourcePort: 24447,
    protocol: "tcp",
    targetIp: "10.30.0.47",
    targetPort: 443,
    lastStatus: "healthy",
    lastMessage: "IPv6 exit primary is healthy",
    isEnabled: true,
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(ipv6ExitGroupId, [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 41, priority: 1 },
    { hostId: hostIds[2], connectHost: "10.10.3.10", latency: 59, priority: 2 },
  ]);

  const emergencyExitGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Emergency exit pool",
    remark: "Contains an offline member to create different card heights.",
    groupType: "host",
    groupMode: "exit",
    forwardType: "nginx_stream",
    sourcePort: 24448,
    protocol: "both",
    targetIp: "10.30.0.48",
    targetPort: 8443,
    lastStatus: "degraded",
    lastMessage: "US backup offline, HK emergency exit still enabled",
    isEnabled: true,
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(emergencyExitGroupId, [
    { hostId: hostIds[3], connectHost: "172.86.92.18", latency: null, status: "failed", chinaStatus: "failed", priority: 1 },
    { hostId: hostIds[0], connectHost: "10.10.1.10", latency: 22, priority: 2 },
  ]);

  const apiFailoverGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "API failover group",
    remark: "Additional forward group used to test drag sorting.",
    groupType: "host",
    groupMode: "failover",
    failoverRuntimeInheritanceEnabled: true,
    entryGroupId: backupEntryGroupId,
    forwardType: "nginx_stream",
    sourcePort: 16443,
    protocol: "tcp",
    targetIp: "10.70.0.44",
    targetPort: 443,
    chinaHealthCheckEnabled: true,
    chinaHealthCheckTarget: "www.qq.com:80",
    lastStatus: "healthy",
    lastMessage: "JP node currently active",
    isEnabled: true,
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const apiFailoverMembers = await addForwardGroupMembers(apiFailoverGroupId, [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 39, priority: 1 },
    { hostId: hostIds[2], connectHost: "10.10.3.10", latency: 47, priority: 2 },
  ]);
  await executeRaw(
    `UPDATE ${quoteDbIdentifier("forward_groups")}
        SET ${quoteDbIdentifier("activeMemberId")} = ?
      WHERE ${quoteDbIdentifier("id")} = ?`,
    [apiFailoverMembers[0], apiFailoverGroupId],
  );
  await addGroupLatency(apiFailoverGroupId, 47);

  const mediaFailoverGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Media failover group",
    remark: "Degraded failover data with one offline node.",
    groupType: "host",
    groupMode: "failover",
    failoverRuntimeInheritanceEnabled: true,
    entryGroupId: entryGroupId,
    forwardType: "realm",
    sourcePort: 19350,
    protocol: "both",
    targetIp: "10.71.0.35",
    targetPort: 1935,
    failoverStrategy: "round_robin",
    lastStatus: "degraded",
    lastMessage: "SG active, US backup unavailable",
    isEnabled: true,
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const mediaFailoverMembers = await addForwardGroupMembers(mediaFailoverGroupId, [
    { hostId: hostIds[2], connectHost: "10.10.3.10", latency: 35, priority: 1 },
    { hostId: hostIds[3], connectHost: "172.86.92.18", latency: null, status: "failed", chinaStatus: "failed", priority: 2 },
  ]);
  await executeRaw(
    `UPDATE ${quoteDbIdentifier("forward_groups")}
        SET ${quoteDbIdentifier("activeMemberId")} = ?
      WHERE ${quoteDbIdentifier("id")} = ?`,
    [mediaFailoverMembers[0], mediaFailoverGroupId],
  );
  await addGroupLatency(mediaFailoverGroupId, 35);

  const apiChainGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "API edge chain",
    remark: "No entry group; full chain is visible for card-height testing.",
    groupType: "host",
    groupMode: "chain",
    forwardType: "gost",
    sourcePort: 18181,
    protocol: "tcp",
    targetIp: "10.80.0.81",
    targetPort: 8081,
    proxyProtocolReceive: true,
    proxyProtocolSend: true,
    proxyProtocolVersion: 2,
    lastStatus: "healthy",
    lastMessage: "HK -> SG -> JP chain ready",
    isEnabled: true,
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(apiChainGroupId, [
    { hostId: hostIds[0], connectHost: null, latency: 18, priority: 1 },
    { hostId: hostIds[2], connectHost: "10.10.3.10", latency: 31, priority: 2 },
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 44, priority: 3 },
  ]);
  await addGroupLatency(apiChainGroupId, 76);

  const longChainGroupId = await insertAndGetId("forward_groups", {
    userId: adminId,
    name: "Long relay chain",
    remark: "Entry-group chain with a degraded tail member.",
    groupType: "host",
    groupMode: "chain",
    entryGroupId: backupEntryGroupId,
    forwardType: "realm",
    sourcePort: 18282,
    protocol: "both",
    targetIp: "10.81.0.82",
    targetPort: 8082,
    lastStatus: "degraded",
    lastMessage: "Entry nodes feed JP relay; US tail is marked offline for UI testing",
    isEnabled: true,
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await addForwardGroupMembers(longChainGroupId, [
    { hostId: hostIds[1], connectHost: "fd00:10:10::20", latency: 43, priority: 1 },
    { hostId: hostIds[3], connectHost: "172.86.92.18", latency: null, status: "failed", chinaStatus: "failed", priority: 2 },
  ]);
  await addGroupLatency(longChainGroupId, 112, true);

  return {
    tunnels: {
      primaryTunnelId,
      multiEntryMultiExitTunnelId,
      sgUsWssTunnelId,
      relayTcpTunnelId,
      reverseTunnelId,
    },
    groups: {
      entryGroupId,
      exitGroupId,
      portForwardGroupId,
      failoverGroupId,
      chainGroupId,
      apiFailoverGroupId,
      mediaFailoverGroupId,
      apiChainGroupId,
      longChainGroupId,
    },
  };
}

/** Add the reverse-tunnel demo to an already-seeded local development database. */
async function ensureDevReverseTunnelDemo() {
  const admin = await getUserByUsername(DEV_ADMIN_USERNAME);
  if (!admin) return;
  const existingTunnel = (await queryRaw<{ id: number }>(
    "SELECT id FROM tunnels WHERE userId = ? AND name = ? LIMIT 1",
    [admin.id, "内网出口反向隧道"],
  ))[0];
  let tunnelId = Number(existingTunnel?.id || 0);
  if (!tunnelId) {
    const hosts = await queryRaw<{ id: number }>(
      "SELECT id FROM hosts WHERE userId = ? ORDER BY sortOrder, id LIMIT 2",
      [admin.id],
    );
    if (hosts.length < 2) return;
    tunnelId = await insertAndGetId("tunnels", {
      userId: admin.id,
      name: "内网出口反向隧道",
      entryHostId: hosts[0].id,
      exitHostId: hosts[1].id,
      mode: "tcp",
      secret: "dev-reverse-secret",
      listenPort: 0,
      reverseConnectHost: "hk-entry.dev.forwardx.local",
      reverseListenPort: 24101,
      connectionDirection: "reverse",
      rateLimitMbps: 300,
      trafficMultiplier: 100,
      portRangeStart: 24100,
      portRangeEnd: 24199,
      networkType: "public",
      connectHost: "hk-entry.dev.forwardx.local",
      isEnabled: true,
      isRunning: true,
      lastLatencyMs: 58,
      lastTestStatus: "success",
      lastTestMessage: "Reverse tunnel demo is ready",
      lastTestAt: nowDate(),
      sortOrder: 4,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
    await insertAndGetId("tunnel_latency_stats", {
      tunnelId,
      seriesKey: "total",
      seriesLabel: "Reverse entry -> private exit",
      latencyMs: 58,
      isTimeout: false,
      recordedAt: nowDate(),
    });
  }
  const existingRule = (await queryRaw<{ id: number }>(
    "SELECT id FROM forward_rules WHERE userId = ? AND name = ? LIMIT 1",
    [admin.id, "内网穿透 TCP 规则"],
  ))[0];
  if (existingRule) return;
  const tunnel = (await queryRaw<{ entryHostId: number }>(
    "SELECT entryHostId FROM tunnels WHERE id = ? LIMIT 1",
    [tunnelId],
  ))[0];
  if (!tunnel?.entryHostId) return;
  await insertAndGetId("forward_rules", {
    userId: admin.id,
    hostId: tunnel.entryHostId,
    name: "内网穿透 TCP 规则",
    forwardType: "gost",
    protocol: "tcp",
    sourcePort: 24180,
    targetIp: "10.50.0.80",
    targetPort: 8080,
    tunnelId,
    tunnelExitPort: 24181,
    sortOrder: 4,
    isRunning: true,
    isEnabled: true,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
}

async function seedRules(hostIds: number[], resources: DevResources, usersSeed: DevUsers): Promise<DevRules> {
  const rules = [
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Website TCP forward", forwardType: "iptables", protocol: "tcp", sourcePort: 15201, targetIp: "2a0e:97c0:3f4:1::41d", targetPort: 5201, sortOrder: 0, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[1], name: "Game TCP+UDP forward", forwardType: "realm", protocol: "both", sourcePort: 21001, targetIp: "10.10.3.88", targetPort: 25565, sortOrder: 1, isRunning: true, proxyProtocolSend: true, proxyProtocolExitReceive: true, proxyProtocolExitSend: true },
    { userId: usersSeed.adminId, hostId: hostIds[2], name: "UDP over TCP sample", forwardType: "gost", protocol: "both", sourcePort: 32000, targetIp: "172.16.8.30", targetPort: 19132, sortOrder: 2, udpOverTcp: true, udpOverTcpPort: 32001, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[3], name: "Offline backup rule", forwardType: "socat", protocol: "tcp", sourcePort: 30080, targetIp: "192.168.9.20", targetPort: 80, sortOrder: 3, isRunning: false, disabledByUser: true },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Local API mirror", forwardType: "nginx_stream", protocol: "tcp", sourcePort: 15443, targetIp: "10.64.0.43", targetPort: 443, sortOrder: 4, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[2], name: "Local metrics UDP", forwardType: "realm", protocol: "udp", sourcePort: 18125, targetIp: "10.64.0.125", targetPort: 8125, sortOrder: 5, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Dev multi-entry/multi-exit tunnel", forwardType: "gost", protocol: "both", sourcePort: 24443, targetIp: "10.30.0.44", targetPort: 443, tunnelId: resources.tunnels.multiEntryMultiExitTunnelId, tunnelExitPort: 24444, sortOrder: 0, isRunning: true, proxyProtocolSend: true, proxyProtocolExitReceive: true },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Primary TLS tunnel rule", forwardType: "gost", protocol: "tcp", sourcePort: 24080, targetIp: "10.30.0.80", targetPort: 80, tunnelId: resources.tunnels.primaryTunnelId, tunnelExitPort: 24081, sortOrder: 1, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[2], name: "SG WSS tunnel standby", forwardType: "gost", protocol: "tcp", sourcePort: 25080, targetIp: "10.90.0.80", targetPort: 80, tunnelId: resources.tunnels.sgUsWssTunnelId, tunnelExitPort: 25081, sortOrder: 2, isRunning: false, disabledByTunnel: true },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Relay TCP tunnel rule", forwardType: "gost", protocol: "both", sourcePort: 25180, targetIp: "10.91.0.80", targetPort: 8080, tunnelId: resources.tunnels.relayTcpTunnelId, tunnelExitPort: 25181, sortOrder: 3, isRunning: true, failoverEnabled: true, failoverTargets: JSON.stringify([{ targetIp: "10.91.0.81", targetPort: 8080 }]) },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "内网穿透 TCP 规则", forwardType: "gost", protocol: "tcp", sourcePort: 24180, targetIp: "10.50.0.80", targetPort: 8080, tunnelId: resources.tunnels.reverseTunnelId, tunnelExitPort: 24181, sortOrder: 4, isRunning: true },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Dev group template", forwardType: "nginx_stream", protocol: "both", sourcePort: 15566, targetIp: "10.20.0.88", targetPort: 25565, forwardGroupId: resources.groups.failoverGroupId, isForwardGroupTemplate: true, telegramErrorNotifyEnabled: true, sortOrder: 0, isRunning: false },
    { userId: usersSeed.adminId, hostId: hostIds[1], name: "API failover template", forwardType: "nginx_stream", protocol: "tcp", sourcePort: 16443, targetIp: "10.70.0.44", targetPort: 443, forwardGroupId: resources.groups.apiFailoverGroupId, isForwardGroupTemplate: true, telegramErrorNotifyEnabled: true, sortOrder: 1, isRunning: false, proxyProtocolSend: true },
    { userId: usersSeed.adminId, hostId: hostIds[2], name: "Media failover template", forwardType: "realm", protocol: "both", sourcePort: 19350, targetIp: "10.71.0.35", targetPort: 1935, forwardGroupId: resources.groups.mediaFailoverGroupId, isForwardGroupTemplate: true, sortOrder: 2, isRunning: false },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Dev chain template", forwardType: "realm", protocol: "tcp", sourcePort: 18080, targetIp: "10.40.0.80", targetPort: 8080, forwardGroupId: resources.groups.chainGroupId, isForwardGroupTemplate: true, telegramErrorNotifyEnabled: true, sortOrder: 0, isRunning: false },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "API edge chain template", forwardType: "gost", protocol: "tcp", sourcePort: 18181, targetIp: "10.80.0.81", targetPort: 8081, forwardGroupId: resources.groups.apiChainGroupId, isForwardGroupTemplate: true, sortOrder: 1, isRunning: false, proxyProtocolReceive: true, proxyProtocolSend: true, proxyProtocolVersion: 2 },
    { userId: usersSeed.adminId, hostId: hostIds[0], name: "Long relay chain template", forwardType: "realm", protocol: "both", sourcePort: 18282, targetIp: "10.81.0.82", targetPort: 8082, forwardGroupId: resources.groups.longChainGroupId, isForwardGroupTemplate: true, sortOrder: 2, isRunning: false },
    { userId: usersSeed.activeUserId, hostId: hostIds[1], name: "User tunnel demo", forwardType: "gost", protocol: "tcp", sourcePort: 26001, targetIp: "203.0.113.10", targetPort: 443, tunnelId: resources.tunnels.primaryTunnelId, tunnelExitPort: 26002, sortOrder: 0, isRunning: true, failoverEnabled: true, failoverTargets: JSON.stringify([{ targetIp: "203.0.113.11", targetPort: 443 }]) },
    { userId: usersSeed.pausedUserId, hostId: hostIds[2], name: "Traffic billing pause demo", forwardType: "realm", protocol: "both", sourcePort: 27500, targetIp: "198.18.1.25", targetPort: 27015, sortOrder: 0, isRunning: false, disabledByUser: true },
    { userId: usersSeed.expiredUserId, hostId: hostIds[3], name: "Expired account demo", forwardType: "socat", protocol: "tcp", sourcePort: 29500, targetIp: "192.0.2.81", targetPort: 8443, sortOrder: 0, isRunning: false, disabledByUser: true },
  ] as const;

  const allRuleIds: number[] = [];
  for (const rule of rules) {
    allRuleIds.push(await insertAndGetId("forward_rules", {
      ...rule,
      tunnelId: (rule as any).tunnelId ?? null,
      tunnelExitPort: (rule as any).tunnelExitPort ?? null,
      forwardGroupId: (rule as any).forwardGroupId ?? null,
      forwardGroupRuleId: null,
      forwardGroupMemberId: null,
      isForwardGroupTemplate: !!(rule as any).isForwardGroupTemplate,
      isEnabled: !(rule as any).disabledByUser,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    }));
  }

  const ruleIdByName = new Map(rules.map((rule, index) => [rule.name, allRuleIds[index]]));
  const multiExitRuleId = ruleIdByName.get("Dev multi-entry/multi-exit tunnel");
  if (multiExitRuleId) {
    await reconcileForwardRuleTunnelExits(
      { id: multiExitRuleId, tunnelId: resources.tunnels.multiEntryMultiExitTunnelId },
      await getTunnelById(resources.tunnels.multiEntryMultiExitTunnelId),
    );
  }
  for (const groupId of [resources.groups.failoverGroupId, resources.groups.apiFailoverGroupId, resources.groups.mediaFailoverGroupId]) {
    await syncForwardGroupRules(groupId, { preserveRuntime: true });
  }
  for (const groupId of [resources.groups.chainGroupId, resources.groups.apiChainGroupId, resources.groups.longChainGroupId]) {
    await syncForwardGroupRules(groupId, { preserveRuntime: true, validatePorts: false });
  }

  for (const [index, ruleId] of allRuleIds.entries()) {
    const rule = rules[index];
    for (let i = 24; i >= 0; i -= 1) {
      await insertAndGetId("traffic_stats", {
        ruleId,
        hostId: rule.hostId,
        bytesIn: Math.round((40 + i * 3 + ruleId) * 1024 ** 2),
        bytesOut: Math.round((55 + i * 4 + ruleId) * 1024 ** 2),
        connections: 20 + i + ruleId,
        recordedAt: minutesAgo(i * 30),
      });
    }
    await insertAndGetId("tcping_stats", {
      ruleId,
      hostId: rule.hostId,
      latencyMs: 8 + ruleId * 11,
      isTimeout: false,
      recordedAt: nowDate(),
    });
    await insertAndGetId("forward_rule_traffic_counters", {
      ruleId,
      hostId: rule.hostId,
      userId: rule.userId,
      bytesIn: Math.round((ruleId + 18) * 1024 ** 3),
      bytesOut: Math.round((ruleId + 21) * 1024 ** 3),
      connections: 120 + ruleId * 3,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
  }

  return {
    allRuleIds,
    adminRuleIds: allRuleIds.filter((_, index) => rules[index].userId === usersSeed.adminId),
    userRuleIds: {
      activeUserRuleId: ruleIdByName.get("User tunnel demo") || 0,
      pausedUserRuleId: ruleIdByName.get("Traffic billing pause demo") || 0,
      expiredUserRuleId: ruleIdByName.get("Expired account demo") || 0,
    },
  };
}

async function seedProbeServices(adminId: number, hostIds: number[]) {
  const services = [
    { name: "Guangdong Unicom", targetIp: "probe-cu.dev.forwardx.local", targetPort: 443, base: 7, jitter: 4 },
    { name: "Guangdong Mobile", targetIp: "probe-cm.dev.forwardx.local", targetPort: 443, base: 24, jitter: 9 },
    { name: "Guangdong Telecom", targetIp: "probe-ct.dev.forwardx.local", targetPort: 443, base: 12, jitter: 6 },
    { name: "Yunnan Unicom", targetIp: "probe-yn-cu.dev.forwardx.local", targetPort: 443, base: 47, jitter: 14 },
    { name: "Yunnan Mobile", targetIp: "probe-yn-cm.dev.forwardx.local", targetPort: 443, base: 58, jitter: 18 },
    { name: "Yunnan Telecom", targetIp: "probe-yn-ct.dev.forwardx.local", targetPort: 443, base: 50, jitter: 12 },
    { name: "Cloudflare", targetIp: "probe-cf.dev.forwardx.local", targetPort: 443, base: 2, jitter: 2 },
    { name: "Google", targetIp: "probe-google.dev.forwardx.local", targetPort: 443, base: 3, jitter: 3 },
  ];
  const now = Date.now();
  const hostBias = [0, 14, 33, 86];

  for (const [serviceIndex, service] of services.entries()) {
    const serviceId = await insertAndGetId("host_probe_services", {
      userId: adminId,
      name: service.name,
      method: "tcping",
      targetIp: service.targetIp,
      targetPort: service.targetPort,
      hostScope: "all",
      intervalSeconds: 30,
      isEnabled: true,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });

    for (const [hostIndex, hostId] of hostIds.entries()) {
      for (let step = 47; step >= 0; step -= 1) {
        const recordedAt = new Date(now - step * 15 * 60 * 1000);
        const wave = Math.sin((step + serviceIndex * 7 + hostIndex * 3) / 5) * service.jitter;
        const smallJitter = ((step * (serviceIndex + 3) + hostIndex * 11) % 7) - 3;
        const spike = ((step + serviceIndex * 11 + hostIndex * 5) % 29 === 0) ? 80 + serviceIndex * 24 : 0;
        const timeout = (serviceIndex === 4 && hostIndex === 3 && step % 19 === 0) || (serviceIndex === 7 && step % 37 === 0);
        const latencyMs = timeout
          ? null
          : Math.max(1, Math.round(service.base + (hostBias[hostIndex] || 0) + wave + smallJitter + spike));
        await insertAndGetId("host_probe_service_stats", {
          serviceId,
          hostId,
          latencyMs,
          isTimeout: timeout,
          recordedAt,
        });
      }
    }
  }
}

async function seedCatalog(adminId: number, resources: DevResources, hostIds: number[]): Promise<DevCatalog> {
  const starterPlan = {
    name: "Dev starter",
    description: "A compact monthly plan used to exercise store, subscription, and entitlement UI.",
    priceCents: 1900,
    durationDays: 30,
    portCount: 20,
    trafficLimit: Math.round(500 * 1024 ** 3),
    rateLimitMbps: 200,
    maxRules: 20,
    maxConnections: 2000,
    maxIPs: 10,
    isActive: true,
    isStoreVisible: true,
    sortOrder: 1,
  };
  const proPlan = {
    name: "Dev flagship",
    description: "A yearly plan with broader host, tunnel, and forwarding-group access for local development.",
    priceCents: 9900,
    durationDays: 365,
    portCount: 200,
    trafficLimit: Math.round(5 * 1024 ** 4),
    rateLimitMbps: 1000,
    maxRules: 200,
    maxConnections: 20000,
    maxIPs: 100,
    isActive: true,
    isStoreVisible: true,
    sortOrder: 2,
  };

  const starterPlanId = await insertAndGetId("subscription_plans", {
    ...starterPlan,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const proPlanId = await insertAndGetId("subscription_plans", {
    ...proPlan,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });

  for (const hostId of [hostIds[0], hostIds[1]]) {
    await insertAndGetId("subscription_plan_hosts", {
      planId: starterPlanId,
      hostId,
      createdAt: nowDate(),
    });
  }
  for (const hostId of hostIds) {
    await insertAndGetId("subscription_plan_hosts", {
      planId: proPlanId,
      hostId,
      createdAt: nowDate(),
    });
  }
  await insertAndGetId("subscription_plan_tunnels", {
    planId: starterPlanId,
    tunnelId: resources.tunnels.primaryTunnelId,
    createdAt: nowDate(),
  });
  for (const tunnelId of [resources.tunnels.primaryTunnelId, resources.tunnels.multiEntryMultiExitTunnelId]) {
    await insertAndGetId("subscription_plan_tunnels", {
      planId: proPlanId,
      tunnelId,
      createdAt: nowDate(),
    });
  }
  for (const planId of [starterPlanId, proPlanId]) {
    await insertAndGetId("subscription_plan_forward_groups", {
      planId,
      forwardGroupId: resources.groups.failoverGroupId,
      createdAt: nowDate(),
    });
  }
  await insertAndGetId("subscription_plan_forward_groups", {
    planId: proPlanId,
    forwardGroupId: resources.groups.chainGroupId,
    createdAt: nowDate(),
  });

  const burstAddonId = await insertAndGetId("subscription_plan_traffic_addons", {
    planId: starterPlanId,
    trafficBytes: Math.round(120 * 1024 ** 3),
    priceCents: 2000,
    isActive: true,
    sortOrder: 1,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const monthlyAddonId = await insertAndGetId("subscription_plan_traffic_addons", {
    planId: proPlanId,
    trafficBytes: Math.round(1024 ** 4),
    priceCents: 6600,
    isActive: true,
    sortOrder: 2,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });

  const normalAnnouncementId = await insertAndGetId("announcements", {
    title: "Dev environment announcement",
    content: "Seeded for local development. Use this to verify list layout, badges, and read state.",
    type: "normal",
    isActive: true,
    createdByUserId: adminId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const popupAnnouncementId = await insertAndGetId("announcements", {
    title: "Dev popup announcement",
    content: "This popup announcement is intentionally active so dashboard overlays and popup dismiss state can be tested locally.",
    type: "popup",
    isActive: true,
    startsAt: minutesAgo(30),
    expiresAt: daysFromNow(7),
    createdByUserId: adminId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });

  return {
    starterPlanId,
    proPlanId,
    addonIds: {
      burstAddonId,
      monthlyAddonId,
    },
    announcementIds: {
      normalAnnouncementId,
      popupAnnouncementId,
    },
  };
}

async function seedUserState(
  usersSeed: DevUsers,
  hostIds: number[],
  resources: DevResources,
  rules: DevRules,
  catalog: DevCatalog,
) {
  const starterSnapshot = buildPlanSnapshot({
    name: "Dev starter",
    portCount: 20,
    trafficLimit: Math.round(500 * 1024 ** 3),
    rateLimitMbps: 200,
    maxRules: 20,
    maxConnections: 2000,
    maxIPs: 10,
    hostIds: [hostIds[0], hostIds[1]],
    tunnelIds: [resources.tunnels.primaryTunnelId],
    forwardGroupIds: [resources.groups.failoverGroupId],
  });
  const proSnapshot = buildPlanSnapshot({
    name: "Dev flagship",
    portCount: 200,
    trafficLimit: Math.round(5 * 1024 ** 4),
    rateLimitMbps: 1000,
    maxRules: 200,
    maxConnections: 20000,
    maxIPs: 100,
    hostIds,
    tunnelIds: [resources.tunnels.primaryTunnelId, resources.tunnels.multiEntryMultiExitTunnelId],
    forwardGroupIds: [resources.groups.failoverGroupId, resources.groups.chainGroupId],
  });

  for (const counter of [
    { userId: usersSeed.activeUserId, bytesIn: 96, bytesOut: 92, connections: 1820 },
    { userId: usersSeed.pausedUserId, bytesIn: 74, bytesOut: 75, connections: 940 },
    { userId: usersSeed.expiredUserId, bytesIn: 41, bytesOut: 43, connections: 260 },
  ]) {
    await insertAndGetId("user_traffic_counters", {
      userId: counter.userId,
      bytesIn: Math.round(counter.bytesIn * 1024 ** 3),
      bytesOut: Math.round(counter.bytesOut * 1024 ** 3),
      connections: counter.connections,
      createdAt: nowDate(),
      updatedAt: nowDate(),
    });
  }

  for (const hostId of [hostIds[0], hostIds[1], hostIds[2]]) {
    await insertAndGetId("user_host_permissions", {
      userId: usersSeed.activeUserId,
      hostId,
      createdAt: nowDate(),
    });
  }
  for (const hostId of [hostIds[1], hostIds[2]]) {
    await insertAndGetId("user_host_permissions", {
      userId: usersSeed.pausedUserId,
      hostId,
      createdAt: nowDate(),
    });
  }
  await insertAndGetId("user_host_permissions", {
    userId: usersSeed.expiredUserId,
    hostId: hostIds[3],
    createdAt: nowDate(),
  });

  for (const tunnelId of [resources.tunnels.primaryTunnelId, resources.tunnels.multiEntryMultiExitTunnelId]) {
    await insertAndGetId("user_tunnel_permissions", {
      userId: usersSeed.activeUserId,
      tunnelId,
      createdAt: nowDate(),
    });
  }
  await insertAndGetId("user_tunnel_permissions", {
    userId: usersSeed.pausedUserId,
    tunnelId: resources.tunnels.primaryTunnelId,
    createdAt: nowDate(),
  });

  const activeSubscriptionId = await insertAndGetId("user_subscriptions", {
    userId: usersSeed.activeUserId,
    planId: catalog.starterPlanId,
    status: "active",
    source: "payment",
    paymentOrderNo: "DEV-ORDER-1001",
    planSnapshot: starterSnapshot,
    portRangeStart: 12000,
    portRangeEnd: 12019,
    nextTrafficResetAt: daysFromNow(10),
    lastTrafficResetAt: daysFromNow(-20),
    startedAt: daysFromNow(-20),
    expiresAt: daysFromNow(10),
    createdAt: daysFromNow(-20),
    updatedAt: nowDate(),
  });
  const pausedSubscriptionId = await insertAndGetId("user_subscriptions", {
    userId: usersSeed.pausedUserId,
    planId: catalog.proPlanId,
    status: "active",
    source: "admin",
    paymentOrderNo: "DEV-ORDER-1002",
    planSnapshot: proSnapshot,
    portRangeStart: 24450,
    portRangeEnd: 24649,
    nextTrafficResetAt: daysFromNow(12),
    lastTrafficResetAt: daysFromNow(-18),
    startedAt: daysFromNow(-80),
    expiresAt: daysFromNow(285),
    createdAt: daysFromNow(-80),
    updatedAt: nowDate(),
  });
  await insertAndGetId("user_subscriptions", {
    userId: usersSeed.expiredUserId,
    planId: catalog.starterPlanId,
    status: "expired",
    source: "redeem",
    paymentOrderNo: "DEV-ORDER-1003",
    planSnapshot: starterSnapshot,
    portRangeStart: 18000,
    portRangeEnd: 18019,
    nextTrafficResetAt: null,
    lastTrafficResetAt: daysFromNow(-45),
    startedAt: daysFromNow(-65),
    expiresAt: daysFromNow(-5),
    createdAt: daysFromNow(-65),
    updatedAt: daysFromNow(-5),
  });

  await insertAndGetId("user_traffic_addons", {
    userId: usersSeed.activeUserId,
    subscriptionId: activeSubscriptionId,
    planId: catalog.starterPlanId,
    addonId: catalog.addonIds.burstAddonId,
    trafficBytes: Math.round(120 * 1024 ** 3),
    priceCents: 2000,
    source: "user",
    status: "active",
    operatorUserId: usersSeed.adminId,
    description: "Burst add-on for local development",
    cycleResetAt: daysFromNow(10),
    expiresAt: daysFromNow(10),
    createdAt: daysFromNow(-4),
    updatedAt: nowDate(),
  });
  await insertAndGetId("user_traffic_addons", {
    userId: usersSeed.pausedUserId,
    subscriptionId: pausedSubscriptionId,
    planId: catalog.proPlanId,
    addonId: catalog.addonIds.monthlyAddonId,
    trafficBytes: Math.round(1024 ** 4),
    priceCents: 6600,
    source: "admin",
    status: "expired",
    operatorUserId: usersSeed.adminId,
    description: "Expired monthly traffic package",
    cycleResetAt: daysFromNow(-15),
    expiresAt: daysFromNow(-15),
    expiredAt: daysFromNow(-15),
    createdAt: daysFromNow(-48),
    updatedAt: daysFromNow(-15),
  });

  await insertAndGetId("payment_orders", {
    outTradeNo: "DEV-ORDER-1001",
    userId: usersSeed.activeUserId,
    provider: "easypay",
    paymentType: "alipay",
    status: "paid",
    subject: "Starter plan purchase",
    amountCents: 3900,
    currency: "CNY",
    tradeNo: "ALI-DEV-1001",
    payUrl: "https://pay.dev.forwardx.local/order/1001",
    qrCode: "https://pay.dev.forwardx.local/qr/1001",
    orderType: "plan",
    planId: catalog.starterPlanId,
    subscriptionId: activeSubscriptionId,
    discountAmountCents: 1000,
    clientIp: "203.0.113.40",
    paidAt: daysFromNow(-20),
    createdAt: daysFromNow(-20),
    updatedAt: daysFromNow(-20),
  });
  await insertAndGetId("payment_orders", {
    outTradeNo: "DEV-ORDER-1002",
    userId: usersSeed.pausedUserId,
    provider: "easypay",
    paymentType: "wxpay",
    status: "completed",
    subject: "Pro plan renewal",
    amountCents: 9900,
    currency: "CNY",
    tradeNo: "WX-DEV-1002",
    orderType: "plan",
    planId: catalog.proPlanId,
    subscriptionId: pausedSubscriptionId,
    clientIp: "198.51.100.76",
    paidAt: daysFromNow(-80),
    createdAt: daysFromNow(-80),
    updatedAt: daysFromNow(-80),
  });
  await insertAndGetId("payment_orders", {
    outTradeNo: "DEV-ORDER-1004",
    userId: usersSeed.activeUserId,
    provider: "easypay",
    paymentType: "wxpay",
    status: "pending",
    subject: "Wallet top-up",
    amountCents: 5000,
    currency: "CNY",
    orderType: "balance",
    payUrl: "https://pay.dev.forwardx.local/order/1004",
    qrCode: "https://pay.dev.forwardx.local/qr/1004",
    clientIp: "203.0.113.55",
    expiresAt: daysFromNow(1),
    createdAt: minutesAgo(15),
    updatedAt: minutesAgo(5),
  });

  await insertAndGetId("balance_transactions", {
    userId: usersSeed.activeUserId,
    type: "payment",
    amountCents: 20_000,
    balanceAfterCents: 20_000,
    description: "Wallet top-up from EasyPay",
    operatorUserId: usersSeed.adminId,
    paymentOrderNo: "DEV-ORDER-1001",
    createdAt: daysFromNow(-20),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.activeUserId,
    type: "purchase",
    amountCents: -3_900,
    balanceAfterCents: 16_100,
    description: "Starter plan purchase",
    operatorUserId: usersSeed.adminId,
    paymentOrderNo: "DEV-ORDER-1001",
    createdAt: daysFromNow(-20),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.activeUserId,
    type: "traffic_addon_purchase",
    amountCents: -2_000,
    balanceAfterCents: 14_100,
    description: "Burst traffic add-on",
    operatorUserId: usersSeed.adminId,
    createdAt: daysFromNow(-4),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.activeUserId,
    type: "traffic_billing",
    amountCents: -1_300,
    balanceAfterCents: 12_800,
    description: "Traffic billing settlement",
    operatorUserId: usersSeed.adminId,
    createdAt: daysFromNow(-1),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.pausedUserId,
    type: "admin_recharge",
    amountCents: 3_000,
    balanceAfterCents: 3_000,
    description: "Manual top-up for billing demo",
    operatorUserId: usersSeed.adminId,
    createdAt: daysFromNow(-90),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.pausedUserId,
    type: "purchase",
    amountCents: -2_600,
    balanceAfterCents: 400,
    description: "Pro plan deduction",
    operatorUserId: usersSeed.adminId,
    paymentOrderNo: "DEV-ORDER-1002",
    createdAt: daysFromNow(-80),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.pausedUserId,
    type: "traffic_billing",
    amountCents: -400,
    balanceAfterCents: 0,
    description: "Traffic billing paused due to low balance",
    operatorUserId: usersSeed.adminId,
    createdAt: daysFromNow(-2),
  });

  await insertAndGetId("traffic_billing_configs", {
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    enabled: true,
    requiresPermission: true,
    description: "Bill tunnel traffic in the dev panel",
    pricePerGbCents: 280,
    pricePerGbMilliCents: 280_000,
    multiplier: 100,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  await insertAndGetId("traffic_billing_configs", {
    resourceType: "forward_group",
    resourceId: resources.groups.portForwardGroupId,
    enabled: true,
    requiresPermission: true,
    description: "Bill port-forward resource traffic in the dev panel",
    pricePerGbCents: 180,
    pricePerGbMilliCents: 180_000,
    multiplier: 100,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const permission of [
    { userId: usersSeed.activeUserId, resourceType: "tunnel", resourceId: resources.tunnels.primaryTunnelId },
    { userId: usersSeed.activeUserId, resourceType: "forward_group", resourceId: resources.groups.portForwardGroupId },
    { userId: usersSeed.pausedUserId, resourceType: "tunnel", resourceId: resources.tunnels.primaryTunnelId },
  ]) {
    await insertAndGetId("user_traffic_billing_permissions", {
      ...permission,
      createdAt: nowDate(),
    });
  }

  await insertAndGetId("traffic_billing_usage", {
    userId: usersSeed.activeUserId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    totalBytes: Math.round(18 * 1024 ** 3),
    billedGb: 18,
    pendingMilliCents: 0,
    updatedAt: nowDate(),
  });
  await insertAndGetId("traffic_billing_usage", {
    userId: usersSeed.activeUserId,
    resourceType: "forward_group",
    resourceId: resources.groups.portForwardGroupId,
    totalBytes: Math.round(7 * 1024 ** 3),
    billedGb: 7,
    pendingMilliCents: 0,
    updatedAt: nowDate(),
  });
  await insertAndGetId("traffic_billing_usage", {
    userId: usersSeed.pausedUserId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    totalBytes: Math.round(4 * 1024 ** 3),
    billedGb: 4,
    pendingMilliCents: 0,
    updatedAt: nowDate(),
  });

  await insertAndGetId("traffic_billing_rule_usage", {
    userId: usersSeed.activeUserId,
    ruleId: rules.userRuleIds.activeUserRuleId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    totalBytes: Math.round(18 * 1024 ** 3),
    billedGb: 18,
    pendingMilliCents: 0,
    settled: true,
    updatedAt: nowDate(),
  });
  await insertAndGetId("traffic_billing_rule_usage", {
    userId: usersSeed.pausedUserId,
    ruleId: rules.userRuleIds.pausedUserRuleId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    totalBytes: Math.round(4 * 1024 ** 3),
    billedGb: 4,
    pendingMilliCents: 0,
    settled: true,
    updatedAt: nowDate(),
  });

  await insertAndGetId("traffic_billing_records", {
    userId: usersSeed.activeUserId,
    ruleId: rules.userRuleIds.activeUserRuleId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    bytes: Math.round(18 * 1024 ** 3),
    billedGb: 18,
    pricePerGbCents: 280,
    pricePerGbMilliCents: 280_000,
    multiplier: 100,
    amountCents: 5_040,
    balanceAfterCents: 12_800,
    createdAt: daysFromNow(-1),
  });
  await insertAndGetId("traffic_billing_records", {
    userId: usersSeed.pausedUserId,
    ruleId: rules.userRuleIds.pausedUserRuleId,
    resourceType: "tunnel",
    resourceId: resources.tunnels.primaryTunnelId,
    bytes: Math.round(4 * 1024 ** 3),
    billedGb: 4,
    pricePerGbCents: 100,
    pricePerGbMilliCents: 100_000,
    multiplier: 100,
    amountCents: 400,
    balanceAfterCents: 0,
    createdAt: daysFromNow(-2),
  });

  await insertAndGetId("redemption_codes", {
    code: "DEV-PLAN-2026",
    type: "plan",
    planId: catalog.starterPlanId,
    durationDays: 30,
    amountCents: 0,
    startsAt: daysFromNow(-5),
    expiresAt: daysFromNow(30),
    isActive: true,
    createdByUserId: usersSeed.adminId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const redeemedCodeId = await insertAndGetId("redemption_codes", {
    code: "DEV-BALANCE-USED",
    type: "balance",
    amountCents: 5000,
    startsAt: daysFromNow(-90),
    expiresAt: daysFromNow(30),
    isActive: true,
    usedByUserId: usersSeed.expiredUserId,
    usedAt: daysFromNow(-40),
    createdByUserId: usersSeed.adminId,
    createdAt: daysFromNow(-90),
    updatedAt: daysFromNow(-40),
  });
  await insertAndGetId("balance_transactions", {
    userId: usersSeed.expiredUserId,
    type: "redeem",
    amountCents: 5000,
    balanceAfterCents: 5000,
    description: "Redeemed DEV-BALANCE-USED",
    operatorUserId: usersSeed.adminId,
    redemptionCodeId: redeemedCodeId,
    createdAt: daysFromNow(-40),
  });

  const starterDiscountId = await insertAndGetId("discount_codes", {
    code: "DEVSTART25",
    discountType: "percent",
    discountValue: 25,
    maxUses: 50,
    usedCount: 6,
    startsAt: daysFromNow(-15),
    expiresAt: daysFromNow(15),
    isActive: true,
    createdByUserId: usersSeed.adminId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  const proDiscountId = await insertAndGetId("discount_codes", {
    code: "DEVPRO500",
    discountType: "amount",
    discountValue: 500,
    maxUses: 10,
    usedCount: 2,
    startsAt: daysFromNow(-30),
    expiresAt: daysFromNow(60),
    isActive: true,
    createdByUserId: usersSeed.adminId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
  for (const row of [
    { discountCodeId: starterDiscountId, planId: catalog.starterPlanId },
    { discountCodeId: proDiscountId, planId: catalog.proPlanId },
  ]) {
    await insertAndGetId("discount_code_plans", {
      ...row,
      createdAt: nowDate(),
    });
  }

  await insertAndGetId("announcement_reads", {
    announcementId: catalog.announcementIds.normalAnnouncementId,
    userId: usersSeed.activeUserId,
    dismissedAt: minutesAgo(40),
  });
  await insertAndGetId("announcement_reads", {
    announcementId: catalog.announcementIds.normalAnnouncementId,
    userId: usersSeed.pausedUserId,
    dismissedAt: minutesAgo(20),
  });
}

async function seedForwardTests(usersSeed: DevUsers, rules: DevRules, hostIds: number[]) {
  for (const test of [
    {
      ruleId: rules.adminRuleIds[0],
      hostId: hostIds[0],
      userId: usersSeed.adminId,
      status: "success",
      listenOk: true,
      targetReachable: true,
      forwardOk: true,
      latencyMs: 28,
      message: "Forward test succeeded on the primary path.",
      createdAt: minutesAgo(12),
      updatedAt: minutesAgo(12),
    },
    {
      ruleId: rules.userRuleIds.activeUserRuleId,
      hostId: hostIds[1],
      userId: usersSeed.activeUserId,
      status: "failed",
      listenOk: true,
      targetReachable: false,
      forwardOk: false,
      latencyMs: null,
      message: "Target endpoint rejected the last probe from the dev seed.",
      createdAt: minutesAgo(45),
      updatedAt: minutesAgo(44),
    },
    {
      ruleId: rules.userRuleIds.pausedUserRuleId,
      hostId: hostIds[2],
      userId: usersSeed.pausedUserId,
      status: "timeout",
      listenOk: false,
      targetReachable: false,
      forwardOk: false,
      latencyMs: null,
      message: "Traffic billing pause demo intentionally times out.",
      createdAt: minutesAgo(80),
      updatedAt: minutesAgo(78),
    },
    {
      ruleId: rules.userRuleIds.expiredUserRuleId,
      hostId: hostIds[3],
      userId: usersSeed.expiredUserId,
      status: "pending",
      listenOk: false,
      targetReachable: false,
      forwardOk: false,
      latencyMs: null,
      message: "Pending check for an expired account sample.",
      createdAt: minutesAgo(4),
      updatedAt: minutesAgo(4),
    },
  ]) {
    await insertAndGetId("forward_tests", test);
  }
}

async function seedSettings() {
  await setSettings({
    setupDataChoice: "new-panel",
    siteTitle: "ForwardX Dev",
    registrationEnabled: "true",
    storeEnabled: "true",
    trafficBillingEnabled: "true",
    redemptionEnabled: "true",
    discountEnabled: "true",
    lookingGlassUserEnabled: "true",
    publicHostMonitorEnabled: "true",
    publicHostMonitorPath: "dev",
    publicHostMonitorTitle: "ForwardX Dev Host Monitor",
    latestAgentVersion: AGENT_VERSION,
    agentVersion: AGENT_VERSION,
    telegramBotEnabled: "false",
    systemAnnouncementEnabled: "true",
    allowMultiDeviceLogin: "true",
  });
}

async function seedHostAvailability(hostIds: number[]) {
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  for (const [hostIndex, hostId] of hostIds.entries()) {
    for (let day = 29; day >= 0; day--) {
      const startAt = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - day).getTime() / 1000);
      const endAt = Math.min(nowSec, Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - day + 1).getTime() / 1000));
      const outageStart = startAt + Math.floor((endAt - startAt) / 3);
      const duration = (day + hostIndex) % 7 === 0 ? 3000 : (day + hostIndex) % 5 === 0 ? 300 : 20;
      const outageEnd = Math.min(endAt, outageStart + duration);
      for (const [index, row] of [
        { online: 1, offlineIncident: 0, startAt, endAt: outageStart },
        { online: 0, offlineIncident: 1, startAt: outageStart, endAt: outageEnd },
        { online: 1, offlineIncident: 0, startAt: outageEnd, endAt },
      ].entries()) {
        if (row.endAt <= row.startAt) continue;
        await insertAndGetId("host_availability_intervals", { observationKey: `dev-${hostId}-${day}-${index}`, hostId, ...row });
      }
    }
  }
}

async function seedOperationsData(hostIds: number[], resources: DevResources) {
  const now = Math.floor(Date.now() / 1000), today = operationsDay(now);
  const rules = await queryRaw<any>(`SELECT r.*, h.name AS hostName, g.name AS groupName, t.name AS tunnelName
    FROM forward_rules r LEFT JOIN hosts h ON h.id = r.hostId
    LEFT JOIN forward_groups g ON g.id = r.forwardGroupId LEFT JOIN tunnels t ON t.id = r.tunnelId
    WHERE r.isForwardGroupTemplate = 0 AND r.forwardGroupRuleId IS NULL ORDER BY r.id LIMIT 24`);
  if (!rules.length) return;
  // Reserved documentation ranges only. Locations are synthetic cached
  // fixtures, never inferred from the IPs or looked up over the network.
  const regions = ["广东", "浙江", "江苏", "北京", "上海", "山东", "四川", "湖北", "福建", "河南",
    "湖南", "河北", "安徽", "陕西", "重庆", "辽宁", "广西", "云南", "香港", "台湾"];
  const sources = Array.from({ length: 84 }, (_, index) => ({
    ip: index === 83 ? "2001:db8::84" : `${["192.0.2", "198.51.100", "203.0.113"][index % 3]}.${index + 1}`,
    region: index < 80 ? regions[Math.floor(index * index / (80 * 80) * regions.length)] : "",
    country: index < 80 ? "CN" : index === 80 ? "US" : index === 81 ? "JP" : "ZZ",
  }));
  await withDatabaseTransaction(async () => {
    for (const source of sources) {
      await insertAndGetId("ip_geo_cache", {
        address: source.ip, resolvedAddress: source.ip, geoCountryCode: source.country,
        geoRegion: source.region, expiresAt: now + 31 * 86400,
      });
    }
    for (let day = 29; day >= 0; day--) {
      const dayStart = today - day * 86400;
      const lastSeen = Math.min(now, dayStart + 22 * 3600);
      // Repeatable daily variation with a weekly peak and upward trend.
      const factor = (0.65 + (29 - day) / 55) * (1 + Math.sin(day * 0.8) * 0.23);
      for (const [index, rule] of rules.entries()) {
        const resourceKey = rule.forwardGroupId ? `group:${rule.forwardGroupId}` : rule.tunnelId ? `tunnel:${rule.tunnelId}` : `host:${rule.hostId}`;
        await insertAndGetId("operations_traffic_daily", {
          dayStart, ruleId: rule.id, hostId: rule.hostId, userId: rule.userId, logicalRuleId: rule.id,
          resourceKey, ruleName: rule.name, hostName: rule.hostName || "Dev host",
          resourceName: rule.groupName || rule.tunnelName || rule.hostName || "Dev resource",
          bytesIn: Math.round((0.7 + (rules.length - index) * 0.28) * factor * 1024 ** 3),
          bytesOut: Math.round((1.1 + (rules.length - index) * 0.53) * factor * 1024 ** 3),
          connections: Math.round((1500 + index * 173) * factor),
        });
      }
      for (const [index, source] of sources.entries()) {
        // A few IPs touch multiple rules to exercise the details dialog.
        for (let link = 0; link < (index < 6 ? 2 : 1); link++) {
          const rule = rules[(index + link) % rules.length];
          const known = index !== 82;
          await insertAndGetId("operations_source_daily", {
            dayStart, ruleId: rule.id, hostId: rule.hostId, ip: source.ip, userId: rule.userId,
            logicalRuleId: rule.id, lastSeen,
            bytesIn: known ? Math.round((12 + (84 - index) * 2.4) * factor * 1024 ** 2) : 0,
            bytesOut: known ? Math.round((30 + (84 - index) * 5.8) * factor * 1024 ** 2) : 0,
            knownSamples: known ? 24 + index % 12 : 0, unknownSamples: index % 11 === 0 || !known ? 3 : 0,
          });
        }
      }
      for (const [index, type] of ["auto_switch", "recovered"].entries()) {
        await insertAndGetId("forward_group_events", {
          groupId: resources.groups.failoverGroupId, type,
          message: index ? "[Demo] Primary entry recovered; traffic returned to the preferred route."
            : "[Demo] Health check failed; traffic switched to the standby entry.",
          createdAt: Math.max(dayStart, lastSeen - (index ? 60 : 300)),
        });
      }
    }
    for (const [index, hostId] of hostIds.entries()) {
      await insertAndGetId("operations_source_status", { hostId,
        status: ["sampled", "sampled", "limited", "unavailable"][index % 4], lastSeen: now - index * 17 });
    }
  });
  await setSetting("operationsSourceAnalytics", "true");
}

async function seedOperationsFinanceData(accounts: DevUsers, catalog: DevCatalog) {
  const now = Math.floor(Date.now()/1000), today = operationsDay(now);
  for (const userId of [accounts.adminId,accounts.activeUserId]) {
    let balance = 0;
    for (let day=29;day>=0;day--) {
      const at = Math.min(now-30,today-day*86400+10*3600);
      const orderNo = `DEV-OPS-${userId}-${day}`;
      await insertAndGetId("payment_orders", {userId,outTradeNo:orderNo,provider:"easypay",paymentType:day%2 ? "alipay" : "wxpay",orderType:"balance",subject:"Demo wallet top-up",status:"completed",currency:"CNY",amountCents:5000,paidAt:at,createdAt:at-60,updatedAt:at});
      for (const [type,delta] of [["payment",5000],["purchase",-1800],["traffic_billing",-250],...(day%7 === 0 ? [["traffic_addon_purchase",-900]] : [])] as Array<[string,number]>) {
        balance+=delta;
        await insertAndGetId("balance_transactions",{userId,type,amountCents:delta,balanceAfterCents:balance,description:"Demo operations billing",paymentOrderNo:type === "payment" ? orderNo : null,createdAt:at+1});
      }
      if(day%3 === 0) await insertAndGetId("payment_orders",{userId,outTradeNo:`${orderNo}-PLAN`,provider:"easypay",paymentType:"alipay",orderType:"plan",planId:catalog.starterPlanId,subject:"Demo online plan purchase",status:"completed",currency:"CNY",amountCents:3900,paidAt:at+2,createdAt:at-60,updatedAt:at+2});
    }
    for(const status of ["pending","failed","cancelled"]) await insertAndGetId("payment_orders",{userId,outTradeNo:`DEV-OPS-${userId}-${status}`,provider:"easypay",paymentType:"wxpay",orderType:"balance",subject:"Demo unpaid order",status,currency:"CNY",amountCents:2000,createdAt:now-20,updatedAt:now-20});
    for(const [type,delta] of [["admin_recharge",1000],["redeem",500]] as const) {
      balance+=delta;
      await insertAndGetId("balance_transactions",{userId,type,amountCents:delta,balanceAfterCents:balance,description:"Demo manual or redeemed credit",createdAt:now-10});
    }
    await executeRaw('UPDATE users SET balanceCents=? WHERE id=?',[balance,userId]);
  }
  await insertAndGetId("user_subscriptions",{userId:accounts.adminId,planId:catalog.starterPlanId,source:"payment",status:"active",startedAt:now-60,createdAt:now-60,expiresAt:now+29*86400});
}

async function seedDevPaymentConfig() {
  if (await getSetting("paymentConfig")) return;
  // Development-only fixture. The gateway uses the reserved .invalid domain so orders cannot reach a real payment service.
  await setSetting("paymentConfig", JSON.stringify({
    enabled: true,
    productName: "ForwardX Dev",
    gmpay: {
      enabled: true,
      apiBase: "https://epusdt.dev.forwardx.invalid",
      pid: "DEV-EPUSDT-10001",
      secretKey: "dev-only-not-a-real-payment-secret",
      network: "tron",
      networks: ["tron", "polygon"],
      signatureAlgorithm: "hmac-sha256",
    },
  }));
}
export async function seedDevPanelData() {
  if (!isDevPanelMode()) return;
  const db = await getDb();
  if (!db) return;

  // Keep the payment fixture available on already-seeded development databases too.
  await seedDevPaymentConfig();

  // Watch-mode restarts must not wipe tickets, rules or settings being debugged.
  if (await getSetting("devPanelSeededAt")) {
    await ensureDevReverseTunnelDemo();
    await seedDevHostIpv6Entries();
    await seedDevHistoryTrend();
    seedDevStreamUnlockResults(await queryRaw<{ id: number; geoCountryCode: string; ip: string; ipv4: string; ipv6: string }>(
      "SELECT id, geoCountryCode, ip, ipv4, ipv6 FROM hosts ORDER BY sortOrder, id",
    ));
    console.log("[DevPanel] Reusing existing local development data");
    return;
  }

  const adminId = await ensureDevAdmin();
  await clearDevData();

  const usersSeed = await seedUsers(adminId);
  const hostIds = await seedHosts(adminId);
  await seedDevHostIpv6Entries();
  await seedAgentTokens(adminId, hostIds);
  await seedHostGroups(adminId, hostIds);
  await seedHostMetrics(hostIds);
  await seedHostAvailability(hostIds);
  const resources = await seedTunnelsAndGroups(adminId, hostIds);
  const rules = await seedRules(hostIds, resources, usersSeed);
  await seedProbeServices(adminId, hostIds);
  const catalog = await seedCatalog(adminId, resources, hostIds);
  await seedUserState(usersSeed, hostIds, resources, rules, catalog);
  await seedForwardTests(usersSeed, rules, hostIds);
  await seedSettings();
  await seedOperationsData(hostIds, resources);
  await seedOperationsFinanceData(usersSeed, catalog);
  await seedDevHistoryTrend();
  seedDevStreamUnlockResults(await queryRaw<{ id: number; geoCountryCode: string; ip: string; ipv4: string; ipv6: string }>(
    "SELECT id, geoCountryCode, ip, ipv4, ipv6 FROM hosts ORDER BY sortOrder, id",
  ));
  await setSetting("devPanelSeededAt", new Date().toISOString());

  console.log(`[DevPanel] Seeded local development data as ${DEV_ADMIN_USERNAME}`);
}
