import { t as translateText } from "@/i18n";
import LanguageSelector from "@/components/LanguageSelector";
import { ForwardXLogo } from "@/components/ForwardXLogo";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Check,
  CheckCircle2,
  Database,
  CreditCard,
  Globe2,
  Handshake,
  KeyRound,
  LifeBuoy,
  Loader2,
  MoveRight,
  Package,
  RotateCcw,
  Server,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCog,
  Users,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { pollingInterval } from "@/lib/polling";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { toast } from "@/lib/localizedToast";
import { type PanelMigrationScope } from "@shared/panelMigration";
import { appIds, apps, type AppId } from "@shared/panelApps";
import { setupDatabaseConfigKey, setupDatabaseRestartReady, type SetupDatabaseRestart } from "@/lib/setupDatabase";

type DatabaseType = "mysql" | "postgresql" | "sqlite";
type SetupMode = "new" | "migrate" | null;

const steps = [
  { id: 1, title: "连接数据库", icon: Database },
  { id: 2, title: "导入旧数据", icon: Sparkles },
  { id: 3, title: "创建管理员", icon: ShieldCheck },
] as const;

function databaseTypeLabel(type: string | null | undefined) {
  if (type === "postgresql") return "PostgreSQL";
  if (type === "mysql") return "MySQL";
  if (type === "sqlite") return "SQLite";
  return translateText("未配置");
}

function databaseConfigSummary(config: any) {
  if (!config?.type) return "";
  if (config.type === "sqlite") return config.sqlite?.path || "";
  const external = config.type === "postgresql" ? config.postgresql : config.mysql;
  if (!external) return "";
  return `${external.user || "-"}@${external.host || "-"}:${external.port || "-"} / ${external.database || "-"}`;
}

function visibleSavedPassword(value: unknown) {
  const text = String(value || "");
  return text === "********" ? "" : text;
}

export default function Setup() {
  const [, refreshLanguage] = useState(0);
  const utils = trpc.useUtils();
  const confirmDialog = useConfirmDialog();
  const [databaseRestart, setDatabaseRestart] = useState<SetupDatabaseRestart | null>(null);
  const [restartSlow, setRestartSlow] = useState(false);
  const databaseChoiceTouched = useRef(false);
  const status = trpc.setup.status.useQuery(undefined, {
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: pollingInterval(databaseRestart ? "interactive" : "active"),
    refetchIntervalInBackground: !!databaseRestart,
  });
  const defaultSqlitePath = status.data?.defaultSqlitePath || "/data/forwardx.db";
  const [step, setStep] = useState(1);
  const [databaseStepReviewed, setDatabaseStepReviewed] = useState(false);
  const [loadedDatabaseConfigKey, setLoadedDatabaseConfigKey] = useState("");
  const [databaseType, setDatabaseType] = useState<DatabaseType>("sqlite");
  const [mode, setMode] = useState<SetupMode>(null);
  const [mysql, setMysql] = useState({
    host: "127.0.0.1",
    port: 3306,
    user: "forwardx",
    password: "",
    database: "forwardx",
    ssl: false,
  });
  const [postgresql, setPostgresql] = useState({
    host: "127.0.0.1",
    port: 5432,
    user: "forwardx",
    password: "",
    database: "forwardx",
    ssl: false,
  });
  const [sqlitePath, setSqlitePath] = useState(defaultSqlitePath);
  const [admin, setAdmin] = useState({ email: "", password: "", name: "" });
  const [adminPasswordConfirmation, setAdminPasswordConfirmation] = useState("");
  const [initialApps, setInitialApps] = useState<AppId[]>([]);
  const [migration, setMigration] = useState<{
    oldPanelUrl: string;
    migrationCode: string;
    targetPanelUrl: string;
    dataScope: PanelMigrationScope;
    seamless: boolean;
  }>({ oldPanelUrl: "", migrationCode: "", targetPanelUrl: window.location.origin, dataScope: "essential", seamless: true });
  const [jobId, setJobId] = useState<string | null>(null);

  useEffect(() => {
    if (!sqlitePath || sqlitePath === "/data/forwardx.db") setSqlitePath(defaultSqlitePath);
  }, [defaultSqlitePath, sqlitePath]);

  const databaseConfig = useMemo(
    () =>
      databaseType === "mysql"
        ? { type: "mysql" as const, mysql }
        : databaseType === "postgresql"
          ? { type: "postgresql" as const, postgresql }
        : { type: "sqlite" as const, sqlite: { path: sqlitePath || defaultSqlitePath } },
    [databaseType, defaultSqlitePath, mysql, postgresql, sqlitePath],
  );
  const externalDatabase = databaseType === "postgresql" ? postgresql : mysql;
  const setExternalDatabase = databaseType === "postgresql" ? setPostgresql : setMysql;
  const externalDefaultPort = databaseType === "postgresql" ? 5432 : 3306;

  const data = status.data;
  const configuredDatabase = data?.config as any;
  const configuredDatabaseKey = useMemo(() => JSON.stringify(configuredDatabase || null), [configuredDatabase]);
  const configuredDatabaseType = String(configuredDatabase?.type || data?.databaseType || data?.activeDatabaseType || "");
  const configuredDatabaseLabel = databaseTypeLabel(configuredDatabaseType);
  const configuredDatabaseText = databaseConfigSummary(configuredDatabase);
  const dbReady = !!data?.databaseConnected && !!data?.schemaReady;
  const setupLocked = !!data?.setupLocked;
  const hasAdmin = !!data?.hasAdmin;
  const hasExistingData = !!data?.hasExistingData;
  const existingData = data?.existingData;
  useEffect(() => {
    if (!configuredDatabase?.type && data && !loadedDatabaseConfigKey) {
      if (!databaseChoiceTouched.current) setDatabaseType(data.defaultDatabaseType);
      setLoadedDatabaseConfigKey(configuredDatabaseKey);
      return;
    }
    if (!configuredDatabase?.type || configuredDatabaseKey === loadedDatabaseConfigKey) return;
    if (configuredDatabase.type === "postgresql" && configuredDatabase.postgresql) {
      setDatabaseType("postgresql");
      setPostgresql({
        host: configuredDatabase.postgresql.host || "127.0.0.1",
        port: Number(configuredDatabase.postgresql.port || 5432),
        user: configuredDatabase.postgresql.user || "forwardx",
        password: visibleSavedPassword(configuredDatabase.postgresql.password),
        database: configuredDatabase.postgresql.database || "forwardx",
        ssl: !!configuredDatabase.postgresql.ssl,
      });
    } else if (configuredDatabase.type === "mysql" && configuredDatabase.mysql) {
      setDatabaseType("mysql");
      setMysql({
        host: configuredDatabase.mysql.host || "127.0.0.1",
        port: Number(configuredDatabase.mysql.port || 3306),
        user: configuredDatabase.mysql.user || "forwardx",
        password: visibleSavedPassword(configuredDatabase.mysql.password),
        database: configuredDatabase.mysql.database || "forwardx",
        ssl: !!configuredDatabase.mysql.ssl,
      });
    } else if (configuredDatabase.type === "sqlite") {
      setDatabaseType("sqlite");
      setSqlitePath(configuredDatabase.sqlite?.path || defaultSqlitePath);
    }
    setLoadedDatabaseConfigKey(configuredDatabaseKey);
  }, [configuredDatabase, configuredDatabaseKey, data, defaultSqlitePath, loadedDatabaseConfigKey]);

  const databaseConfigMatchesSaved = useMemo(() => {
    const savedKey = setupDatabaseConfigKey(configuredDatabase, defaultSqlitePath);
    return !!savedKey && savedKey === setupDatabaseConfigKey(databaseConfig, defaultSqlitePath);
  }, [configuredDatabase, databaseConfig, defaultSqlitePath]);

  const canContinueWithSavedDatabase = dbReady
    && !!data?.databaseConfigured
    && databaseConfigMatchesSaved
    && (databaseType === "sqlite" || !externalDatabase.password.trim());

  useEffect(() => {
    if (databaseRestart) {
      if (setupDatabaseRestartReady(databaseRestart, data, status.dataUpdatedAt)) {
        setDatabaseRestart(null);
        setDatabaseStepReviewed(false);
        setStep(2);
        toast.success(translateText("数据库已初始化"));
      }
      return;
    }
    if (!databaseStepReviewed && dbReady && step === 1 && status.data?.databaseConfigured) setStep(2);
  }, [databaseRestart, databaseStepReviewed, data, dbReady, status.dataUpdatedAt, step]);

  useEffect(() => {
    setRestartSlow(false);
    if (!databaseRestart) return;
    const timer = window.setTimeout(() => setRestartSlow(true), 60_000);
    return () => window.clearTimeout(timer);
  }, [databaseRestart]);

  const saveDatabase = trpc.setup.saveDatabase.useMutation({
    onSuccess: async (next, input) => {
      if (next?.needsRestart) {
        // Do not accept cached readiness from the old database, including after reviewing step 1.
        setDatabaseRestart({ configKey: setupDatabaseConfigKey(input, defaultSqlitePath), afterUpdatedAt: status.dataUpdatedAt });
        await utils.setup.status.invalidate();
        return;
      }
      await utils.setup.status.invalidate();
      setDatabaseStepReviewed(false);
      toast.success(translateText("数据库已初始化"));
      setStep(2);
    },
    onError: (error) => toast.error(error.message || translateText("数据库连接失败")),
  });

  const createAdmin = trpc.setup.createAdmin.useMutation({
    onSuccess: async (result) => {
      if (result.appInstallFailures?.length) {
        toast.warning(translateText("管理员已创建，但部分可选模块安装失败。登录后可在应用中心重试。"));
      } else {
        toast.success(translateText("管理员账户已创建，请登录"));
      }
      await utils.setup.status.invalidate();
      window.location.href = "/login";
    },
    onError: (error) => toast.error(error.message || translateText("创建管理员失败")),
  });

  const updateAdmin = trpc.setup.updateAdmin.useMutation({
    onSuccess: async () => {
      toast.success(translateText("管理员账户已更新，请登录"));
      await utils.setup.status.invalidate();
      window.location.href = "/login";
    },
    onError: (error) => toast.error(error.message || translateText("更新管理员失败")),
  });

  const startMigration = trpc.setup.startMigration.useMutation({
    onSuccess: (job) => {
      setJobId(job.id);
      toast.success(translateText("迁移任务已开始"));
    },
    onError: (error) => toast.error(error.message || translateText("启动迁移失败")),
  });

  const useExistingData = trpc.setup.useExistingData.useMutation({
    onSuccess: async () => {
      toast.success(translateText("已选择使用以前的数据"));
      await utils.setup.status.invalidate();
      window.location.href = "/login";
    },
    onError: (error) => toast.error(error.message || translateText("使用旧数据失败")),
  });

  const resetExistingData = trpc.setup.resetExistingData.useMutation({
    onSuccess: async () => {
      toast.success(translateText("旧数据已清空，请创建新管理员"));
      await utils.setup.status.invalidate();
      setMode("new");
      setStep(3);
    },
    onError: (error) => toast.error(error.message || translateText("清空旧数据失败")),
  });

  const migrationStatus = trpc.setup.migrationStatus.useQuery(
    { jobId: jobId || "" },
    { enabled: !!jobId, refetchInterval: (query) => (query.state.data?.status === "success" || query.state.data?.status === "failed" ? false : 1200) },
  );

  useEffect(() => {
    if (migrationStatus.data?.status === "success") {
      toast.success(translateText("迁移完成，请使用旧面板账户登录"));
      setTimeout(() => {
        window.location.href = "/login";
      }, 1000);
    }
    if (migrationStatus.data?.status === "failed") {
      toast.error(migrationStatus.data.error || translateText("迁移失败"));
    }
  }, [migrationStatus.data?.status, migrationStatus.data?.error]);

  const handleDatabaseNext = () => {
    if (databaseRestart || saveDatabase.isPending) return;
    if (canContinueWithSavedDatabase) {
      setDatabaseStepReviewed(false);
      setStep(2);
      return;
    }
    saveDatabase.mutate(databaseConfig);
  };

  const handleReviewDatabaseStep = () => {
    setDatabaseStepReviewed(true);
    setStep(1);
  };

  const handleModeNext = () => {
    if (!mode) {
      toast.error(translateText("请选择新面板或迁移旧数据"));
      return;
    }
    if (mode === "migrate") {
      if (!migration.oldPanelUrl.trim() || !migration.migrationCode.trim()) {
        toast.error(translateText("请输入旧面板地址和迁移码"));
        return;
      }
      startMigration.mutate(migration);
      return;
    }
    if (hasExistingData && hasAdmin && data?.setupDataChoice !== "new-panel") {
      toast.info(translateText("检测到当前数据库已有业务数据，请先选择使用旧数据或清空后新建"));
      return;
    }
    setStep(3);
  };

  const handleAdminSubmit = () => {
    const email = admin.email.trim().toLowerCase();
    if (!email) {
      toast.error(translateText("请输入管理员邮箱"));
      return;
    }
    if (!hasAdmin && !admin.password.trim()) {
      toast.error(translateText("请输入管理员密码"));
      return;
    }
    if (admin.password && admin.password !== adminPasswordConfirmation) {
      toast.error(translateText("两次输入的管理员密码不一致"));
      return;
    }
    if (hasAdmin) {
      updateAdmin.mutate({
        email,
        password: admin.password || undefined,
        name: admin.name.trim() || undefined,
      });
    } else {
      createAdmin.mutate({
        email,
        password: admin.password,
        name: admin.name.trim() || undefined,
        apps: mode === "new" ? initialApps : undefined,
      });
    }
  };

  const toggleInitialApp = (id: AppId) => {
    setInitialApps(current => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
        // Removing a dependency also removes selected children. This keeps the
        // state valid while making the dependency visible in the UI.
        for (const child of appIds) if (apps[child].requires === id) next.delete(child);
      } else {
        next.add(id);
        const dependency = apps[id].requires;
        if (dependency) next.add(dependency);
      }
      return appIds.filter(appId => next.has(appId));
    });
  };

  const initialAppIcons: Record<AppId, typeof Package> = {
    commerce: Package,
    payments: CreditCard,
    operations: BarChart3,
    tickets: LifeBuoy,
    announcements: Sparkles,
    affiliates: Handshake,
    lookingGlass: Globe2,
    messaging: Send,
  };

  return (
    <div className="pearl-setup min-h-screen px-4 py-8 text-foreground">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <div className="self-end"><LanguageSelector setup onLanguageChange={() => refreshLanguage(value => value + 1)} /></div>
        <div className="text-center">
          <ForwardXLogo size={56} className="mx-auto" alt="ForwardX" />

          <h1 className="mt-4 text-2xl font-semibold tracking-tight">{translateText("ForwardX 首次部署")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{translateText("按步骤完成数据库初始化、旧面板迁移和管理员配置。")}</p>
        </div>

        <div className="pearl-setup-steps">
          <div className="grid gap-3 sm:grid-cols-3">
            {steps.map((item) => {
              const Icon = item.icon;
              const active = step === item.id;
              const done = step > item.id || (item.id === 1 && dbReady) || (item.id === 3 && hasAdmin && step > 2);
              return (
                <div
                  key={item.id}
                  className={`flex items-center gap-3 rounded-md border px-3 py-2 transition-all duration-300 ${
                    active ? "border-primary/40 bg-primary/10 text-primary" : done ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-border/50 bg-card/70 text-muted-foreground"
                  }`}
                >
                  <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${done ? "bg-emerald-600 text-white" : active ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                    {done ? <Check className="h-4 w-4" /> : <Icon className="h-4 w-4" />}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs">{translateText("步骤 ")}{item.id}</p>
                    <p className="truncate text-sm font-medium">{translateText(item.title)}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {databaseRestart && (
          <Alert role="status" aria-live="polite">
            <Loader2 className="h-4 w-4 animate-spin" />
            <AlertTitle>{translateText("等待服务重启")}</AlertTitle>
            <AlertDescription className="space-y-3">
              <p>{translateText("数据库配置已保存，服务恢复并初始化完成后将自动继续，无需刷新页面。")}</p>
              {restartSlow && <p>{translateText("等待时间较长，请检查服务是否已重启及数据库连接情况；恢复后仍会自动继续。")}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" disabled={status.isFetching} onClick={() => void status.refetch()}>{translateText("重新检查")}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => { setDatabaseStepReviewed(true); setDatabaseRestart(null); }}>{translateText("返回修改")}</Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {data?.error && (!databaseRestart || !data.needsRestart) && (
          <Alert variant={data.needsRestart ? "default" : "destructive"}>
            <AlertTitle>{data.needsRestart ? translateText("等待服务重启") : translateText("数据库连接异常")}</AlertTitle>
            <AlertDescription>{data.error}</AlertDescription>
          </Alert>
        )}

        {setupLocked && (
          <Alert variant="destructive">
            <ShieldCheck className="h-4 w-4" />
            <AlertTitle>{translateText("检测到已有面板的初始化锁")}</AlertTitle>
            <AlertDescription>{translateText("为防止公网访问者抢建管理员，当前数据库不能直接重新初始化。请恢复原数据库和管理员账号，或在主机确认备份后完整卸载并删除 Docker 数据卷，再重新安装。")}</AlertDescription>
          </Alert>
        )}

        <div className="overflow-hidden">
          <div className="tab-content-enter transition-all duration-300 ease-out" data-state="active" key={step}>
            {step === 1 && (
              <Card className="border-border">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Database className="h-4 w-4" />{translateText("连接数据库")}</CardTitle>
                  <CardDescription>{translateText("选择数据库并初始化。")}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-5">
                  <fieldset className="grid min-w-0 gap-5" disabled={!data || saveDatabase.isPending || !!databaseRestart} aria-busy={saveDatabase.isPending || !!databaseRestart}>
                  <div className="grid gap-3 sm:grid-cols-3">
                    {(["sqlite", "mysql", "postgresql"] as DatabaseType[]).map((type) => (
                      <button
                        key={type}
                        type="button"
                        onClick={() => { databaseChoiceTouched.current = true; setDatabaseType(type); }}
                        className={`rounded-lg border p-4 text-left transition ${databaseType === type ? "border-primary/50 bg-primary/10 shadow-sm" : "border-border bg-card/80 hover:border-primary/30"}`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="font-semibold">
                            {type === "sqlite" ? translateText("SQLite 本地数据库") : type === "mysql" ? translateText("MySQL 外部数据库") : translateText("PostgreSQL 外部数据库")}
                          </div>
                          {databaseType === type && <CheckCircle2 className="h-4 w-4 text-primary" />}
                        </div>
                        <p className="mt-2 text-sm text-muted-foreground">
                          {type === "sqlite" ? translateText("适合单机部署。") : type === "mysql" ? translateText("适合现有 MySQL 环境。") : translateText("适合 PostgreSQL 环境。")}
                        </p>
                      </button>
                    ))}
                  </div>

                  <Alert className="border-primary/20 bg-primary/5 text-primary">
                    <Database className="h-4 w-4" />
                    <AlertTitle>{translateText("数据库版本要求")}</AlertTitle>
                    <AlertDescription>{translateText("SQLite 无需额外服务；MySQL 需要 8.0.13 或更高版本；PostgreSQL 建议使用 12 或更高版本。")}</AlertDescription>
                  </Alert>

                  {dbReady && data?.databaseConfigured && (
                    <Alert className="border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200">
                      <Database className="h-4 w-4 text-emerald-700" />
                      <AlertTitle>{translateText("当前已连接 ")}{configuredDatabaseLabel}{translateText(" 数据库")}</AlertTitle>
                      <AlertDescription>
                        {configuredDatabaseText || translateText("数据库连接正常。")}{translateText(" 如需修改数据库配置，请选择新的数据库类型并重新保存。")}</AlertDescription>
                    </Alert>
                  )}

                  {databaseType === "sqlite" ? (
                    <div className="space-y-2">
                      <Label>{translateText("SQLite 数据文件")}</Label>
                      <Input value={sqlitePath} onChange={(e) => setSqlitePath(e.target.value)} placeholder={defaultSqlitePath} />
                    </div>
                  ) : (
                    <div className="grid gap-4">
                      <div className="grid gap-4 sm:grid-cols-[1fr_120px]">
                        <div className="space-y-2">
                          <Label>{translateText("地址")}</Label>
                          <Input value={externalDatabase.host} onChange={(e) => setExternalDatabase({ ...externalDatabase, host: e.target.value })} placeholder="127.0.0.1" />
                        </div>
                        <div className="space-y-2">
                          <Label>{translateText("端口")}</Label>
                          <Input type="number" min={1} max={65535} value={externalDatabase.port} onChange={(e) => setExternalDatabase({ ...externalDatabase, port: Number(e.target.value || externalDefaultPort) })} />
                        </div>
                      </div>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                          <Label>{translateText("数据库名")}</Label>
                          <Input value={externalDatabase.database} onChange={(e) => setExternalDatabase({ ...externalDatabase, database: e.target.value })} />
                        </div>
                        <div className="space-y-2">
                          <Label>{translateText("用户名")}</Label>
                          <Input value={externalDatabase.user} onChange={(e) => setExternalDatabase({ ...externalDatabase, user: e.target.value })} />
                        </div>
                      </div>
                      <div className="space-y-2">
                        <Label>{translateText("密码")}</Label>
                        <Input type="password" value={externalDatabase.password} onChange={(e) => setExternalDatabase({ ...externalDatabase, password: e.target.value })} />
                      </div>
                      <div className="flex items-center justify-between rounded-md border border-border/50 bg-card/80 p-3">
                        <div>
                          <p className="text-sm font-medium">{translateText("启用 SSL")}</p>
                          <p className="text-xs text-muted-foreground">{translateText("远程数据库或云数据库可按需开启。")}</p>
                        </div>
                        <Switch checked={externalDatabase.ssl} onCheckedChange={(ssl) => setExternalDatabase({ ...externalDatabase, ssl })} />
                      </div>
                    </div>
                  )}

                  <div className="flex justify-end">
                    <Button disabled={saveDatabase.isPending || !!databaseRestart} onClick={handleDatabaseNext}>
                      {(saveDatabase.isPending || databaseRestart) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {databaseRestart ? translateText("等待服务重启") : canContinueWithSavedDatabase ? translateText("继续下一步") : translateText("保存并连接")}
                      {!saveDatabase.isPending && !databaseRestart && <ArrowRight className="ml-2 h-4 w-4" />}
                    </Button>
                  </div>
                  </fieldset>
                </CardContent>
              </Card>
            )}

            {step === 2 && (
              <Card className="border-border">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Sparkles className="h-4 w-4" />{translateText("新面板或旧数据迁移")}</CardTitle>
                  <CardDescription>{translateText("新建面板或导入旧数据。")}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-5">
                  {dbReady && data?.databaseConfigured && (
                    <div className="flex flex-col gap-3 rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-medium text-emerald-800 dark:text-emerald-200">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />{translateText("已连接 ")}{configuredDatabaseLabel}{translateText(" 数据库")}</div>
                        {configuredDatabaseText && (
                          <p className="mt-1 truncate text-xs text-emerald-700/80" title={configuredDatabaseText}>
                            {configuredDatabaseText}
                          </p>
                        )}
                      </div>
                      <Button variant="outline" size="sm" className="shrink-0 bg-card/80" onClick={handleReviewDatabaseStep}>{translateText("查看或修改数据库")}</Button>
                    </div>
                  )}

                  {hasExistingData && hasAdmin && data?.setupDataChoice !== "new-panel" && (
                    <div className="grid gap-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4">
                      <Alert className="border-amber-500/30 bg-card/80">
                        <ShieldCheck className="h-4 w-4" />
                        <AlertTitle>{translateText("检测到当前数据库已有面板业务数据")}</AlertTitle>
                        <AlertDescription>{translateText("当前数据库已有主机、规则、隧道、订单或其他业务数据。")}</AlertDescription>
                      </Alert>
                      <div className="grid gap-3 sm:grid-cols-4">
                        <div className="rounded-md border bg-card/80 p-3">
                          <Users className="h-4 w-4 text-primary" />
                          <p className="mt-2 text-xs text-muted-foreground">{translateText("用户")}</p>
                          <p className="text-lg font-semibold">{existingData?.userCount ?? 0}</p>
                        </div>
                        <div className="rounded-md border bg-card/80 p-3">
                          <Server className="h-4 w-4 text-primary" />
                          <p className="mt-2 text-xs text-muted-foreground">{translateText("主机")}</p>
                          <p className="text-lg font-semibold">{existingData?.hostCount ?? 0}</p>
                        </div>
                        <div className="rounded-md border bg-card/80 p-3">
                          <Sparkles className="h-4 w-4 text-primary" />
                          <p className="mt-2 text-xs text-muted-foreground">{translateText("规则")}</p>
                          <p className="text-lg font-semibold">{existingData?.ruleCount ?? 0}</p>
                        </div>
                        <div className="rounded-md border bg-card/80 p-3">
                          <KeyRound className="h-4 w-4 text-primary" />
                          <p className="mt-2 text-xs text-muted-foreground">{translateText("隧道")}</p>
                          <p className="text-lg font-semibold">{existingData?.tunnelCount ?? 0}</p>
                        </div>
                      </div>
                      <div className="flex flex-col gap-3 sm:flex-row">
                        <Button disabled={useExistingData.isPending} onClick={() => {
                          useExistingData.mutate();
                        }}>
                          {useExistingData.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{translateText("使用以前的数据")}</Button>
                        <Button
                          variant="destructive"
                          disabled={resetExistingData.isPending}
                          onClick={async () => {
                            if (await confirmDialog({
                              title: translateText("清空面板数据"),
                              description: translateText("确定要清空当前数据库中的 ForwardX 面板数据，并作为新面板重新初始化吗？此操作不可撤销。"),
                              confirmText: translateText("清空"),
                              tone: "destructive",
                            })) {
                              resetExistingData.mutate();
                            }
                          }}
                        >
                          {resetExistingData.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Trash2 className="mr-2 h-4 w-4" />}{translateText("清空并作为新面板")}</Button>
                      </div>
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      disabled={hasExistingData && hasAdmin && data?.setupDataChoice !== "new-panel"}
                      onClick={() => setMode("new")}
                      className={`rounded-lg border p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${mode === "new" ? "border-emerald-500/50 bg-emerald-500/10" : "border-border bg-card/80 hover:border-emerald-400/40"}`}
                    >
                      <div className="font-semibold">{translateText("作为新面板使用")}</div>
                      <p className="mt-2 text-sm text-muted-foreground">{translateText("不导入旧数据。")}</p>
                    </button>
                    <button type="button" onClick={() => setMode("migrate")} className={`rounded-lg border p-4 text-left transition ${mode === "migrate" ? "border-primary/50 bg-primary/10" : "border-border bg-card/80 hover:border-primary/30"}`}>
                      <div className="font-semibold">{translateText("从旧面板导入数据")}</div>
                      <p className="mt-2 text-sm text-muted-foreground">{translateText("使用旧面板迁移码导入。")}</p>
                    </button>
                  </div>

                  {mode === "migrate" && (
                    <div className="grid gap-4 rounded-lg border bg-card/80 p-4">
                      <Alert>
                        <KeyRound className="h-4 w-4" />
                        <AlertTitle>{translateText("迁移码规则")}</AlertTitle>
                        <AlertDescription>{translateText("迁移码 5 分钟有效，使用后失效。")}</AlertDescription>
                      </Alert>
                      <Alert className="border-primary/20 bg-primary/5 text-primary">
                        <Database className="h-4 w-4" />
                        <AlertTitle>{translateText("迁移前请确认数据库版本")}</AlertTitle>
                        <AlertDescription>{translateText("MySQL 需要 8.0.13 或更高版本；PostgreSQL 建议使用 12 或更高版本。")}</AlertDescription>
                      </Alert>
                      <div className="space-y-2">
                        <Label className="flex items-center justify-between">{translateText("无缝迁移（旧地址转交）")}<Switch checked={migration.seamless} onCheckedChange={(seamless) => setMigration({ ...migration, seamless })} /></Label>
                        <p className="text-xs text-muted-foreground">{translateText("保留转发进程和旧数据库；旧地址必须持续运行。仅支持单实例且同库无其他写入的面板，要求两端版本、数据库类型一致，目标无业务数据，全部 Agent 至少为当前版本。迁移期间暂停面板操作，不自动升级 Agent。")}</p>
                        <Label>{translateText("迁移内容")}</Label>
                        <Tabs
                          value={migration.dataScope}
                          onValueChange={(value) => setMigration({ ...migration, dataScope: value as PanelMigrationScope })}
                        >
                          <TabsList className="grid h-auto w-full grid-cols-2">
                            <TabsTrigger value="essential">{translateText("关键数据迁移")}</TabsTrigger>
                            <TabsTrigger value="full">{translateText("全量迁移")}</TabsTrigger>
                          </TabsList>
                        </Tabs>
                        <p className="text-xs text-muted-foreground">
                          {migration.dataScope === "essential"
                            ? translateText("保留用户、主机、规则、计费和设置，跳过监控、延迟与测试历史。")
                            : translateText("迁移全部数据；两端均为 SQLite 且目标库为空时自动使用数据库快速传输。")}
                        </p>
                      </div>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                          <Label>{translateText("旧面板地址")}</Label>
                          <Input value={migration.oldPanelUrl} onChange={(e) => setMigration({ ...migration, oldPanelUrl: e.target.value })} placeholder={translateText("http://旧IP:3000 或 https://panel.example.com")} />
                        </div>
                        <div className="space-y-2">
                          <Label>{translateText("旧面板迁移码")}</Label>
                          <Input value={migration.migrationCode} onChange={(e) => setMigration({ ...migration, migrationCode: e.target.value.toUpperCase() })} placeholder={translateText("24 位迁移码")} />
                        </div>
                      </div>
                      <div className="space-y-2">
                        <Label>{translateText("新面板访问地址")}</Label>
                        <Input value={migration.targetPanelUrl} onChange={(e) => setMigration({ ...migration, targetPanelUrl: e.target.value })} />
                      </div>
                      {migrationStatus.data && (
                        <div className="rounded-lg border border-primary/15 bg-primary/5 p-4">
                          <div className="flex items-center justify-between text-sm">
                            <span className="font-medium">{migrationStatus.data.step}</span>
                            <span>{migrationStatus.data.progress}%</span>
                          </div>
                          <Progress value={migrationStatus.data.progress} className="mt-3" />
                          <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                            {migrationStatus.data.status === "running" && <RotateCcw className="h-3.5 w-3.5 animate-spin" />}
                            {migrationStatus.data.status === "success" && <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />}
                            {migrationStatus.data.error || translateText("正在验证新面板和转发状态，请保持新旧面板可访问。")}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex justify-between">
                    <Button variant="outline" onClick={handleReviewDatabaseStep}>
                      <ArrowLeft className="mr-2 h-4 w-4" />{translateText("上一步")}</Button>
                    <Button disabled={startMigration.isPending || !!jobId} onClick={handleModeNext}>
                      {startMigration.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : mode === "migrate" ? <MoveRight className="mr-2 h-4 w-4" /> : null}
                      {mode === "migrate" ? translateText("开始迁移") : translateText("下一步")}
                      {mode !== "migrate" && <ArrowRight className="ml-2 h-4 w-4" />}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            {step === 3 && (
              <Card className="border-border">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <UserCog className="h-4 w-4" />
                    {hasAdmin ? translateText("确认管理员账户") : translateText("创建管理员账户")}
                  </CardTitle>
                  <CardDescription>
                    {hasAdmin ? translateText("确认管理员账户。") : translateText("创建初始管理员。")}
                  </CardDescription>
                </CardHeader>
                <form onSubmit={(event) => { event.preventDefault(); handleAdminSubmit(); }} autoComplete="on">
                <CardContent className="grid gap-4">
                  {!hasAdmin && mode === "new" && (
                    <section className="grid gap-3 rounded-lg border border-primary/20 bg-primary/5 p-4" aria-labelledby="setup-initial-apps-title">
                      <div>
                        <h2 id="setup-initial-apps-title" className="text-sm font-semibold">{translateText("初始化可选模块")}</h2>
                        <p className="mt-1 text-xs text-muted-foreground">{translateText("默认保持当前轻量配置。可在这里直接安装并启用需要的模块，之后也可以在应用中心调整。")}</p>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {appIds.map(id => {
                          const item = apps[id];
                          const Icon = initialAppIcons[id];
                          const selected = initialApps.includes(id);
                          const dependency = item.requires ? apps[item.requires].name : "";
                          return (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => toggleInitialApp(id)}
                              className={`flex items-start gap-3 rounded-md border p-3 text-left transition ${selected ? "border-primary/45 bg-primary/10" : "border-border bg-card/70 hover:border-primary/30"}`}
                            >
                              <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${selected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>
                                {selected ? <Check className="h-4 w-4" /> : <Icon className="h-4 w-4" />}
                              </span>
                              <span className="min-w-0">
                                <span className="block text-sm font-medium">{translateText(item.name)}</span>
                                <span className="mt-0.5 block text-xs text-muted-foreground">{translateText(item.description)}</span>
                                {dependency && <span className="mt-1 block text-[11px] text-primary/80">{translateText("依赖")}：{translateText(dependency)}</span>}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  )}
                  {hasAdmin && (
                    <Alert>
                      <ShieldCheck className="h-4 w-4" />
                      <AlertTitle>{translateText("已存在管理员账户")}</AlertTitle>
                      <AlertDescription>{translateText("如果不需要更改管理员信息，可以直接前往登录页。")}</AlertDescription>
                    </Alert>
                  )}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="setup-admin-email">{translateText("管理员邮箱")}</Label>
                      <Input
                        id="setup-admin-email"
                        name="username"
                        type="email"
                        value={admin.email}
                        onChange={(e) => setAdmin({ ...admin, email: e.target.value })}
                        placeholder="admin@example.com"
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="setup-admin-name">{translateText("显示名称")}</Label>
                      <Input id="setup-admin-name" name="name" value={admin.name} onChange={(e) => setAdmin({ ...admin, name: e.target.value })} placeholder={translateText("管理员")} />
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="setup-admin-password">{hasAdmin ? translateText("新密码（留空不修改）") : translateText("密码")}</Label>
                      <Input
                        id="setup-admin-password"
                        name="new-password"
                        type="password"
                        value={admin.password}
                        onChange={(e) => setAdmin({ ...admin, password: e.target.value })}
                        placeholder={translateText("至少 8 位")}
                        autoComplete="new-password"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="setup-admin-password-confirmation">{hasAdmin ? translateText("确认新密码") : translateText("确认密码")}</Label>
                      <Input
                        id="setup-admin-password-confirmation"
                        name="new-password-confirmation"
                        type="password"
                        value={adminPasswordConfirmation}
                        onChange={(e) => setAdminPasswordConfirmation(e.target.value)}
                        placeholder={admin.password ? translateText("再次输入密码") : hasAdmin ? translateText("留空不修改") : translateText("再次输入密码")}
                        autoComplete="new-password"
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
                    <Button type="button" variant="outline" onClick={() => setStep(2)}>
                      <ArrowLeft className="mr-2 h-4 w-4" />{translateText("上一步")}</Button>
                    <div className="flex flex-col gap-3 sm:flex-row">
                      {hasAdmin && (
                        <Button type="button" variant="outline" onClick={() => { window.location.href = "/login"; }}>{translateText("直接登录")}</Button>
                      )}
                      <Button type="submit" disabled={createAdmin.isPending || updateAdmin.isPending}>
                        {(createAdmin.isPending || updateAdmin.isPending) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {hasAdmin ? translateText("保存并登录") : translateText("创建并登录")}
                      </Button>
                    </div>
                  </div>
                </CardContent>
                </form>
              </Card>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
