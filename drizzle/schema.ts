import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { DEFAULT_PLAN_ORDER_TIMEOUT_MINUTES } from "../shared/planPurchase";
import {
  bigint as mysqlBigint,
  boolean as mysqlBoolean,
  customType,
  int as mysqlInt,
  double as mysqlDouble,
  longtext as mysqlLongText,
  mysqlTable,
  serial as mysqlSerial,
  text as mysqlText,
  varchar as mysqlVarchar,
} from "drizzle-orm/mysql-core";
import {
  integer as sqliteInteger,
  real as sqliteReal,
  sqliteTable,
  text as sqliteText,
} from "drizzle-orm/sqlite-core";
import {
  bigint as pgBigint,
  bigserial as pgBigSerial,
  boolean as pgBoolean,
  customType as pgCustomType,
  integer as pgInteger,
  doublePrecision as pgDouble,
  pgTable,
  text as pgText,
  varchar as pgVarchar,
} from "drizzle-orm/pg-core";

/**
 * MySQL schema for ForwardX.
 *
 * Notes:
 * - Time fields are stored as Unix epoch seconds to keep compatibility with the
 *   existing API shape. Drizzle maps them to JS Date values for application code.
 * - Booleans are mapped by mysql-core boolean() so app code stays clean.
 * - All `id` fields are auto-incrementing primary keys.
 */

export type DatabaseDialect = "mysql" | "sqlite" | "postgresql";

function readConfiguredDialect(): DatabaseDialect {
  const explicit = (process.env.DATABASE_TYPE || process.env.DB_TYPE || "").toLowerCase();
  if (explicit === "sqlite" || explicit === "mysql" || explicit === "postgresql" || explicit === "postgres" || explicit === "pg") {
    return explicit === "postgres" || explicit === "pg" ? "postgresql" : explicit;
  }
  const candidates = [
    process.env.DATABASE_CONFIG_PATH || "",
    process.env.DB_CONFIG_PATH || "",
    "/data/database.json",
    path.resolve(process.cwd(), "data", "database.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const type = String(parsed?.type || "").toLowerCase();
      if (type === "sqlite" || type === "mysql" || type === "postgresql" || type === "postgres" || type === "pg") {
        return type === "postgres" || type === "pg" ? "postgresql" : type;
      }
    } catch {
      // dbRuntime reports malformed config with a useful setup error.
    }
  }
  if (process.env.SQLITE_PATH && fs.existsSync(process.env.SQLITE_PATH)) return "sqlite";
  return "mysql";
}

export const SCHEMA_DIALECT: DatabaseDialect = readConfiguredDialect();
const isSqliteDialect = SCHEMA_DIALECT === "sqlite";
const isPostgresqlDialect = SCHEMA_DIALECT === "postgresql";

const table = (name: string, columns: any): any =>
  isSqliteDialect ? sqliteTable(name, columns) : isPostgresqlDialect ? pgTable(name, columns) : mysqlTable(name, columns);
const serial = (name: string): any =>
  isSqliteDialect
    ? sqliteInteger(name).primaryKey({ autoIncrement: true })
    : isPostgresqlDialect
      ? pgBigSerial(name, { mode: "number" }).primaryKey()
      : mysqlSerial(name);
const text = (name: string): any => (isSqliteDialect ? sqliteText(name) : isPostgresqlDialect ? pgText(name) : mysqlText(name));
const longtext = (name: string): any => (isSqliteDialect ? sqliteText(name) : isPostgresqlDialect ? pgText(name) : mysqlLongText(name));
const varchar = (name: string, config: { length: number }): any =>
  isSqliteDialect ? sqliteText(name) : isPostgresqlDialect ? pgVarchar(name, config) : mysqlVarchar(name, config);
const int = (name: string): any => (isSqliteDialect ? sqliteInteger(name) : isPostgresqlDialect ? pgInteger(name) : mysqlInt(name));
const real = (name: string): any => (isSqliteDialect ? sqliteReal(name) : isPostgresqlDialect ? pgDouble(name) : mysqlDouble(name));
const boolean = (name: string): any =>
  isSqliteDialect ? sqliteInteger(name, { mode: "boolean" }) : isPostgresqlDialect ? pgBoolean(name) : mysqlBoolean(name);
const bigint = (name: string, config?: { mode?: "number" }): any =>
  isSqliteDialect ? sqliteInteger(name) : isPostgresqlDialect ? pgBigint(name, config as any) : mysqlBigint(name, config as any);
const nowDefault = () => (isSqliteDialect ? sql`(unixepoch())` : isPostgresqlDialect ? sql`(EXTRACT(EPOCH FROM NOW())::INT)` : sql`(UNIX_TIMESTAMP())`);

const mysqlEpoch = customType<{ data: Date; driverData: number | string | null }>({
  dataType() {
    return "int";
  },
  fromDriver(value) {
    if (value === null || value === undefined || value === "") return null as any;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null as any;
    return new Date(n * 1000);
  },
  toDriver(value) {
    if (!value) return null;
    return Math.floor(value.getTime() / 1000);
  },
});

const postgresEpoch = pgCustomType<{ data: Date; driverData: number | string | null }>({
  dataType() {
    return "int";
  },
  fromDriver(value) {
    if (value === null || value === undefined || value === "") return null as any;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null as any;
    return new Date(n * 1000);
  },
  toDriver(value) {
    if (!value) return null;
    return Math.floor(value.getTime() / 1000);
  },
});

const epoch = (name: string): any =>
  isSqliteDialect
    ? sqliteInteger(name, { mode: "timestamp" })
    : isPostgresqlDialect
      ? postgresEpoch(name)
    : mysqlEpoch(name);

export const users = table("users", {
  id: serial("id"),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  googleSubject: varchar("googleSubject", { length: 255 }).unique(),
  googleEmail: varchar("googleEmail", { length: 254 }),
  googleLinkedAt: epoch("googleLinkedAt"),
  name: text("name"),
  email: text("email"),
  emailVerified: boolean("emailVerified").notNull().default(false),
  emailVerifiedAt: epoch("emailVerifiedAt"),
  displayRemark: text("displayRemark"),
  avatar: text("avatar"),
  avatarChangeDay: varchar("avatarChangeDay", { length: 16 }),
  avatarChangeCount: int("avatarChangeCount").notNull().default(0),
  role: varchar("role", { length: 32 }).notNull().default("user"), // 'user' | 'admin'
  accountEnabled: boolean("accountEnabled").notNull().default(true),
  // ===== 权限控制 =====
  canAddRules: boolean("canAddRules").notNull().default(false), // 是否允许添加转发规则
  forwardAccessPauseReason: varchar("forwardAccessPauseReason", { length: 64 }),
  maxRules: int("maxRules").notNull().default(0),       // 最大规则条数，0 = 不限制
  maxPorts: int("maxPorts").notNull().default(0),       // 最大端口数，0 = 不限制（与 maxRules 相同概念，但可独立控制）
  // 允许使用的转发方式，逗号分隔，如 "iptables,realm,socat"；null 或空串 = 全部允许
  allowedForwardTypes: text("allowedForwardTypes"),
  allowForwardXTunnel: boolean("allowForwardXTunnel").notNull().default(false),
  gostRateLimitIn: int("gostRateLimitIn").notNull().default(0),
  gostRateLimitOut: int("gostRateLimitOut").notNull().default(0),
  maxConnections: int("maxConnections").notNull().default(0),
  maxIPs: int("maxIPs").notNull().default(0),
  manualCanAddRules: boolean("manualCanAddRules").notNull().default(false),
  manualMaxRules: int("manualMaxRules").notNull().default(0),
  manualMaxPorts: int("manualMaxPorts").notNull().default(0),
  manualMaxConnections: int("manualMaxConnections").notNull().default(0),
  manualMaxIPs: int("manualMaxIPs").notNull().default(0),
  manualAllowForwardXTunnel: boolean("manualAllowForwardXTunnel").notNull().default(false),
  manualGostRateLimitIn: int("manualGostRateLimitIn").notNull().default(0),
  manualGostRateLimitOut: int("manualGostRateLimitOut").notNull().default(0),
  dynamicRateLimitActive: boolean("dynamicRateLimitActive").notNull().default(false),
  dynamicRateLimitMbps: int("dynamicRateLimitMbps").notNull().default(0),
  dynamicRateLimitChangedAt: epoch("dynamicRateLimitChangedAt"),
  manualTrafficLimit: bigint("manualTrafficLimit", { mode: "number" }).notNull().default(0),
  manualExpiresAt: epoch("manualExpiresAt"),
  balanceCents: bigint("balanceCents", { mode: "number" }).notNull().default(0),
  // ===== 流量管理字段 =====
  trafficLimit: bigint("trafficLimit", { mode: "number" }).notNull().default(0),           // 流量额度（字节），0 = 不限制
  trafficUsed: bigint("trafficUsed", { mode: "number" }).notNull().default(0),             // 已用流量（字节）
  // 按量计费统计的显示基线；不修改按量计费累计/结算表。
  trafficBillingResetBytes: bigint("trafficBillingResetBytes", { mode: "number" }).notNull().default(0),
  expiresAt: epoch("expiresAt"),               // 到期时间，null = 永不过期
  trafficAutoReset: boolean("trafficAutoReset").notNull().default(false), // 月度自动重置开关
  trafficResetDay: int("trafficResetDay").notNull().default(1),     // 每月重置日（1-28）
  lastTrafficReset: epoch("lastTrafficReset"), // 上次重置时间
  // Automatic billing cycles use an independent marker so a manual reset
  // cannot suppress the scheduled reset for the same month.
  lastAutoTrafficReset: epoch("lastAutoTrafficReset"),
  telegramId: text("telegramId").unique(),
  supportTicketNotificationSubscribed: boolean("supportTicketNotificationSubscribed").notNull().default(true),
  animationsEnabled: boolean("animationsEnabled").notNull().default(true),
  animationLevel: text("animationLevel"),
  ruleTableLayout: text("ruleTableLayout"),
  hostTableLayout: text("hostTableLayout"),
  discordId: varchar("discordId", { length: 32 }).unique(),
  discordUsername: text("discordUsername"),
  discordLinkedAt: epoch("discordLinkedAt"),
  discordLastSeenAt: epoch("discordLastSeenAt"),
  discordAnnouncementSubscribed: boolean("discordAnnouncementSubscribed").notNull().default(false),
  discordBindCode: varchar("discordBindCode", { length: 64 }).unique(),
  discordBindCodeExpiresAt: epoch("discordBindCodeExpiresAt"),
  discordLoginCode: varchar("discordLoginCode", { length: 64 }).unique(),
  discordLoginCodeExpiresAt: epoch("discordLoginCodeExpiresAt"),
  telegramUsername: text("telegramUsername"),
  telegramFirstName: text("telegramFirstName"),
  telegramLastName: text("telegramLastName"),
  telegramLinkedAt: epoch("telegramLinkedAt"),
  telegramLastSeenAt: epoch("telegramLastSeenAt"),
  telegramAnnouncementSubscribed: boolean("telegramAnnouncementSubscribed").notNull().default(false),
  telegramBindCode: text("telegramBindCode").unique(),
  telegramBindCodeExpiresAt: epoch("telegramBindCodeExpiresAt"),
  telegramLoginCode: text("telegramLoginCode").unique(),
  telegramLoginCodeExpiresAt: epoch("telegramLoginCodeExpiresAt"),
  twoFactorEnabled: boolean("twoFactorEnabled").notNull().default(false),
  twoFactorSecret: text("twoFactorSecret"),
  twoFactorEnabledAt: epoch("twoFactorEnabledAt"),
  browserSessionToken: text("browserSessionToken"),
  mobileSessionToken: text("mobileSessionToken"),
  telegramSessionToken: text("telegramSessionToken"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
  lastSignedIn: epoch("lastSignedIn").notNull().default(nowDefault()),
});
export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

export const authSessions = table("auth_sessions", {
  id: serial("id"),
  sid: varchar("sid", { length: 80 }).notNull().unique(),
  userId: int("userId").notNull(),
  kind: varchar("kind", { length: 32 }).notNull().default("browser"),
  expiresAt: epoch("expiresAt").notNull(),
  revokedAt: epoch("revokedAt"),
  revokeReason: varchar("revokeReason", { length: 64 }),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  lastSeenAt: epoch("lastSeenAt").notNull().default(nowDefault()),
});
export type AuthSession = typeof authSessions.$inferSelect;
export type InsertAuthSession = typeof authSessions.$inferInsert;

export const hosts = table("hosts", {
  id: serial("id"),
  name: text("name").notNull(),
  ip: text("ip").notNull(),
  ipv4: text("ipv4"),
  ipv6: text("ipv6"),
  ipv4Addresses: text("ipv4Addresses"),
  ipv6Addresses: text("ipv6Addresses"),
  preferredIpv4: text("preferredIpv4"),
  preferredIpv6: text("preferredIpv6"),
  hostType: varchar("hostType", { length: 32 }).notNull().default("slave"), // 'master' | 'slave'
  agentToken: text("agentToken"),
  agentPanelUrlEnabled: boolean("agentPanelUrlEnabled").notNull().default(false),
  agentPanelUrl: text("agentPanelUrl"),
  agentInstallationId: varchar("agentInstallationId", { length: 64 }),
  // 用户自定义的入口 IP/域名，为空时回退使用 ip
  entryIp: text("entryIp"),
  // 隧道链路使用的内网/专用入口地址（可选）
  tunnelEntryIp: text("tunnelEntryIp"),
  osInfo: text("osInfo"),
  cpuInfo: text("cpuInfo"),
  memoryTotal: bigint("memoryTotal", { mode: "number" }),
  agentVersion: text("agentVersion"),
  mimicAvailable: boolean("mimicAvailable"),
  mimicVersion: text("mimicVersion"),
  mimicStatus: varchar("mimicStatus", { length: 64 }),
  mimicMessage: text("mimicMessage"),
  mimicCheckedAt: epoch("mimicCheckedAt"),
  mimicRuntimeStatus: varchar("mimicRuntimeStatus", { length: 32 }),
  mimicRuntimeMessage: text("mimicRuntimeMessage"),
  mimicRuntimeCheckedAt: epoch("mimicRuntimeCheckedAt"),
  agentBootId: varchar("agentBootId", { length: 128 }),
  agentBootedAt: epoch("agentBootedAt"),
  agentProcessId: int("agentProcessId"),
  agentProcessStartedAt: epoch("agentProcessStartedAt"),
  agentLastReceivedRevision: bigint("agentLastReceivedRevision", { mode: "number" }).notNull().default(0),
  agentLastAppliedRevision: bigint("agentLastAppliedRevision", { mode: "number" }).notNull().default(0),
  agentLastReceivedHash: varchar("agentLastReceivedHash", { length: 64 }),
  agentLastAppliedHash: varchar("agentLastAppliedHash", { length: 64 }),
  agentRecoveryStartedAt: epoch("agentRecoveryStartedAt"),
  agentRecoveryCompletedAt: epoch("agentRecoveryCompletedAt"),
  agentRecoveryExpected: int("agentRecoveryExpected").notNull().default(0),
  agentRecoveryReady: int("agentRecoveryReady").notNull().default(0),
  agentUpgradeId: text("agentUpgradeId"),
  agentUpgradeState: text("agentUpgradeState"),
  agentUpgradeAfter: text("agentUpgradeAfter"),
  agentUpgradeFinishedAt: epoch("agentUpgradeFinishedAt"),
  agentRecoveryProgressAt: epoch("agentRecoveryProgressAt"),
  agentPendingActions: int("agentPendingActions"),
  agentReadyRules: int("agentReadyRules"),
  agentExpectedRules: int("agentExpectedRules"),
  agentUpgradeRequested: boolean("agentUpgradeRequested").notNull().default(false),
  agentUpgradeTargetVersion: text("agentUpgradeTargetVersion"),
  agentUpgradeReleaseVersion: text("agentUpgradeReleaseVersion"),
  agentUpgradeRequestedAt: epoch("agentUpgradeRequestedAt"),
  purchasedAt: epoch("purchasedAt"),
  stoppedAt: epoch("stoppedAt"),
  renewalCostCents: bigint("renewalCostCents", { mode: "number" }),
  renewalCurrency: varchar("renewalCurrency", { length: 3 }),
  // Host billing calendar. The legacy stoppedAt value remains the source of
  // truth; these fields only control optional automatic cycle extension.
  billingCycleMonths: int("billingCycleMonths").notNull().default(1),
  billingMonth: int("billingMonth").notNull().default(1),
  billingDay: int("billingDay").notNull().default(1),
  expiryHandling: varchar("expiryHandling", { length: 24 }).notNull().default("none"),
  trafficLimit: bigint("trafficLimit", { mode: "number" }).notNull().default(0),
  trafficMeasureMode: varchar("trafficMeasureMode", { length: 16 }).notNull().default("both"),
  trafficFailoverEnabled: boolean("trafficFailoverEnabled").notNull().default(false),
  trafficFailoverThresholdPercent: int("trafficFailoverThresholdPercent").notNull().default(100),
  // Derived from host_traffic_counters; never changes the configured membership.
  trafficFailoverExcluded: boolean("trafficFailoverExcluded").notNull().default(false),
  trafficShutdownEnabled: boolean("trafficShutdownEnabled").notNull().default(false),
  trafficShutdownThresholdPercent: int("trafficShutdownThresholdPercent").notNull().default(100),
  trafficShutdownTriggered: boolean("trafficShutdownTriggered").notNull().default(false),
  hostStatusNotifyEnabled: boolean("hostStatusNotifyEnabled").notNull().default(true),
  resourceAlertConfig: text("resourceAlertConfig"),
  telegramTrafficAlertEnabled: boolean("telegramTrafficAlertEnabled").notNull().default(false),
  trafficAlertThresholdPercent: int("trafficAlertThresholdPercent").notNull().default(20),
  telegramRenewalReminderEnabled: boolean("telegramRenewalReminderEnabled").notNull().default(false),
  renewalReminderDays: int("renewalReminderDays").notNull().default(3),
  trafficAutoReset: boolean("trafficAutoReset").notNull().default(false),
  trafficResetDay: int("trafficResetDay").notNull().default(1),
  lastTrafficReset: epoch("lastTrafficReset"),
  ddnsEnabled: boolean("ddnsEnabled").notNull().default(false),
  ddnsDomain: text("ddnsDomain"),
  ddnsRecordType: varchar("ddnsRecordType", { length: 8 }).notNull().default("A"),
  ddnsIpVersion: varchar("ddnsIpVersion", { length: 8 }).notNull().default("ipv4"),
  ddnsAddressMode: varchar("ddnsAddressMode", { length: 16 }).notNull().default("primary"),
  lastDdnsValue: text("lastDdnsValue"),
  lastDdnsAt: epoch("lastDdnsAt"),
  lastDdnsError: text("lastDdnsError"),
  networkInterface: text("networkInterface"),
  sortOrder: int("sortOrder").notNull().default(0),
  geoCountryCodeOverride: varchar("geoCountryCodeOverride", { length: 2 }),
  geoCountryCode: varchar("geoCountryCode", { length: 8 }),
  geoCountryName: text("geoCountryName"),
  geoRegion: text("geoRegion"),
  geoEmoji: varchar("geoEmoji", { length: 16 }),
  geoLatitudeMicro: int("geoLatitudeMicro"),
  geoLongitudeMicro: int("geoLongitudeMicro"),
  geoUpdatedAt: epoch("geoUpdatedAt"),
  // ===== 端口区间限制 =====
  portRangeStart: int("portRangeStart"),  // 允许转发的起始端口，null = 不限制
  portRangeEnd: int("portRangeEnd"),      // 允许转发的结束端口，null = 不限制
  portAllowlist: text("portAllowlist"),    // 逗号分隔的额外允许端口和区间
  blockHttp: boolean("blockHttp").notNull().default(false),
  blockSocks: boolean("blockSocks").notNull().default(false),
  blockTls: boolean("blockTls").notNull().default(false),
  isOnline: boolean("isOnline").notNull().default(false),
  lastHeartbeat: epoch("lastHeartbeat"),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type Host = typeof hosts.$inferSelect;
export type InsertHost = typeof hosts.$inferInsert;

export const hostGroups = table("host_groups", {
  id: serial("id"),
  name: text("name").notNull(),
  isEnabled: boolean("isEnabled").notNull().default(true),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type HostGroup = typeof hostGroups.$inferSelect;
export type InsertHostGroup = typeof hostGroups.$inferInsert;

export const hostGroupMembers = table("host_group_members", {
  id: serial("id"),
  groupId: int("groupId").notNull(),
  hostId: int("hostId").notNull(),
  sortOrder: int("sortOrder").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type HostGroupMember = typeof hostGroupMembers.$inferSelect;
export type InsertHostGroupMember = typeof hostGroupMembers.$inferInsert;

export const aiBotWorkflows = table("ai_bot_workflows", {
  id: varchar("id", { length: 96 }).notNull().unique(),
  scopeKey: varchar("scopeKey", { length: 64 }).notNull(),
  status: varchar("status", { length: 32 }).notNull(),
  payload: longtext("payload").notNull(),
  result: longtext("result"),
  updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
});

export const ruleGroups = table("rule_groups", {
  id: serial("id"),
  userId: int("userId").notNull(),
  name: varchar("name", { length: 64 }).notNull(),
  sortOrder: int("sortOrder").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});

export const ruleGroupMembers = table("rule_group_members", {
  id: serial("id"),
  userId: int("userId").notNull(),
  ruleId: int("ruleId").notNull(),
  groupId: int("groupId").notNull(),
});

export const forwardRules = table("forward_rules", {
  id: serial("id"),
  hostId: int("hostId").notNull(),
  name: text("name").notNull(),
  forwardType: varchar("forwardType", { length: 32 }).notNull().default("iptables"), // 'iptables' | 'realm' | 'socat'
  protocol: varchar("protocol", { length: 16 }).notNull().default("both"), // 'tcp' | 'udp' | 'both'
  gostMode: varchar("gostMode", { length: 32 }).notNull().default("direct"), // 'direct' | 'reverse'
  gostRelayHost: text("gostRelayHost"),
  gostRelayPort: int("gostRelayPort"),
  tunnelId: int("tunnelId"),
  tunnelExitPort: int("tunnelExitPort"),
  forwardGroupId: int("forwardGroupId"),
  forwardGroupRuleId: int("forwardGroupRuleId"),
  forwardGroupMemberId: int("forwardGroupMemberId"),
  isForwardGroupTemplate: boolean("isForwardGroupTemplate").notNull().default(false),
  sourcePort: int("sourcePort").notNull(),
  targetIp: text("targetIp").notNull(),
  targetPort: int("targetPort").notNull(),
  rateLimitMbps: int("rateLimitMbps").notNull().default(0),
  maxConnections: int("maxConnections").notNull().default(0),
  maxIPs: int("maxIPs").notNull().default(0),
  trafficLimit: bigint("trafficLimit", { mode: "number" }).notNull().default(0),
  trafficMode: varchar("trafficMode", { length: 16 }).notNull().default("both"),
  expiresAt: epoch("expiresAt"),
  ruleLimitReason: varchar("ruleLimitReason", { length: 32 }),
  adminManaged: boolean("adminManaged").notNull().default(false),
  // Null until a quota is first configured. Logical-rule counters survive
  // managed-child replacement and are separate from graph/history resets.
  quotaUsedIn: bigint("quotaUsedIn", { mode: "number" }),
  quotaUsedOut: bigint("quotaUsedOut", { mode: "number" }),
  telegramErrorNotifyEnabled: boolean("telegramErrorNotifyEnabled").notNull().default(false),
  blockHttp: boolean("blockHttp").notNull().default(false),
  blockSocks: boolean("blockSocks").notNull().default(false),
  blockTls: boolean("blockTls").notNull().default(false),
  listenFamily: text("listenFamily"),
  targetFamily: text("targetFamily"),
  proxyProtocolReceive: boolean("proxyProtocolReceive").notNull().default(false),
  proxyProtocolSend: boolean("proxyProtocolSend").notNull().default(false),
  proxyProtocolExitReceive: boolean("proxyProtocolExitReceive").notNull().default(false),
  proxyProtocolExitSend: boolean("proxyProtocolExitSend").notNull().default(false),
  proxyProtocolVersion: int("proxyProtocolVersion").notNull().default(1),
  proxyProtocolOverride: int("proxyProtocolOverride"),
  tcpFastOpen: boolean("tcpFastOpen").notNull().default(false),
  udpOverTcp: boolean("udpOverTcp").notNull().default(false),
  udpOverTcpPort: int("udpOverTcpPort"),
  protocolBlockReason: text("protocolBlockReason"),
  isEnabled: boolean("isEnabled").notNull().default(true),
  failoverEnabled: boolean("failoverEnabled").notNull().default(false),
  failoverStrategy: varchar("failoverStrategy", { length: 32 }).notNull().default("fallback"),
  failoverTargets: text("failoverTargets"),
  failoverSeconds: int("failoverSeconds").notNull().default(60),
  recoverSeconds: int("recoverSeconds").notNull().default(120),
  autoFailback: boolean("autoFailback").notNull().default(true),
  disabledByTunnel: boolean("disabledByTunnel").notNull().default(false),
  disabledByGroup: boolean("disabledByGroup").notNull().default(false),
  disabledByUser: boolean("disabledByUser").notNull().default(false),
  isRunning: boolean("isRunning").notNull().default(false),
  pendingDelete: boolean("pendingDelete").notNull().default(false),
  runtimeDiagnostic: text("runtimeDiagnostic"),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardRule = typeof forwardRules.$inferSelect;
export type InsertForwardRule = typeof forwardRules.$inferInsert;

export const forwardGroups = table("forward_groups", {
  id: serial("id"),
  name: text("name").notNull(),
  remark: text("remark"),
  groupType: varchar("groupType", { length: 32 }).notNull().default("host"),
  groupMode: varchar("groupMode", { length: 32 }).notNull().default("failover"),
  exitStrategy: varchar("exitStrategy", { length: 32 }).notNull().default("round_robin"),
  entryGroupId: int("entryGroupId"),
  exitGroupId: int("exitGroupId"),
  forwardType: varchar("forwardType", { length: 32 }).notNull().default("iptables"),
  // Failover groups created before group-level runtime inheritance was
  // introduced keep their legacy template-driven child semantics until an
  // administrator explicitly saves the group.
  failoverRuntimeInheritanceEnabled: boolean("failoverRuntimeInheritanceEnabled").notNull().default(false),
  domain: text("domain"),
  recordType: varchar("recordType", { length: 16 }).notNull().default("A"),
  sourcePort: int("sourcePort").notNull().default(1),
  protocol: varchar("protocol", { length: 16 }).notNull().default("both"),
  targetIp: text("targetIp").notNull(),
  targetPort: int("targetPort").notNull().default(1),
  rateLimitMbps: int("rateLimitMbps").notNull().default(0),
  trafficMultiplier: int("trafficMultiplier").notNull().default(100), // 0.01x = 1, 1x = 100, 50x = 5000
  listenFamily: text("listenFamily"),
  targetFamily: text("targetFamily"),
  proxyProtocolReceive: boolean("proxyProtocolReceive").notNull().default(false),
  proxyProtocolSend: boolean("proxyProtocolSend").notNull().default(false),
  proxyProtocolExitReceive: boolean("proxyProtocolExitReceive").notNull().default(false),
  proxyProtocolExitSend: boolean("proxyProtocolExitSend").notNull().default(false),
  proxyProtocolVersion: int("proxyProtocolVersion").notNull().default(1),
  allowProxyProtocolOverride: boolean("allowProxyProtocolOverride").notNull().default(false),
  tcpFastOpen: boolean("tcpFastOpen").notNull().default(false),
  udpOverTcp: boolean("udpOverTcp").notNull().default(false),
  udpOverTcpPort: int("udpOverTcpPort"),
  failoverEnabled: boolean("failoverEnabled").notNull().default(false),
  failoverStrategy: varchar("failoverStrategy", { length: 32 }).notNull().default("fallback"),
  failoverTargets: text("failoverTargets"),
  failoverSeconds: int("failoverSeconds").notNull().default(60),
  recoverSeconds: int("recoverSeconds").notNull().default(120),
  chinaHealthCheckEnabled: boolean("chinaHealthCheckEnabled").notNull().default(false),
  chinaHealthCheckTarget: text("chinaHealthCheckTarget"),
  telegramSwitchNotifyEnabled: boolean("telegramSwitchNotifyEnabled").notNull().default(false),
  ddnsAutoResolveEnabled: boolean("ddnsAutoResolveEnabled").notNull().default(true),
  autoFailback: boolean("autoFailback").notNull().default(true),
  isEnabled: boolean("isEnabled").notNull().default(true),
  activeMemberId: int("activeMemberId"),
  lastDdnsValue: text("lastDdnsValue"),
  lastDdnsAt: epoch("lastDdnsAt"),
  lastFailoverAt: epoch("lastFailoverAt"),
  lastStatus: varchar("lastStatus", { length: 32 }).notNull().default("unknown"),
  lastMessage: text("lastMessage"),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardGroup = typeof forwardGroups.$inferSelect;
export type InsertForwardGroup = typeof forwardGroups.$inferInsert;

export const forwardGroupMembers = table("forward_group_members", {
  id: serial("id"),
  groupId: int("groupId").notNull(),
  memberType: varchar("memberType", { length: 32 }).notNull(),
  hostId: int("hostId"),
  tunnelId: int("tunnelId"),
  connectHost: text("connectHost"),
  priority: int("priority").notNull().default(0),
  ruleId: int("ruleId"),
  isChainExit: boolean("isChainExit").notNull().default(false),
  syncDiagnostic: text("syncDiagnostic"),
  isEnabled: boolean("isEnabled").notNull().default(true),
  healthStatus: varchar("healthStatus", { length: 32 }).notNull().default("unknown"),
  lastLatencyMs: int("lastLatencyMs"),
  chinaHealthStatus: varchar("chinaHealthStatus", { length: 32 }).notNull().default("unknown"),
  chinaHealthLatencyMs: int("chinaHealthLatencyMs"),
  chinaHealthCheckedAt: epoch("chinaHealthCheckedAt"),
  failureSince: epoch("failureSince"),
  healthySince: epoch("healthySince"),
  lastCheckedAt: epoch("lastCheckedAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardGroupMember = typeof forwardGroupMembers.$inferSelect;
export type InsertForwardGroupMember = typeof forwardGroupMembers.$inferInsert;

export const forwardGroupEvents = table("forward_group_events", {
  id: serial("id"),
  groupId: int("groupId").notNull(),
  memberId: int("memberId"),
  type: varchar("type", { length: 32 }).notNull(),
  message: text("message"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type ForwardGroupEvent = typeof forwardGroupEvents.$inferSelect;
export type InsertForwardGroupEvent = typeof forwardGroupEvents.$inferInsert;

// ===== gost 隧道配置（两台公网 Agent 组建链路） =====
export const tunnels = table("tunnels", {
  id: serial("id"),
  name: text("name").notNull(),
  entryGroupId: int("entryGroupId"),
  exitGroupId: int("exitGroupId"),
  entryHostId: int("entryHostId").notNull(),
  exitHostId: int("exitHostId").notNull(),
  mode: varchar("mode", { length: 32 }).notNull().default("tls"), // forwardx | tls | wss | tcp | mtls | mwss | mtcp | nginx_stream
  relayMode: varchar("relayMode", { length: 16 }).notNull().default("chain"), // chain | failover
  forwardxVersion: varchar("forwardxVersion", { length: 8 }).notNull().default("v1"),
  wireguardVariant: varchar("wireguardVariant", { length: 16 }).notNull().default("standard"),
  connectionDirection: varchar("connectionDirection", { length: 8 }).notNull().default("forward"),
  reverseConnectHost: text("reverseConnectHost"),
  reverseListenPort: int("reverseListenPort").notNull().default(0),
  reverseCertPem: text("reverseCertPem"),
  reverseKeyPem: text("reverseKeyPem"),
  // V3 outer-transport options (null for v1/v2 tunnels).
  v3Transport: varchar("v3Transport", { length: 8 }),
  v3Host: text("v3Host"),
  v3Path: text("v3Path"),
  v3UserAgent: text("v3UserAgent"),
  v3ServerName: text("v3ServerName"),
  v3Multiplex: boolean("v3Multiplex"),
  certDomain: text("certDomain"),
  certPem: text("certPem"),
  certKeyPem: text("certKeyPem"),
  secret: text("secret"),
  listenPort: int("listenPort").notNull(),
  mimicPort: int("mimicPort").notNull().default(0),
  rateLimitMbps: int("rateLimitMbps").notNull().default(0),
  trafficMultiplier: int("trafficMultiplier").notNull().default(100), // 0.01x = 1, 1x = 100, 50x = 5000
  portRangeStart: int("portRangeStart"),
  portRangeEnd: int("portRangeEnd"),
  networkType: varchar("networkType", { length: 32 }).notNull().default("public"),
  connectHost: text("connectHost"),
  proxyProtocolReceive: boolean("proxyProtocolReceive").notNull().default(false),
  proxyProtocolSend: boolean("proxyProtocolSend").notNull().default(false),
  proxyProtocolExitReceive: boolean("proxyProtocolExitReceive").notNull().default(false),
  proxyProtocolExitSend: boolean("proxyProtocolExitSend").notNull().default(false),
  proxyProtocolVersion: int("proxyProtocolVersion").notNull().default(1),
  allowProxyProtocolOverride: boolean("allowProxyProtocolOverride").notNull().default(false),
  tcpFastOpen: boolean("tcpFastOpen").notNull().default(false),
  udpOverTcp: boolean("udpOverTcp").notNull().default(false),
  blockHttp: boolean("blockHttp").notNull().default(false),
  blockSocks: boolean("blockSocks").notNull().default(false),
  blockTls: boolean("blockTls").notNull().default(false),
  loadBalanceEnabled: boolean("loadBalanceEnabled").notNull().default(false),
  loadBalanceStrategy: varchar("loadBalanceStrategy", { length: 32 }).notNull().default("round_robin"),
  isEnabled: boolean("isEnabled").notNull().default(true),
  disabledByGroup: boolean("disabledByGroup").notNull().default(false),
  isRunning: boolean("isRunning").notNull().default(false),
  lastLatencyMs: int("lastLatencyMs"),
  lastTestStatus: text("lastTestStatus"),
  lastTestMessage: longtext("lastTestMessage"),
  lastTestAt: epoch("lastTestAt"),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type Tunnel = typeof tunnels.$inferSelect;
export type InsertTunnel = typeof tunnels.$inferInsert;

export const tunnelExitNodes = table("tunnel_exit_nodes", {
  id: serial("id"),
  tunnelId: int("tunnelId").notNull(),
  seq: int("seq").notNull(),
  hostId: int("hostId").notNull(),
  listenPort: int("listenPort").notNull(),
  mimicPort: int("mimicPort").notNull().default(0),
  connectHost: text("connectHost"),
  isEnabled: boolean("isEnabled").notNull().default(true),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type TunnelExitNode = typeof tunnelExitNodes.$inferSelect;
export type InsertTunnelExitNode = typeof tunnelExitNodes.$inferInsert;

// Retain superseded identities so an old machine cannot reclaim a Token on restart.
export const agentInstallations = table("agent_installations", {
  id: serial("id"),
  hostId: int("hostId").notNull(),
  installationId: varchar("installationId", { length: 64 }).notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});

export const tunnelHops = table("tunnel_hops", {
  id: serial("id"),
  tunnelId: int("tunnelId").notNull(),
  seq: int("seq").notNull(),
  hostId: int("hostId").notNull(),
  listenPort: int("listenPort").notNull().default(0),
  mimicPort: int("mimicPort").notNull().default(0),
  connectHost: text("connectHost"),
});
export type TunnelHop = typeof tunnelHops.$inferSelect;
export type InsertTunnelHop = typeof tunnelHops.$inferInsert;

export const forwardRuleTunnelExits = table("forward_rule_tunnel_exits", {
  id: serial("id"),
  ruleId: int("ruleId").notNull(),
  tunnelId: int("tunnelId").notNull(),
  exitNodeId: int("exitNodeId").notNull(),
  exitSeq: int("exitSeq").notNull(),
  exitHostId: int("exitHostId").notNull(),
  tunnelExitPort: int("tunnelExitPort").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardRuleTunnelExit = typeof forwardRuleTunnelExits.$inferSelect;
export type InsertForwardRuleTunnelExit = typeof forwardRuleTunnelExits.$inferInsert;

export const hostMetrics = table("host_metrics", {
  id: serial("id"),
  hostId: int("hostId").notNull(),
  cpuUsage: int("cpuUsage"),
  load1: real("load1"),
  load5: real("load5"),
  load15: real("load15"),
  memoryUsage: int("memoryUsage"),
  memoryUsed: bigint("memoryUsed", { mode: "number" }),
  swapUsage: int("swapUsage"),
  swapUsed: bigint("swapUsed", { mode: "number" }),
  swapTotal: bigint("swapTotal", { mode: "number" }),
  networkIn: bigint("networkIn", { mode: "number" }),
  networkOut: bigint("networkOut", { mode: "number" }),
  diskUsage: int("diskUsage"),
  diskUsed: bigint("diskUsed", { mode: "number" }),
  diskTotal: bigint("diskTotal", { mode: "number" }),
  uptime: bigint("uptime", { mode: "number" }),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type HostMetric = typeof hostMetrics.$inferSelect;
export type InsertHostMetric = typeof hostMetrics.$inferInsert;

export const hostTrafficCounters = table("host_traffic_counters", {
  id: serial("id"),
  hostId: int("hostId").notNull().unique(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  lastSystemIn: bigint("lastSystemIn", { mode: "number" }),
  lastSystemOut: bigint("lastSystemOut", { mode: "number" }),
  lastDeltaIn: bigint("lastDeltaIn", { mode: "number" }).notNull().default(0),
  lastDeltaOut: bigint("lastDeltaOut", { mode: "number" }).notNull().default(0),
  lastReportedAt: epoch("lastReportedAt"),
  resetAt: epoch("resetAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type HostTrafficCounter = typeof hostTrafficCounters.$inferSelect;
export type InsertHostTrafficCounter = typeof hostTrafficCounters.$inferInsert;

export const userTrafficCounters = table("user_traffic_counters", {
  id: serial("id"),
  userId: int("userId").notNull().unique(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  connections: int("connections").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type UserTrafficCounter = typeof userTrafficCounters.$inferSelect;
export type InsertUserTrafficCounter = typeof userTrafficCounters.$inferInsert;

export const forwardRuleTrafficCounters = table("forward_rule_traffic_counters", {
  id: serial("id"),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  userId: int("userId").notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  connections: int("connections").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardRuleTrafficCounter = typeof forwardRuleTrafficCounters.$inferSelect;
export type InsertForwardRuleTrafficCounter = typeof forwardRuleTrafficCounters.$inferInsert;

export const resourceTrafficBaselines = table("resource_traffic_baselines", {
  id: serial("id"),
  groupId: int("groupId").notNull(),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  dailyIn: bigint("dailyIn", { mode: "number" }).notNull().default(0),
  dailyOut: bigint("dailyOut", { mode: "number" }).notNull().default(0),
  resetDay: epoch("resetDay").notNull(),
  resetAt: epoch("resetAt").notNull(),
});

export const trafficStats = table("traffic_stats", {
  id: serial("id"),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  connections: int("connections").notNull().default(0),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type TrafficStat = typeof trafficStats.$inferSelect;
export type InsertTrafficStat = typeof trafficStats.$inferInsert;

export const trafficStatBuckets = table("traffic_stat_buckets", {
  id: serial("id"),
  bucketStart: epoch("bucketStart").notNull(),
  bucketMinutes: int("bucketMinutes").notNull().default(30),
  userId: int("userId").notNull(),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0),
  connections: int("connections").notNull().default(0),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type TrafficStatBucket = typeof trafficStatBuckets.$inferSelect;
export type InsertTrafficStatBucket = typeof trafficStatBuckets.$inferInsert;

export const agentTrafficReports = table("agent_traffic_reports", {
  id: serial("id"),
  hostId: int("hostId").notNull(),
  producerId: varchar("producerId", { length: 128 }),
  reportId: varchar("reportId", { length: 128 }).notNull(),
  receivedAt: epoch("receivedAt").notNull().default(nowDefault()),
});
export const operationsTrafficDaily = table("operations_traffic_daily", {
  id: serial("id"), dayStart: epoch("dayStart").notNull(), ruleId: int("ruleId").notNull(), hostId: int("hostId").notNull(), userId: int("userId").notNull(), logicalRuleId: int("logicalRuleId").notNull(),
  resourceKey: varchar("resourceKey", { length: 64 }).notNull(), ruleName: varchar("ruleName", { length: 255 }).notNull(), hostName: varchar("hostName", { length: 255 }).notNull(), resourceName: varchar("resourceName", { length: 255 }).notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0), bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0), connections: bigint("connections", { mode: "number" }).notNull().default(0),
});
export const operationsSourceDaily = table("operations_source_daily", {
  knownSamples: bigint("knownSamples", { mode: "number" }).notNull().default(0),
  id: serial("id"), dayStart: epoch("dayStart").notNull(), ruleId: int("ruleId").notNull(), hostId: int("hostId").notNull(), ip: varchar("ip", { length: 64 }).notNull(), userId: int("userId").notNull(), logicalRuleId: int("logicalRuleId").notNull(),
  bytesIn: bigint("bytesIn", { mode: "number" }).notNull().default(0), bytesOut: bigint("bytesOut", { mode: "number" }).notNull().default(0), unknownSamples: bigint("unknownSamples", { mode: "number" }).notNull().default(0), lastSeen: epoch("lastSeen").notNull(),
});
export const operationsSourceStatus = table("operations_source_status", {
  id: serial("id"), hostId: int("hostId").notNull(), status: varchar("status", { length: 32 }).notNull(), lastSeen: epoch("lastSeen").notNull(),
});
export const operationsIpGeo = table("operations_ip_geo", {
  id: serial("id"), address: varchar("address", { length: 64 }).notNull(), countryCode: varchar("countryCode", { length: 8 }).notNull(),
  countryName: varchar("countryName", { length: 128 }), region: varchar("region", { length: 128 }), city: varchar("city", { length: 128 }), isp: varchar("isp", { length: 128 }),
  datasetVersion: varchar("datasetVersion", { length: 64 }).notNull(), expiresAt: epoch("expiresAt").notNull(),
});
export type AgentTrafficReport = typeof agentTrafficReports.$inferSelect;
export type InsertAgentTrafficReport = typeof agentTrafficReports.$inferInsert;

// Counter snapshots are deliberately separate from cached path-health rows.
export const probeCounterSnapshots = table("probe_counter_snapshots", {
  id: serial("id"),
  kind: varchar("kind", { length: 16 }).notNull(),
  refId: int("refId").notNull(),
  hostId: int("hostId").notNull(),
  probeKey: varchar("probeKey", { length: 64 }).notNull(),
  epoch: varchar("epoch", { length: 64 }).notNull(),
  totalCount: int("totalCount").notNull(),
  totalSuccesses: int("totalSuccesses").notNull(),
  batchCount: int("batchCount").notNull(),
  batchSuccesses: int("batchSuccesses").notNull(),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});

export const tunnelLatencyStats = table("tunnel_latency_stats", {
  id: serial("id"),
  tunnelId: int("tunnelId").notNull(),
  seriesKey: varchar("seriesKey", { length: 64 }),
  seriesLabel: text("seriesLabel"),
  latencyMs: int("latencyMs"),
  isTimeout: boolean("isTimeout").notNull().default(false),
  // A latency row may represent several probes (for example, a 5-packet ping).
  // Keep the successful count so partial packet loss is not collapsed into a
  // binary timeout/success value.
  probeCount: int("probeCount").notNull().default(1),
  probeSuccesses: int("probeSuccesses").notNull().default(0),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type TunnelLatencyStat = typeof tunnelLatencyStats.$inferSelect;
export type InsertTunnelLatencyStat = typeof tunnelLatencyStats.$inferInsert;

export const forwardGroupLatencyStats = table("forward_group_latency_stats", {
  id: serial("id"),
  groupId: int("groupId").notNull(),
  latencyMs: int("latencyMs"),
  isTimeout: boolean("isTimeout").notNull().default(false),
  probeCount: int("probeCount").notNull().default(1),
  probeSuccesses: int("probeSuccesses").notNull().default(0),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type ForwardGroupLatencyStat = typeof forwardGroupLatencyStats.$inferSelect;
export type InsertForwardGroupLatencyStat = typeof forwardGroupLatencyStats.$inferInsert;

export const hostProbeServices = table("host_probe_services", {
  id: serial("id"),
  name: text("name").notNull(),
  method: varchar("method", { length: 16 }).notNull().default("tcping"),
  targetIp: text("targetIp").notNull(),
  targetPort: int("targetPort"),
  targetUrl: text("targetUrl"),
  timeoutSeconds: int("timeoutSeconds").notNull().default(5),
  expectedStatus: int("expectedStatus").notNull().default(200),
  hostScope: varchar("hostScope", { length: 16 }).notNull().default("all"),
  hostIds: text("hostIds"),
  excludeHostIds: text("excludeHostIds"),
  intervalSeconds: int("intervalSeconds").notNull().default(30),
  isEnabled: boolean("isEnabled").notNull().default(true),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type HostProbeService = typeof hostProbeServices.$inferSelect;
export type InsertHostProbeService = typeof hostProbeServices.$inferInsert;

export const hostAvailabilityIntervals = table("host_availability_intervals", {
  id: serial("id"),
  observationKey: varchar("observationKey", { length: 36 }).notNull().unique(),
  hostId: int("hostId").notNull(),
  online: int("online").notNull(),
  offlineIncident: int("offlineIncident").notNull().default(0),
  startAt: epoch("startAt").notNull(),
  endAt: epoch("endAt").notNull(),
});

export const hostProbeServiceBlocks = table("host_probe_service_blocks", {
  id: serial("id"),
  serviceId: int("serviceId").notNull(),
  hostId: int("hostId").notNull(),
  recordedAt: epoch("recordedAt").notNull(),
  endAt: epoch("endAt").notNull(),
  payload: longtext("payload").notNull(),
});

export const hostProbeServiceStats = table("host_probe_service_stats", {
  id: serial("id"),
  serviceId: int("serviceId").notNull(),
  hostId: int("hostId").notNull(),
  latencyMs: int("latencyMs"),
  isTimeout: boolean("isTimeout").notNull().default(false),
  probeCount: int("probeCount").notNull().default(1),
  probeSuccesses: int("probeSuccesses").notNull().default(0),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type HostProbeServiceStat = typeof hostProbeServiceStats.$inferSelect;
export type InsertHostProbeServiceStat = typeof hostProbeServiceStats.$inferInsert;

export const ipGeoCache = table("ip_geo_cache", {
  id: serial("id"),
  address: varchar("address", { length: 253 }).notNull().unique(),
  resolvedAddress: varchar("resolvedAddress", { length: 64 }).notNull(),
  geoCountryCode: varchar("geoCountryCode", { length: 8 }).notNull(),
  geoCountryName: text("geoCountryName"),
  geoRegion: text("geoRegion"),
  geoEmoji: varchar("geoEmoji", { length: 16 }),
  geoLatitudeMicro: int("geoLatitudeMicro"),
  geoLongitudeMicro: int("geoLongitudeMicro"),
  provider: varchar("provider", { length: 32 }).notNull().default("ipapi.co"),
  fetchedAt: epoch("fetchedAt").notNull().default(nowDefault()),
  expiresAt: epoch("expiresAt").notNull(),
});
export type IpGeoCache = typeof ipGeoCache.$inferSelect;
export type InsertIpGeoCache = typeof ipGeoCache.$inferInsert;

export const agentTokens = table("agent_tokens", {
  id: serial("id"),
  token: text("token").notNull().unique(),
  discoveryRegistrationId: varchar("discoveryRegistrationId", { length: 64 }).unique(),
  firstOnlineAt: epoch("firstOnlineAt"),
  hostId: int("hostId"),
  description: text("description"),
  registrationMode: varchar("registrationMode", { length: 16 }).notNull().default("single"),
  maxRegistrations: int("maxRegistrations").notNull().default(1),
  registrationExpiresAt: epoch("registrationExpiresAt"),
  usedRegistrations: int("usedRegistrations").notNull().default(0),
  isUsed: boolean("isUsed").notNull().default(false),
  sortOrder: int("sortOrder").notNull().default(0),
  userId: int("userId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type AgentToken = typeof agentTokens.$inferSelect;
export type InsertAgentToken = typeof agentTokens.$inferInsert;

export const forwardTests = table("forward_tests", {
  id: serial("id"),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  userId: int("userId").notNull(),
  status: varchar("status", { length: 32 }).notNull().default("pending"), // pending | running | success | failed | timeout
  listenOk: boolean("listenOk").notNull().default(false),
  targetReachable: boolean("targetReachable").notNull().default(false),
  forwardOk: boolean("forwardOk").notNull().default(false),
  latencyMs: int("latencyMs"),
  message: longtext("message"),
  requestMessage: text("requestMessage"),
  batchId: varchar("batchId", { length: 96 }),
  batchSettled: boolean("batchSettled").notNull().default(false),
  firstDispatchedAt: epoch("firstDispatchedAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type ForwardTest = typeof forwardTests.$inferSelect;
export type InsertForwardTest = typeof forwardTests.$inferInsert;

// ===== TCPing 延迟统计表 =====
export const tcpingStats = table("tcping_stats", {
  id: serial("id"),
  ruleId: int("ruleId").notNull(),
  hostId: int("hostId").notNull(),
  latencyMs: int("latencyMs"),           // 延迟毫秒数，null 表示超时/不可达
  isTimeout: boolean("isTimeout").notNull().default(false),
  probeCount: int("probeCount").notNull().default(1),
  probeSuccesses: int("probeSuccesses").notNull().default(0),
  healthStatus: varchar("healthStatus", { length: 16 }),
  healthPending: boolean("healthPending").notNull().default(false),
  recordedAt: epoch("recordedAt").notNull().default(nowDefault()),
});
export type TcpingStat = typeof tcpingStats.$inferSelect;
export type InsertTcpingStat = typeof tcpingStats.$inferInsert;

// ===== 系统设置表（键值存储） =====
export const systemSettings = table("system_settings", {
  key: varchar("key", { length: 191 }).primaryKey(),
  value: longtext("value"),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type SystemSetting = typeof systemSettings.$inferSelect;
export type InsertSystemSetting = typeof systemSettings.$inferInsert;

// ===== Payment orders =====
export const paymentOrders = table("payment_orders", {
  id: serial("id"),
  outTradeNo: text("outTradeNo").notNull().unique(),
  userId: int("userId").notNull(),
  provider: varchar("provider", { length: 32 }).notNull(), // easypay | alipay | wxpay | stripe | paypal | gmpay
  paymentType: varchar("paymentType", { length: 32 }).notNull(), // alipay | wxpay | stripe | paypal | usdt
  status: varchar("status", { length: 32 }).notNull().default("pending"), // pending | paid | completed | expired | cancelled | failed
  subject: text("subject").notNull(),
  amountCents: bigint("amountCents", { mode: "number" }).notNull(),
  baseAmountCents: bigint("baseAmountCents", { mode: "number" }).notNull().default(0),
  feeAmountCents: bigint("feeAmountCents", { mode: "number" }).notNull().default(0),
  balanceCreditCents: bigint("balanceCreditCents", { mode: "number" }), // CNY wallet credit for payments with a separate settlement amount.
  currency: varchar("currency", { length: 16 }).notNull().default("CNY"),
  tradeNo: text("tradeNo"),
  payUrl: text("payUrl"),
  qrCode: text("qrCode"),
  paymentNetwork: varchar("paymentNetwork", { length: 32 }),
  paymentAddress: text("paymentAddress"),
  paymentTokenAmount: text("paymentTokenAmount"),
  orderType: varchar("orderType", { length: 32 }).notNull().default("balance"), // balance | plan | test
  planId: int("planId"),
  subscriptionId: int("subscriptionId"),
  planQuantity: int("planQuantity").notNull().default(1),
  planDurationDays: int("planDurationDays"), // Purchased total duration; null for legacy orders.
  discountCodeId: int("discountCodeId"),
  discountConsumed: boolean("discountConsumed").notNull().default(false),
  stockReserved: boolean("stockReserved").notNull().default(false),
  discountAmountCents: bigint("discountAmountCents", { mode: "number" }).notNull().default(0),
  clientIp: text("clientIp"),
  rawNotify: text("rawNotify"),
  merchantIdentity: text("merchantIdentity"), // Non-secret merchant/app snapshot; never signing keys.
  failureReason: text("failureReason"),
  lastPaymentCheckAt: epoch("lastPaymentCheckAt"),
  adminDismissedAt: epoch("adminDismissedAt"),
  expiresAt: epoch("expiresAt"),
  paidAt: epoch("paidAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type PaymentOrder = typeof paymentOrders.$inferSelect;
export type InsertPaymentOrder = typeof paymentOrders.$inferInsert;

// ===== Subscription plans =====
export const subscriptionPlans = table("subscription_plans", {
  id: serial("id"),
  name: text("name").notNull(),
  description: text("description"),
  cyclePrices: text("cyclePrices"), // Additional billing cycles as JSON. Base price and duration remain the defaults.
  orderTimeoutMinutes: int("orderTimeoutMinutes").notNull().default(DEFAULT_PLAN_ORDER_TIMEOUT_MINUTES),
  stockLimit: int("stockLimit").notNull().default(0),
  stockUsed: int("stockUsed").notNull().default(0),
  priceCents: bigint("priceCents", { mode: "number" }).notNull().default(0),
  currency: varchar("currency", { length: 16 }).notNull().default("CNY"),
  durationDays: int("durationDays").notNull().default(30),
  portCount: int("portCount").notNull().default(20),
  trafficLimit: bigint("trafficLimit", { mode: "number" }).notNull().default(0),
  trafficMode: varchar("trafficMode", { length: 16 }).notNull().default("both"),
  trafficResetMode: varchar("trafficResetMode", { length: 16 }).notNull().default("periodic"),
  allowAutoRenew: boolean("allowAutoRenew").notNull().default(false),
  rateLimitMbps: int("rateLimitMbps").notNull().default(0),
  dynamicRateLimit: text("dynamicRateLimit"),
  maxRules: int("maxRules").notNull().default(20),
  maxConnections: int("maxConnections").notNull().default(2000),
  maxIPs: int("maxIPs").notNull().default(10),
  isActive: boolean("isActive").notNull().default(true),
  isStoreVisible: boolean("isStoreVisible").notNull().default(true),
  allowNewPurchase: boolean("allowNewPurchase").notNull().default(true),
  sortOrder: int("sortOrder").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type SubscriptionPlan = typeof subscriptionPlans.$inferSelect;
export type InsertSubscriptionPlan = typeof subscriptionPlans.$inferInsert;

export const subscriptionPlanHosts = table("subscription_plan_hosts", {
  id: serial("id"),
  planId: int("planId").notNull(),
  hostId: int("hostId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type SubscriptionPlanHost = typeof subscriptionPlanHosts.$inferSelect;
export type InsertSubscriptionPlanHost = typeof subscriptionPlanHosts.$inferInsert;

export const subscriptionPlanTunnels = table("subscription_plan_tunnels", {
  id: serial("id"),
  planId: int("planId").notNull(),
  tunnelId: int("tunnelId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type SubscriptionPlanTunnel = typeof subscriptionPlanTunnels.$inferSelect;
export type InsertSubscriptionPlanTunnel = typeof subscriptionPlanTunnels.$inferInsert;

export const subscriptionPlanForwardGroups = table("subscription_plan_forward_groups", {
  id: serial("id"),
  planId: int("planId").notNull(),
  forwardGroupId: int("forwardGroupId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type SubscriptionPlanForwardGroup = typeof subscriptionPlanForwardGroups.$inferSelect;
export type InsertSubscriptionPlanForwardGroup = typeof subscriptionPlanForwardGroups.$inferInsert;

export const subscriptionPlanTrafficAddons = table("subscription_plan_traffic_addons", {
  id: serial("id"),
  planId: int("planId").notNull(),
  trafficBytes: bigint("trafficBytes", { mode: "number" }).notNull().default(0),
  priceCents: bigint("priceCents", { mode: "number" }).notNull().default(0),
  isActive: boolean("isActive").notNull().default(true),
  sortOrder: int("sortOrder").notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type SubscriptionPlanTrafficAddon = typeof subscriptionPlanTrafficAddons.$inferSelect;
export type InsertSubscriptionPlanTrafficAddon = typeof subscriptionPlanTrafficAddons.$inferInsert;

export const userSubscriptions = table("user_subscriptions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  planId: int("planId").notNull(),
  status: varchar("status", { length: 32 }).notNull().default("active"), // active | expired | cancelled
  source: varchar("source", { length: 32 }).notNull().default("admin"), // admin | payment | balance | redeem
  // Administrative grants may explicitly allow the owner to renew at the plan price.
  allowSelfRenew: boolean("allowSelfRenew").notNull().default(false),
  autoRenew: boolean("autoRenew").notNull().default(false),
  paymentOrderNo: text("paymentOrderNo"),
  planSnapshot: text("planSnapshot"),
  portRangeStart: int("portRangeStart"),
  portRangeEnd: int("portRangeEnd"),
  nextTrafficResetAt: epoch("nextTrafficResetAt"),
  lastTrafficResetAt: epoch("lastTrafficResetAt"),
  userDismissedAt: epoch("userDismissedAt"),
  adminDismissedAt: epoch("adminDismissedAt"),
  startedAt: epoch("startedAt").notNull().default(nowDefault()),
  expiresAt: epoch("expiresAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type UserSubscription = typeof userSubscriptions.$inferSelect;
export type InsertUserSubscription = typeof userSubscriptions.$inferInsert;

export const userTrafficAddons = table("user_traffic_addons", {
  id: serial("id"),
  userId: int("userId").notNull(),
  subscriptionId: int("subscriptionId").notNull(),
  planId: int("planId").notNull(),
  addonId: int("addonId"),
  trafficBytes: bigint("trafficBytes", { mode: "number" }).notNull().default(0),
  priceCents: bigint("priceCents", { mode: "number" }).notNull().default(0),
  source: varchar("source", { length: 32 }).notNull().default("user"), // user | admin
  status: varchar("status", { length: 32 }).notNull().default("active"), // active | expired
  operatorUserId: int("operatorUserId"),
  description: text("description"),
  cycleResetAt: epoch("cycleResetAt"),
  expiresAt: epoch("expiresAt"),
  expiredAt: epoch("expiredAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type UserTrafficAddon = typeof userTrafficAddons.$inferSelect;
export type InsertUserTrafficAddon = typeof userTrafficAddons.$inferInsert;

export const balanceTransactions = table("balance_transactions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  type: varchar("type", { length: 32 }).notNull(), // admin_recharge | admin_adjust | payment | purchase | redeem | traffic_addon_purchase
  amountCents: bigint("amountCents", { mode: "number" }).notNull(),
  balanceAfterCents: bigint("balanceAfterCents", { mode: "number" }).notNull(),
  description: text("description"),
  operatorUserId: int("operatorUserId"),
  paymentOrderNo: text("paymentOrderNo"),
  redemptionCodeId: int("redemptionCodeId"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type BalanceTransaction = typeof balanceTransactions.$inferSelect;
export type InsertBalanceTransaction = typeof balanceTransactions.$inferInsert;

export const trafficBillingConfigs = table("traffic_billing_configs", {
  id: serial("id"),
  sortOrder: int("sortOrder").notNull().default(0),
  name: varchar("name", { length: 255 }).notNull().default(""),
  stockLimit: int("stockLimit").notNull().default(0),
  maxRulesPerUser: int("maxRulesPerUser").notNull().default(0),
  resourceType: varchar("resourceType", { length: 16 }).notNull(), // host | tunnel | forward_group
  resourceId: int("resourceId").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  requiresPermission: boolean("requiresPermission").notNull().default(false),
  description: text("description"),
  pricePerGbCents: bigint("pricePerGbCents", { mode: "number" }).notNull().default(0),
  pricePerGbMilliCents: bigint("pricePerGbMilliCents", { mode: "number" }).notNull().default(0),
  multiplier: int("multiplier").notNull().default(100), // snapshot from linked resource, 0.01x = 1, 1x = 100, 50x = 5000
  dynamicRateLimit: text("dynamicRateLimit"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type TrafficBillingConfig = typeof trafficBillingConfigs.$inferSelect;
export type InsertTrafficBillingConfig = typeof trafficBillingConfigs.$inferInsert;

export const trafficBillingRecords = table("traffic_billing_records", {
  id: serial("id"),
  userId: int("userId").notNull(),
  ruleId: int("ruleId").notNull(),
  resourceType: varchar("resourceType", { length: 16 }).notNull(),
  resourceId: int("resourceId").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  billedGb: int("billedGb").notNull().default(0),
  pricePerGbCents: bigint("pricePerGbCents", { mode: "number" }).notNull().default(0),
  pricePerGbMilliCents: bigint("pricePerGbMilliCents", { mode: "number" }).notNull().default(0),
  multiplier: int("multiplier").notNull().default(100),
  amountCents: bigint("amountCents", { mode: "number" }).notNull().default(0),
  balanceAfterCents: bigint("balanceAfterCents", { mode: "number" }).notNull().default(0),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type TrafficBillingRecord = typeof trafficBillingRecords.$inferSelect;
export type InsertTrafficBillingRecord = typeof trafficBillingRecords.$inferInsert;

export const trafficBillingUsage = table("traffic_billing_usage", {
  id: serial("id"),
  userId: int("userId").notNull(),
  resourceType: varchar("resourceType", { length: 16 }).notNull(),
  resourceId: int("resourceId").notNull(),
  totalBytes: bigint("totalBytes", { mode: "number" }).notNull().default(0),
  billedGb: int("billedGb").notNull().default(0),
  pendingMilliCents: bigint("pendingMilliCents", { mode: "number" }).notNull().default(0),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type TrafficBillingUsage = typeof trafficBillingUsage.$inferSelect;
export type InsertTrafficBillingUsage = typeof trafficBillingUsage.$inferInsert;

export const trafficBillingRuleUsage = table("traffic_billing_rule_usage", {
  id: serial("id"),
  userId: int("userId").notNull(),
  ruleId: int("ruleId").notNull(),
  resourceType: varchar("resourceType", { length: 16 }).notNull(),
  resourceId: int("resourceId").notNull(),
  totalBytes: bigint("totalBytes", { mode: "number" }).notNull().default(0),
  billedGb: int("billedGb").notNull().default(0),
  pendingMilliCents: bigint("pendingMilliCents", { mode: "number" }).notNull().default(0),
  settled: boolean("settled").notNull().default(false),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type TrafficBillingRuleUsage = typeof trafficBillingRuleUsage.$inferSelect;
export type InsertTrafficBillingRuleUsage = typeof trafficBillingRuleUsage.$inferInsert;

export const userTrafficBillingPermissions = table("user_traffic_billing_permissions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  resourceType: varchar("resourceType", { length: 16 }).notNull(),
  resourceId: int("resourceId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type UserTrafficBillingPermission = typeof userTrafficBillingPermissions.$inferSelect;
export type InsertUserTrafficBillingPermission = typeof userTrafficBillingPermissions.$inferInsert;

export const redemptionCodes = table("redemption_codes", {
  id: serial("id"),
  code: text("code").notNull().unique(),
  type: varchar("type", { length: 32 }).notNull(), // plan | balance
  planId: int("planId"),
  durationDays: int("durationDays"),
  amountCents: bigint("amountCents", { mode: "number" }).notNull().default(0),
  startsAt: epoch("startsAt"),
  expiresAt: epoch("expiresAt"),
  isActive: boolean("isActive").notNull().default(true),
  usedByUserId: int("usedByUserId"),
  usedAt: epoch("usedAt"),
  createdByUserId: int("createdByUserId"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type RedemptionCode = typeof redemptionCodes.$inferSelect;
export type InsertRedemptionCode = typeof redemptionCodes.$inferInsert;

export const discountCodes = table("discount_codes", {
  id: serial("id"),
  code: text("code").notNull().unique(),
  discountType: varchar("discountType", { length: 32 }).notNull(), // percent | amount
  discountValue: int("discountValue").notNull(),
  maxUses: int("maxUses").notNull().default(0),
  usedCount: int("usedCount").notNull().default(0),
  startsAt: epoch("startsAt"),
  expiresAt: epoch("expiresAt"),
  isActive: boolean("isActive").notNull().default(true),
  createdByUserId: int("createdByUserId"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type DiscountCode = typeof discountCodes.$inferSelect;
export type InsertDiscountCode = typeof discountCodes.$inferInsert;

export const discountCodePlans = table("discount_code_plans", {
  id: serial("id"),
  discountCodeId: int("discountCodeId").notNull(),
  planId: int("planId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type DiscountCodePlan = typeof discountCodePlans.$inferSelect;
export type InsertDiscountCodePlan = typeof discountCodePlans.$inferInsert;

export const announcements = table("announcements", {
  id: serial("id"),
  title: text("title").notNull(),
  content: text("content").notNull(),
  type: varchar("type", { length: 32 }).notNull().default("normal"), // normal | popup | upgrade_popup
  targetVersion: text("targetVersion"),
  isActive: boolean("isActive").notNull().default(true),
  startsAt: epoch("startsAt"),
  expiresAt: epoch("expiresAt"),
  scheduledAt: epoch("scheduledAt"),
  publishedAt: epoch("publishedAt"),
  editedAt: epoch("editedAt"),
  pushOnPublish: boolean("pushOnPublish").notNull().default(false),
  createdByUserId: int("createdByUserId"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type Announcement = typeof announcements.$inferSelect;
export type InsertAnnouncement = typeof announcements.$inferInsert;

export const announcementReads = table("announcement_reads", {
  id: serial("id"),
  announcementId: int("announcementId").notNull(),
  userId: int("userId").notNull(),
  dismissedAt: epoch("dismissedAt").notNull().default(nowDefault()),
});
export type AnnouncementRead = typeof announcementReads.$inferSelect;
export type InsertAnnouncementRead = typeof announcementReads.$inferInsert;

export const plugins = table("plugins", {
  id: serial("id"),
  pluginId: varchar("pluginId", { length: 128 }).notNull().unique(),
  name: text("name").notNull(),
  version: varchar("version", { length: 64 }).notNull().default("0.0.0"),
  description: text("description"),
  author: text("author"),
  homepage: text("homepage"),
  repository: text("repository"),
  sourceType: varchar("sourceType", { length: 32 }).notNull().default("github"), // github | upload | local
  sourceUrl: text("sourceUrl"),
  branch: varchar("branch", { length: 128 }),
  manifestPath: text("manifestPath"),
  manifestJson: text("manifestJson").notNull(),
  permissionsJson: text("permissionsJson"),
  extensionPointsJson: text("extensionPointsJson"),
  status: varchar("status", { length: 32 }).notNull().default("disabled"), // enabled | disabled | error
  trusted: boolean("trusted").notNull().default(false),
  installedAt: epoch("installedAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
  lastCheckedAt: epoch("lastCheckedAt"),
  latestVersion: varchar("latestVersion", { length: 64 }),
  lastError: text("lastError"),
});
export type Plugin = typeof plugins.$inferSelect;
export type InsertPlugin = typeof plugins.$inferInsert;

export const pluginStoreSources = table("plugin_store_sources", {
  id: serial("id"),
  name: text("name").notNull(),
  repository: text("repository").notNull(),
  branch: varchar("branch", { length: 128 }).notNull().default("main"),
  catalogPath: text("catalogPath").notNull().default("forwardx-store.json"),
  itemsJson: text("itemsJson"),
  lastSyncedAt: epoch("lastSyncedAt"),
  lastError: text("lastError"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type PluginStoreSource = typeof pluginStoreSources.$inferSelect;
export type InsertPluginStoreSource = typeof pluginStoreSources.$inferInsert;

export const pluginAssets = table("plugin_assets", {
  id: serial("id"),
  pluginId: varchar("pluginId", { length: 128 }).notNull(),
  path: text("path").notNull(),
  contentType: varchar("contentType", { length: 128 }),
  size: int("size").notNull().default(0),
  sha256: varchar("sha256", { length: 64 }),
  content: text("content"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type PluginAsset = typeof pluginAssets.$inferSelect;
export type InsertPluginAsset = typeof pluginAssets.$inferInsert;

export const pluginAgentStates = table("plugin_agent_states", {
  id: serial("id"),
  pluginId: varchar("pluginId", { length: 128 }).notNull(),
  resourceViewId: varchar("resourceViewId", { length: 128 }).notNull(),
  hostId: int("hostId").notNull(),
  pluginVersion: varchar("pluginVersion", { length: 64 }),
  actionId: varchar("actionId", { length: 128 }),
  groupId: varchar("groupId", { length: 64 }),
  taskId: varchar("taskId", { length: 64 }),
  status: varchar("status", { length: 32 }).notNull().default("idle"),
  dataJson: text("dataJson"),
  output: text("output"),
  error: text("error"),
  startedAt: epoch("startedAt"),
  finishedAt: epoch("finishedAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export type PluginAgentState = typeof pluginAgentStates.$inferSelect;
export type InsertPluginAgentState = typeof pluginAgentStates.$inferInsert;

export const configAuditEvents = table("config_audit_events", {
  id: serial("id"),
  resourceType: varchar("resourceType", { length: 32 }).notNull(),
  resourceId: int("resourceId").notNull(),
  hostId: int("hostId"),
  action: varchar("action", { length: 32 }).notNull(),
  source: varchar("source", { length: 64 }).notNull().default("system"),
  actorUserId: int("actorUserId"),
  actorName: text("actorName"),
  requestId: varchar("requestId", { length: 64 }),
  requestPath: text("requestPath"),
  beforeJson: text("beforeJson"),
  afterJson: text("afterJson"),
  diffJson: text("diffJson"),
  configHash: varchar("configHash", { length: 64 }).notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type ConfigAuditEvent = typeof configAuditEvents.$inferSelect;
export type InsertConfigAuditEvent = typeof configAuditEvents.$inferInsert;

// ===== 用户-主机权限表（管理员指定用户可使用哪些 Agent/主机） =====
export const userHostPermissions = table("user_host_permissions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  hostId: int("hostId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type UserHostPermission = typeof userHostPermissions.$inferSelect;
export type InsertUserHostPermission = typeof userHostPermissions.$inferInsert;

export const userTunnelPermissions = table("user_tunnel_permissions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  tunnelId: int("tunnelId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type UserTunnelPermission = typeof userTunnelPermissions.$inferSelect;
export type InsertUserTunnelPermission = typeof userTunnelPermissions.$inferInsert;
export const userForwardGroupPermissions = table("user_forward_group_permissions", {
  id: serial("id"),
  userId: int("userId").notNull(),
  forwardGroupId: int("forwardGroupId").notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export type UserForwardGroupPermission = typeof userForwardGroupPermissions.$inferSelect;
export type InsertUserForwardGroupPermission = typeof userForwardGroupPermissions.$inferInsert;

// Support records deliberately use service snapshots, not resource foreign keys:
// removing/revoking a service must not delete its support history or block removal.
export const supportTickets = table("support_tickets", {
  id: serial("id"), userId: int("userId").notNull(), title: varchar("title", { length: 160 }).notNull(),
  status: varchar("status", { length: 24 }).notNull().default("open"), priority: varchar("priority", { length: 16 }).notNull().default("normal"),
  category: varchar("category", { length: 24 }).notNull().default("technical"), serviceType: varchar("serviceType", { length: 24 }),
  serviceId: int("serviceId"), serviceName: text("serviceName"), assignedTo: int("assignedTo"),
  version: int("version").notNull().default(1), publicVersion: int("publicVersion").notNull().default(1),
  rating: int("rating"), ratingComment: text("ratingComment"), firstResponseAt: epoch("firstResponseAt"),
  resolvedAt: epoch("resolvedAt"), closedAt: epoch("closedAt"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()), updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});
export const supportTicketMessages = table("support_ticket_messages", {
  id: serial("id"), ticketId: int("ticketId").notNull(), authorId: int("authorId").notNull(),
  authorName: varchar("authorName", { length: 160 }).notNull(), authorRole: varchar("authorRole", { length: 16 }).notNull(),
  kind: varchar("kind", { length: 16 }).notNull().default("reply"), visibility: varchar("visibility", { length: 16 }).notNull().default("public"),
  content: longtext("content").notNull(), createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export const supportTicketAttachments = table("support_ticket_attachments", {
  id: serial("id"), ticketId: int("ticketId").notNull(), messageId: int("messageId").notNull(),
  name: varchar("name", { length: 160 }).notNull(), mime: varchar("mime", { length: 64 }).notNull(),
  size: int("size").notNull(), base64: longtext("base64").notNull(),
});
export const supportTicketReads = table("support_ticket_reads", {
  id: serial("id"), ticketId: int("ticketId").notNull(), userId: int("userId").notNull(), version: int("version").notNull().default(0),
});
export const supportCannedReplies = table("support_canned_replies", {
  id: serial("id"), title: varchar("title", { length: 120 }).notNull(), content: longtext("content").notNull(),
  updatedAt: epoch("updatedAt").notNull().default(nowDefault()),
});

export const affiliateAccounts = table("affiliate_accounts", {
  id: serial("id"), userId: int("userId").notNull(), availableCents: bigint("availableCents", { mode: "number" }).notNull().default(0),
  blocked: boolean("blocked").notNull().default(false), rateBps: int("rateBps"), createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export const affiliateCodes = table("affiliate_codes", {
  id: serial("id"), userId: int("userId").notNull(), code: varchar("code", { length: 32 }).notNull(),
  active: boolean("active").notNull().default(true), createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export const affiliateReferrals = table("affiliate_referrals", {
  id: serial("id"), userId: int("userId").notNull(), affiliateUserId: int("affiliateUserId").notNull(), codeId: int("codeId").notNull(), createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
export const affiliateCommissions = table("affiliate_commissions", {
  id: serial("id"), userId: int("userId").notNull(), referredUserId: int("referredUserId").notNull(), orderNo: varchar("orderNo", { length: 128 }).notNull(),
  orderAmountCents: bigint("orderAmountCents", { mode: "number" }).notNull(), amountCents: bigint("amountCents", { mode: "number" }).notNull(), rateBps: int("rateBps").notNull(),
  status: varchar("status", { length: 24 }).notNull().default("pending"), confirmAt: epoch("confirmAt").notNull(), reason: text("reason"),
  createdAt: epoch("createdAt").notNull().default(nowDefault()), settledAt: epoch("settledAt"),
});
export const affiliateWithdrawals = table("affiliate_withdrawals", {
  id: serial("id"), userId: int("userId").notNull(), amountCents: bigint("amountCents", { mode: "number" }).notNull(), method: varchar("method", { length: 24 }).notNull(),
  account: text("account").notNull(), payee: varchar("payee", { length: 120 }).notNull(), status: varchar("status", { length: 24 }).notNull().default("pending"),
  note: text("note"), operatorUserId: int("operatorUserId"), requestKey: varchar("requestKey", { length: 64 }).notNull(),
  createdAt: epoch("createdAt").notNull().default(nowDefault()), reviewedAt: epoch("reviewedAt"),
});
export const affiliateLedger = table("affiliate_ledger", {
  id: serial("id"), userId: int("userId").notNull(), type: varchar("type", { length: 32 }).notNull(), amountCents: bigint("amountCents", { mode: "number" }).notNull(),
  balanceAfterCents: bigint("balanceAfterCents", { mode: "number" }).notNull(), reference: varchar("reference", { length: 128 }).notNull(), operatorUserId: int("operatorUserId"), note: text("note"), createdAt: epoch("createdAt").notNull().default(nowDefault()),
});
