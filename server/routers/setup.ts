import { unusedCommerceKey } from "../panelApps";
import { appIds, appSetting, createInitialAppState, type AppId } from "../../shared/panelApps";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { publicProcedure, router } from "../_core/trpc";
import { MIGRATION_TABLES, ensureDatabaseSchema } from "../dbSchema";
import {
  DatabaseConfig,
  DatabaseDialectMismatchError,
  MYSQL_MIN_VERSION,
  closeDatabase,
  defaultSqlitePath,
  executeRaw,
  getConfiguredDatabaseKind,
  getDb,
  getDatabaseKind,
  getSchemaDialect,
  isDatabaseSetupPendingConfig,
  maskDatabaseConfig,
  queryRaw,
  readDatabaseConfig,
  reconnectDatabase,
  testDatabaseConnection,
  withDatabaseTransaction,
  writeDatabaseConfig,
} from "../dbRuntime";
import { countAll, quoteIdentifier } from "../dbCompat";
import { createInitialAdmin, hasAdminUser, updateInitialAdmin } from "../db";
import { getAllSettings, setSettings } from "../repositories/settingsRepository";
import { getMigrationJob, hasActivePanelMigration, startPanelMigration } from "../migration";
import {
  hasLocalSetupCompleteMarker,
  markLocalSetupComplete,
} from "../setupState";
import { startBackgroundServices } from "../backgroundServices";
import { isDevPanelMode } from "../devPanel";
import { PANEL_MIGRATION_SCOPES } from "../../shared/panelMigration";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { describeDatabaseError } from "../databaseHealthState";
import { createQueryCache } from "../queryCache";
import { installPack, packageAvailability } from "../appPackages";

let setupSchemaReadyKey = "";
const SETUP_WRITE_LOCK_KEY = "panel-setup-write";
const setupSummaryCache = createQueryCache({ maxEntries: 1, now: () => Date.now() });
let setupSummaryDatabase: unknown;

function invalidateSetupSummary() {
  setupSummaryCache.clear();
  setupSummaryDatabase = undefined;
}

function getSetupStatusDataSummary(database: unknown) {
  if (database !== setupSummaryDatabase) {
    invalidateSetupSummary();
    setupSummaryDatabase = database;
  }
  // The public setup page polls every 3s. Share one load and retain its exact
  // counts briefly instead of repeatedly scanning all historical tables.
  return setupSummaryCache.get("existing-data", { ttlMs: 60_000, staleMs: 0 }, getExistingDataSummary);
}

export function friendlyDatabaseError(error: unknown) {
  const reason = describeDatabaseError(error);
  if (reason?.code === "ER_HOST_NOT_PRIVILEGED") {
    return "MySQL 未授权面板所在主机或容器网段连接。请为数据库账号配置 Host，允许面板实际来源 IP 或受限网段，不要仅允许 localhost；仅在隔离可信网络中考虑使用 %。";
  }
  if (reason?.code === "ER_HOST_IS_BLOCKED") return `${reason.message}。${reason.suggestion}`;
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let count = 0; pending.length && count < 16; count++) {
    const item = pending.shift();
    if (seen.has(item)) continue;
    seen.add(item);
    const value = item && typeof item === "object"
      ? item as { message?: unknown; sqlMessage?: unknown; code?: unknown; hostname?: unknown; cause?: unknown; errors?: unknown[] }
      : null;
    const raw = String(value?.sqlMessage || value?.message || item || "");
    const code = String(value?.code || "").toUpperCase();
    const hostname = String(value?.hostname || "").trim();
    if (/Unsupported MySQL server version\b/i.test(raw)) {
      const version = raw.match(/Unsupported MySQL server version\s+(\d+\.\d+\.\d+)\b/i)?.[1];
      return version
        ? `当前 MySQL ${version} 版本过低，请升级到 ${MYSQL_MIN_VERSION} 及以上。`
        : `无法识别当前 MySQL 版本，请确认使用 MySQL ${MYSQL_MIN_VERSION} 及以上版本。`;
    }
    if (code === "ENOTFOUND" || /getaddrinfo ENOTFOUND/i.test(raw)) {
      const hostMatch = raw.match(/ENOTFOUND\s+([^\s]+)/i);
      const host = hostname || hostMatch?.[1] || "数据库地址";
      return `无法解析数据库地址 ${host}。如果面板通过 Docker/1Panel 部署，请确认这个主机名在面板容器内部可解析，或改用数据库容器服务名、同网络容器名、宿主机内网 IP 或可访问的域名。`;
    }
    if (code === "ECONNREFUSED" || /ECONNREFUSED/i.test(raw)) {
      return "数据库连接被拒绝。请检查数据库服务是否启动、端口是否正确，以及防火墙或 Docker 网络是否允许面板容器访问。";
    }
    if (code === "ETIMEDOUT" || /ETIMEDOUT|timeout|timed out/i.test(raw)) {
      return "数据库连接超时。请检查数据库地址、端口、防火墙、安全组和 Docker 网络。";
    }
    if (/password authentication failed|access denied/i.test(raw)) {
      return "数据库账号或密码验证失败，请检查用户名、密码和数据库权限。";
    }
    if (value) {
      pending.push(value.cause);
      if (Array.isArray(value.errors)) pending.push(...value.errors.slice(0, 8));
    }
  }
  return error instanceof Error ? error.message : String(error);
}

const mysqlConfigInput = z.object({
  host: z.string().trim().min(1, "请输入 MySQL 地址"),
  port: z.coerce.number().int().min(1).max(65535).default(3306),
  user: z.string().trim().min(1, "请输入 MySQL 用户名"),
  password: z.string().default(""),
  database: z.string().trim().min(1, "请输入数据库名"),
  ssl: z.boolean().default(false),
});

const postgresqlConfigInput = z.object({
  host: z.string().trim().min(1, "请输入 PostgreSQL 地址"),
  port: z.coerce.number().int().min(1).max(65535).default(5432),
  user: z.string().trim().min(1, "请输入 PostgreSQL 用户名"),
  password: z.string().default(""),
  database: z.string().trim().min(1, "请输入数据库名"),
  ssl: z.boolean().default(false),
});

const databaseConfigInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("mysql"), mysql: mysqlConfigInput }),
  z.object({ type: z.literal("postgresql"), postgresql: postgresqlConfigInput }),
  z.object({
    type: z.literal("sqlite"),
    sqlite: z.object({
      path: z.string().trim().min(1).default(defaultSqlitePath()),
    }),
  }),
]);
const databaseSetupInput = databaseConfigInput;

async function ensureSetupSchemaReady() {
  const db = await getDb();
  if (!db) throw new Error("Database is not connected");
  const key = `${getConfiguredDatabaseKind() || ""}:${getDatabaseKind() || ""}`;
  if (setupSchemaReadyKey !== key) {
    await ensureDatabaseSchema();
    setupSchemaReadyKey = key;
  }
  return db;
}

async function setupStatus() {
  const localSetupComplete = hasLocalSetupCompleteMarker();
  if (isDevPanelMode()) {
    return {
      databaseConfigured: true,
      databaseConnected: true,
      databaseType: "sqlite" as const,
      defaultDatabaseType: getSchemaDialect(),
      activeDatabaseType: getDatabaseKind(),
      schemaReady: true,
      hasAdmin: true,
      hasExistingData: false,
      existingData: null,
      setupDataChoice: "new-panel",
      setupComplete: true,
      setupLocked: false,
      config: maskDatabaseConfig(readDatabaseConfig()),
      needsRestart: false,
      defaultSqlitePath: defaultSqlitePath(),
      error: null,
    };
  }

  const config = readDatabaseConfig();
  if (!config) {
    return {
      databaseConfigured: false,
      databaseConnected: false,
      databaseType: null,
      defaultDatabaseType: getSchemaDialect(),
      activeDatabaseType: getDatabaseKind(),
      schemaReady: false,
      hasAdmin: false,
      hasExistingData: false,
      existingData: null,
      setupDataChoice: null,
      setupComplete: false,
      setupLocked: localSetupComplete,
      config: null,
      needsRestart: false,
      defaultSqlitePath: defaultSqlitePath(),
      error: null,
    };
  }

  try {
    const db = await getDb();
    if (!db) throw new Error("数据库未连接");
    await ensureSetupSchemaReady();
    const hasAdmin = await hasAdminUser();
    const migrationActive = hasActivePanelMigration();
    const settings = await getAllSettings();
    const setupDataChoice = settings.setupDataChoice || null;
    const existingData = hasAdmin || localSetupComplete ? null : await getSetupStatusDataSummary(db);
    const hasExistingData = existingData?.hasExistingData ?? false;
    return {
      databaseConfigured: true,
      databaseConnected: true,
      databaseType: config.type,
      defaultDatabaseType: getSchemaDialect(),
      activeDatabaseType: getDatabaseKind(),
      schemaReady: true,
      hasAdmin,
      hasExistingData,
      existingData,
      setupDataChoice,
      setupComplete: hasAdmin && !migrationActive,
      setupLocked: localSetupComplete && !hasAdmin,
      config: maskDatabaseConfig(config),
      needsRestart: false,
      defaultSqlitePath: defaultSqlitePath(),
      error: null,
    };
  } catch (error) {
    const needsRestart = error instanceof DatabaseDialectMismatchError || getConfiguredDatabaseKind() !== getDatabaseKind();
    return {
      databaseConfigured: true,
      databaseConnected: false,
      databaseType: config.type,
      defaultDatabaseType: getSchemaDialect(),
      activeDatabaseType: getDatabaseKind(),
      schemaReady: false,
      hasAdmin: false,
      hasExistingData: false,
      existingData: null,
      setupDataChoice: null,
      setupComplete: false,
      setupLocked: localSetupComplete,
      config: maskDatabaseConfig(config),
      needsRestart,
      defaultSqlitePath: defaultSqlitePath(),
      error: friendlyDatabaseError(error),
    };
  }
}

async function ensureSetupWriteAllowed(
  ctx: { user?: { role?: string } | null },
  options: { allowDatabaseRecovery?: boolean } = {},
) {
  if (hasActivePanelMigration()) {
    throw new TRPCError({ code: "CONFLICT", message: "SETUP_MIGRATION_RUNNING" });
  }
  if (ctx.user?.role === "admin") return;
  if (hasLocalSetupCompleteMarker()) {
    throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_LOCKED" });
  }
  const config = readDatabaseConfig();
  if (!config) {
    return;
  }
  try {
    await ensureSetupSchemaReady();
    if (!await hasAdminUser()) return;
  } catch {
    if (options.allowDatabaseRecovery && isDatabaseSetupPendingConfig()) {
      return;
    }
    throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_LOCKED" });
  }
  throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_LOCKED" });
}

async function withSetupWriteLock<T>(
  ctx: { user?: { role?: string } | null },
  work: () => Promise<T>,
  options: { allowDatabaseRecovery?: boolean } = {},
) {
  return withKeyedTaskLock(SETUP_WRITE_LOCK_KEY, async () => {
    await ensureSetupWriteAllowed(ctx, options);
    invalidateSetupSummary();
    try {
      return await work();
    } finally {
      invalidateSetupSummary();
    }
  });
}

async function withSetupDatabaseWrite<T>(
  ctx: Parameters<typeof withSetupWriteLock>[0],
  work: () => Promise<T>,
) {
  return withSetupWriteLock(ctx, async () => {
    try {
      return await work();
    } catch (error) {
      // Keep setup permission/lock failures intact; localize only known DB errors.
      if (error instanceof TRPCError) throw error;
      const message = friendlyDatabaseError(error);
      if (message === (error instanceof Error ? error.message : String(error))) throw error;
      throw new TRPCError({ code: "BAD_REQUEST", message, cause: error });
    }
  }, { allowDatabaseRecovery: true });
}

async function lockInitialAdminCreation() {
  const kind = getDatabaseKind();
  if (!kind || kind === "sqlite") return;
  const table = quoteIdentifier("system_settings");
  const key = quoteIdentifier("key");
  await queryRaw(`SELECT ${key} FROM ${table} WHERE ${key} = ? FOR UPDATE`, ["registrationEnabled"]);
}

declare const __PACKAGED_APPS__: boolean;

async function installSelectedInitialApps(selected: readonly AppId[]) {
  if (typeof __PACKAGED_APPS__ === "undefined" || !__PACKAGED_APPS__ || selected.length === 0) return [] as AppId[];
  const failed: AppId[] = [];
  const origins: Record<string, string> = {};
  // Install dependencies in catalog order. Full bundles can use their local
  // compatibility archives, while lite bundles download the exact package
  // pinned by app-catalog.json from the matching GitHub Release.
  for (const id of selected) {
    try {
      const availability = packageAvailability(id);
      if (!availability.available) await installPack(id);
      origins["appOrigin:" + id] = availability.available ? "本机离线源" : "官方市场 · GitHub";
    } catch (error) {
      failed.push(id);
      console.warn("[Setup] Optional app install failed", id, error instanceof Error ? error.message : String(error));
    }
  }
  if (Object.keys(origins).length) await setSettings(origins).catch(() => console.warn("[Setup] Could not save module origins"));
  return failed;
}

function redactSetupStatusForPublic(status: Awaited<ReturnType<typeof setupStatus>>) {
  return {
    ...status,
    hasExistingData: false,
    existingData: null,
    setupDataChoice: null,
    config: null,
    defaultSqlitePath: "",
    error: status.setupComplete || status.hasAdmin || status.setupLocked ? null : status.error,
  };
}

async function countTableRows(table: string) {
  try {
    const rows = await queryRaw<{ count: number }>(`SELECT ${countAll()} FROM ${quoteIdentifier(table)}`);
    return Number(rows[0]?.count || 0);
  } catch {
    return 0;
  }
}

async function getExistingDataSummary() {
  const counts: Record<string, number> = {};
  for (const table of MIGRATION_TABLES) {
    counts[table] = await countTableRows(table);
  }
  const userCount = counts.users || 0;
  const hostCount = counts.hosts || 0;
  const ruleCount = counts.forward_rules || 0;
  const tunnelCount = counts.tunnels || 0;
  const businessDataCount = Object.entries(counts).reduce((sum, [table, count]) => {
    if (table === "system_settings") return sum;
    if (table === "users") return sum + Math.max(0, count - 1);
    return sum + count;
  }, 0);
  const hasExistingData = businessDataCount > 0;
  return { hasExistingData, businessDataCount, userCount, hostCount, ruleCount, tunnelCount, counts };
}

async function clearExistingPanelData() {
  await reconnectDatabase();
  await ensureDatabaseSchema();
  await withDatabaseTransaction(async () => {
    const settings = await getAllSettings();
    await executeRaw("DELETE FROM rule_task_receipts");
    for (const table of [...MIGRATION_TABLES].reverse()) {
      await executeRaw(`DELETE FROM ${quoteIdentifier(table)}`);
    }
    await setSettings({
      storeEnabled: settings.storeEnabled ?? "false",
      homepageEnabled: settings.homepageEnabled ?? "true",
      homepageCustomEnabled: settings.homepageCustomEnabled ?? "false",
      homepageHtml: settings.homepageHtml ?? "",
      redemptionEnabled: settings.redemptionEnabled ?? "true",
      discountEnabled: settings.discountEnabled ?? "true",
      databaseConfigured: "true",
      databaseType: getDatabaseKind() || "",
      mysqlConfigured: getDatabaseKind() === "mysql" ? "true" : "false",
      mysqlHost: settings.mysqlHost ?? "",
      mysqlDatabase: settings.mysqlDatabase ?? "",
      postgresqlConfigured: getDatabaseKind() === "postgresql" ? "true" : "false",
      postgresqlHost: settings.postgresqlHost ?? "",
      postgresqlDatabase: settings.postgresqlDatabase ?? "",
      sqlitePath: settings.sqlitePath ?? "",
      setupDataChoice: "new-panel",
    });
  });
}

async function saveDatabase(input: DatabaseConfig) {
  await testDatabaseConnection(input);
  writeDatabaseConfig(input);
  if (getSchemaDialect() !== input.type) {
    await closeDatabase();
    setTimeout(() => process.exit(0), 800);
    return {
      ...(await setupStatus()),
      needsRestart: true,
      databaseConfigured: true,
      databaseType: input.type,
      error: "数据库类型已切换，服务正在重启以加载对应的数据库方言",
    };
  }
  const db = await reconnectDatabase();
  if (!db) throw new Error("数据库连接未建立");
  await ensureDatabaseSchema();
  startBackgroundServices();
  await setSettings({
    databaseConfigured: "true",
    databaseType: input.type,
    mysqlConfigured: input.type === "mysql" ? "true" : "false",
    mysqlHost: input.type === "mysql" ? input.mysql.host.trim() : "",
    mysqlDatabase: input.type === "mysql" ? input.mysql.database.trim() : "",
    postgresqlConfigured: input.type === "postgresql" ? "true" : "false",
    postgresqlHost: input.type === "postgresql" ? input.postgresql.host.trim() : "",
    postgresqlDatabase: input.type === "postgresql" ? input.postgresql.database.trim() : "",
    sqlitePath: input.type === "sqlite" ? input.sqlite.path.trim() : "",
  });
  return setupStatus();
}

export const setupRouter = router({
  status: publicProcedure.query(async ({ ctx }) => {
    const status = await setupStatus();
    if (ctx.user?.role === "admin") return status;
    if (status.setupComplete || status.hasAdmin || status.setupLocked) return redactSetupStatusForPublic(status);
    return status;
  }),

  testDatabase: publicProcedure
    .input(databaseSetupInput)
    .mutation(async ({ input, ctx }) => {
      return withSetupDatabaseWrite(ctx, async () => {
        await testDatabaseConnection(input as DatabaseConfig);
        return { success: true };
      });
    }),

  saveDatabase: publicProcedure
    .input(databaseSetupInput)
    .mutation(async ({ input, ctx }) => {
      return withSetupDatabaseWrite(ctx, () => saveDatabase(input as DatabaseConfig));
    }),

  testMysql: publicProcedure
    .input(mysqlConfigInput)
    .mutation(async ({ input, ctx }) => {
      return withSetupDatabaseWrite(ctx, async () => {
        await testDatabaseConnection({ type: "mysql", mysql: input });
        return { success: true };
      });
    }),

  saveMysql: publicProcedure
    .input(mysqlConfigInput)
    .mutation(async ({ input, ctx }) => {
      return withSetupDatabaseWrite(ctx, () => saveDatabase({ type: "mysql", mysql: input }));
    }),

  startMigration: publicProcedure
    .input(z.object({
      oldPanelUrl: z.string().trim().min(1, "请输入旧面板地址"),
      migrationCode: z.string().trim().min(1, "请输入旧面板迁移码"),
      targetPanelUrl: z.string().trim().min(1, "请输入新面板访问地址"),
      dataScope: z.enum(PANEL_MIGRATION_SCOPES).default("essential"),
      seamless: z.boolean().default(false),
    }))
    .mutation(async ({ input, ctx }) => {
      return withSetupWriteLock(ctx, async () => {
        await reconnectDatabase();
        await ensureDatabaseSchema();
        return startPanelMigration(input);
      });
    }),

  migrationStatus: publicProcedure
    .input(z.object({ jobId: z.string().min(1) }))
    .query(({ input }) => getMigrationJob(input.jobId)),

  useExistingData: publicProcedure.mutation(async ({ ctx }) => withSetupWriteLock(ctx, async () => {
    await reconnectDatabase();
    await ensureDatabaseSchema();
    await setSettings({ setupDataChoice: "use-existing" });
    return setupStatus();
  })),

  resetExistingData: publicProcedure.mutation(async ({ ctx }) => withSetupWriteLock(ctx, async () => {
    await clearExistingPanelData();
    return setupStatus();
  })),

  createAdmin: publicProcedure
    .input(z.object({
      email: z.string().email("请输入有效邮箱地址").max(320),
      password: z.string().min(8, "密码至少 8 位").max(128).refine((value) => !!value.trim(), "请输入管理员密码"),
      name: z.string().trim().max(64).optional(),
      apps: z.array(z.enum(appIds)).max(appIds.length).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withSetupWriteLock(ctx, async () => {
        await reconnectDatabase();
        await ensureDatabaseSchema();
        const initialApps = createInitialAppState(input.apps);
        const id = await withDatabaseTransaction(async () => {
          await lockInitialAdminCreation();
          const settings = await getAllSettings();
          const existing = await getExistingDataSummary();
          const fresh = settings[appSetting] == null && settings.setupDataChoice !== "use-existing"
            && !existing.hasExistingData && existing.userCount === 0;
          const createdId = await createInitialAdmin(input);
          await setSettings({
            setupDataChoice: fresh ? "new-panel" : settings.setupDataChoice || "use-existing",
            ...(fresh ? {
              [appSetting]: JSON.stringify(initialApps),
              [unusedCommerceKey]: initialApps.installed.includes("commerce") ? "false" : "true",
            } : {}),
          });
          return createdId;
        });
        // Optional package downloads must never prevent the administrator from
        // entering a freshly initialized panel. Failed packages remain in the
        // selected state and can be retried from App Center.
        const appInstallFailures = await installSelectedInitialApps(initialApps.installed);
        markLocalSetupComplete();
        return { id, success: true, appInstallFailures };
      });
    }),

  updateAdmin: publicProcedure
    .input(z.object({
      email: z.string().email("请输入有效邮箱地址").max(320),
      password: z.string().max(128).optional(),
      name: z.string().trim().max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withSetupWriteLock(ctx, async () => {
        await reconnectDatabase();
        await ensureDatabaseSchema();
        if (input.password !== undefined && !input.password.trim()) {
          throw new Error("新密码不能为空");
        }
        if (input.password && input.password.length < 8) {
          throw new Error("密码至少 8 位");
        }
        const id = await withDatabaseTransaction(async () => {
          const updatedId = await updateInitialAdmin(input);
          const existingData = await getExistingDataSummary();
          await setSettings({ setupDataChoice: existingData.hasExistingData ? "use-existing" : "new-panel" });
          return updatedId;
        });
        markLocalSetupComplete();
        return { id, success: true };
      });
    }),
});
