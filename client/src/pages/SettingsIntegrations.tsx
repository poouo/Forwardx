import { t as translateText } from "@/i18n";
import McpAccessCard from "@/components/McpAccessCard";
import AiModelSelect from "@/components/AiModelSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { HelpDetails } from "@/components/ui/help-details";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { HintSwitch } from "@/components/ui/hint-switch";
import DataSectionLoading from "@/components/DataSectionLoading";
import { trpc } from "@/lib/trpc";
import { Trash2, Key, Send, Globe, ExternalLink, AlertTriangle, Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useMemo, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";


type AiProvider = "deepseek" | "siliconflow" | "custom";
const aiProviderOptions: Array<{ value: AiProvider; label: string }> = [
  { value: "deepseek", label: "DeepSeek" },
  { value: "siliconflow", label: translateText("SiliconFlow（聚合平台）") },
  { value: "custom", label: translateText("自定义 OpenAI 兼容") },
];
const aiProviderDefaults: Record<AiProvider, { baseUrl: string; model: string }> = {
  deepseek: {
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
  siliconflow: {
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
  },
  custom: {
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
};
type AiProviderServerConfig = {
  provider?: AiProvider;
  configured?: boolean;
  apiKeyMasked?: string;
  baseUrl?: string;
  model?: string;
};
type AiProviderLocalConfig = {
  configured: boolean;
  apiKeyMasked: string;
  apiKeyInput: string;
  baseUrl: string;
  model: string;
};
type AiProviderLocalConfigMap = Record<AiProvider, AiProviderLocalConfig>;

function createDefaultAiProviderConfig(provider: AiProvider): AiProviderLocalConfig {
  return {
    configured: false,
    apiKeyMasked: "",
    apiKeyInput: "",
    baseUrl: aiProviderDefaults[provider].baseUrl,
    model: aiProviderDefaults[provider].model,
  };
}

function createDefaultAiProviderConfigMap(): AiProviderLocalConfigMap {
  return {
    deepseek: createDefaultAiProviderConfig("deepseek"),
    siliconflow: createDefaultAiProviderConfig("siliconflow"),
    custom: createDefaultAiProviderConfig("custom"),
  };
}

function normalizeAiProviderValue(value: unknown): AiProvider {
  const raw = String(value || "").trim();
  return aiProviderOptions.some((item) => item.value === raw)
    ? (raw as AiProvider)
    : "deepseek";
}

function toLocalAiProviderConfig(provider: AiProvider, source?: AiProviderServerConfig): AiProviderLocalConfig {
  return {
    configured: !!source?.configured,
    apiKeyMasked: String(source?.apiKeyMasked || ""),
    apiKeyInput: "",
    baseUrl: String(source?.baseUrl || "").trim() || aiProviderDefaults[provider].baseUrl,
    model: String(source?.model || "").trim() || aiProviderDefaults[provider].model,
  };
}
export function TelegramBotSettingsCard() {
  const utils = trpc.useUtils();
  const { data: settings, isLoading } = trpc.system.getSettings.useQuery();
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [telegramLoginEnabled, setTelegramLoginEnabled] = useState(true);
  const [telegramUpdateMode, setTelegramUpdateMode] = useState<"polling" | "webhook">("polling");
  const [telegramBotTokenInput, setTelegramBotTokenInput] = useState("");
  const [telegramExpiryReminder, setTelegramExpiryReminder] = useState(false);
  const [telegramTrafficReminder, setTelegramTrafficReminder] = useState(false);
  const [telegramHostStatusNotify, setTelegramHostStatusNotify] = useState(false);
  const [telegramTrafficThreshold, setTelegramTrafficThreshold] = useState(20);
  const [showDeleteTelegramBot, setShowDeleteTelegramBot] = useState(false);

  useEffect(() => {
    if (settings) {
      setTelegramEnabled(!!settings.telegram?.enabled);
      setTelegramLoginEnabled(settings.telegram?.loginEnabled !== false);
      setTelegramUpdateMode(settings.telegram?.updateMode ?? "polling");
      const telegramReady = !!settings.telegram?.enabled && !!settings.telegram?.configured;
      setTelegramExpiryReminder(telegramReady && !!settings.telegram?.expiryReminder);
      setTelegramTrafficReminder(telegramReady && !!settings.telegram?.trafficReminder);
      setTelegramHostStatusNotify(telegramReady && !!settings.telegram?.hostStatusNotify);
      setTelegramTrafficThreshold(Number(settings.telegram?.trafficReminderThreshold || 20));
    }
  }, [settings]);

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: () => {
      utils.system.getSettings.invalidate();
      toast.success(translateText("Telegram 机器人配置已保存"));
      utils.system.publicInfo.invalidate();
      utils.telegram.loginStatus.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
  });
  const testTelegramMutation = trpc.telegram.testSend.useMutation({
    onSuccess: () => toast.success(translateText("测试消息已发送，请查看已绑定的 Telegram")),
    onError: (err) => toast.error(err.message || translateText("测试发送失败")),
  });
  const checkTelegramWebhook = trpc.telegram.webhookStatus.useMutation({
    onSuccess: ({ registered, pending, lastError }) => {
      if (!registered) {
        toast.error(translateText("Telegram Webhook 尚未注册到此面板，请重新保存配置。"));
      } else if (lastError) {
        toast.warning(translateText("Telegram 最近一次投递错误：{0}", [lastError]));
      } else {
        toast.success(translateText("Telegram Webhook 已注册，待投递 {0} 条。", [pending]));
      }
    },
    onError: err => toast.error(err.message),
  });

  const handleSaveTelegram = () => {
    const canSubmitToken = !settings?.telegram?.configured && settings?.telegram?.tokenSource !== "env";
    const nextToken = canSubmitToken ? telegramBotTokenInput.trim() : "";
    const hasTelegramToken = !!settings?.telegram?.configured || settings?.telegram?.tokenSource === "env" || !!nextToken;
    const remindersReady = telegramEnabled && !!settings?.telegram?.configured;
    if (telegramEnabled && !hasTelegramToken) {
      toast.error(translateText("请先填写 Bot Token"));
      return;
    }
    if (telegramEnabled && telegramUpdateMode === "webhook" && !settings?.telegram?.webhookUrl) {
      toast.error(translateText("请先在系统配置填写可公开访问的 HTTPS 面板地址。"));
      return;
    }
    if ((telegramExpiryReminder || telegramTrafficReminder || telegramHostStatusNotify) && !remindersReady) {
      toast.error(translateText("请先保存并启用 Telegram 机器人后再开启提醒"));
      return;
    }
    updateSettingsMutation.mutate({
      telegram: {
        enabled: telegramEnabled,
        loginEnabled: telegramLoginEnabled,
        updateMode: telegramUpdateMode,
        botToken: nextToken || undefined,
        expiryReminder: remindersReady ? telegramExpiryReminder : false,
        trafficReminder: remindersReady ? telegramTrafficReminder : false,
        hostStatusNotify: remindersReady ? telegramHostStatusNotify : false,
        trafficReminderThreshold: telegramTrafficThreshold,
      },
    });
    setTelegramBotTokenInput("");
  };

  const handleClearTelegramToken = () => {
    updateSettingsMutation.mutate({
      telegram: {
        enabled: false,
        clearToken: true,
      },
    });
    setTelegramEnabled(false);
    setTelegramBotTokenInput("");
    setShowDeleteTelegramBot(false);
  };

  const tokenSourceLabel =
    settings?.telegram?.tokenSource === "env"
      ? translateText("环境变量 TELEGRAM_BOT_TOKEN")
      : settings?.telegram?.tokenSource === "database"
        ? translateText("数据库配置")
        : translateText("未配置");

  const telegramTokenLocked = !!settings?.telegram?.configured || settings?.telegram?.tokenSource === "env";
  const telegramTokenDisplayValue = telegramTokenLocked
    ? settings?.telegram?.tokenMasked || ""
    : telegramBotTokenInput;
  const hasTelegramTokenForEnable = !!settings?.telegram?.configured || settings?.telegram?.tokenSource === "env" || !!telegramBotTokenInput.trim();
  const telegramRemindersReady = telegramEnabled && !!settings?.telegram?.configured;
  const telegramReminderHint = telegramRemindersReady ? null : translateText("请先保存并启用 Telegram 机器人。");

  return (
    <>
    <Card className="border-primary/20 bg-primary/5 backdrop-blur-md">
      <CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Send className="h-4 w-4 text-primary" />{translateText("Telegram 机器人")}</CardTitle>
            <CardDescription className="mt-1">{translateText("配置 Bot Token，启用绑定、提醒和快捷登录。")}</CardDescription>
          </div>
          <Badge variant={settings?.telegram?.configured ? "default" : "outline"} className="w-fit">
            {settings?.telegram?.configured ? translateText("已配置") : translateText("未配置")}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <DataSectionLoading label={translateText("正在加载 Telegram 配置")} minHeight="min-h-[120px]" />
        ) : (
          <>
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_220px]">
              <div className="space-y-2">
                <Label>Bot Token</Label>
                <Input
                  type="text"
                  placeholder={settings?.telegram?.tokenMasked || translateText("从 @BotFather 获取，例如 123456:ABC...")}
                  value={telegramTokenDisplayValue}
                  onChange={(e) => {
                    if (!telegramTokenLocked) setTelegramBotTokenInput(e.target.value);
                  }}
                  readOnly={telegramTokenLocked}
                  disabled={settings?.telegram?.tokenSource === "env"}
                  onMouseDown={(e) => {
                    if (telegramTokenLocked) e.preventDefault();
                  }}
                  onSelect={(e) => {
                    if (telegramTokenLocked) e.currentTarget.setSelectionRange(0, 0);
                  }}
                  className={telegramTokenLocked ? "select-none font-mono" : "font-mono"}
                />
                <p className="text-xs text-muted-foreground">{translateText("来源：")}{tokenSourceLabel}
                </p>
              </div>
              <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{translateText("启用机器人")}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {settings?.telegram?.botUsername ? `@${settings.telegram.botUsername}` : translateText("保存 Token 后自动识别机器人")}
                    </p>
                  </div>
                  <Switch
                    checked={telegramEnabled}
                    onCheckedChange={(checked) => {
                      if (checked && !hasTelegramTokenForEnable) {
                        toast.error(translateText("请先填写 Bot Token"));
                        return;
                      }
                      setTelegramEnabled(checked);
                    }}
                  />
                </div>
              </div>
            </div>
            <div className="space-y-2 rounded-lg border border-border/40 bg-background/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="telegram-update-mode">{translateText("消息接收方式")}</Label>
                <Select value={telegramUpdateMode} onValueChange={value => setTelegramUpdateMode(value === "webhook" ? "webhook" : "polling")}>
                  <SelectTrigger id="telegram-update-mode" className="w-full sm:w-44"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="polling">{translateText("长轮询（默认）")}</SelectItem>
                    <SelectItem value="webhook">Webhook</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {telegramUpdateMode === "webhook" && (
                <>
                  <p className="text-xs text-muted-foreground">{translateText("Telegram 会主动投递消息。请设置可公开访问的 HTTPS 面板地址，保存后自动注册。")}</p>
                  {settings?.telegram?.webhookUrl && <code className="block break-all text-xs text-muted-foreground">{settings.telegram.webhookUrl}</code>}
                </>
              )}
            </div>
            <Alert>
              <Globe className="h-4 w-4" />
              <AlertTitle>{translateText("快捷登录需要域名")}</AlertTitle>
              <AlertDescription>{translateText("在系统配置填写公开地址，并在 @BotFather 绑定同一域名。")}</AlertDescription>
            </Alert>
            <div className="rounded-lg border border-border/40 bg-background/50 p-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <Label htmlFor="telegram-login-enabled">{translateText("TG 登录")}</Label>
                  <p className="mt-1 text-xs text-muted-foreground">{translateText("默认开启；关闭后隐藏登录页的 Telegram 登录入口，不影响机器人 WebApp 直接登录。")}</p>
                </div>
                <Switch id="telegram-login-enabled" checked={telegramLoginEnabled} onCheckedChange={setTelegramLoginEnabled} />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{translateText("到期提醒")}</p>
                  </div>
                  <HintSwitch
                    aria-label={translateText("到期提醒")}
                    hint={telegramReminderHint || translateText("到期前 3 天提醒。")}
                    checked={telegramRemindersReady && telegramExpiryReminder}
                    disabled={!telegramRemindersReady}
                    onCheckedChange={setTelegramExpiryReminder}
                  />
                </div>
              </div>
              <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{translateText("主机上线/离线通知")}</p>
                  </div>
                  <HintSwitch
                    aria-label={translateText("主机上线/离线通知")}
                    hint={telegramReminderHint || translateText("仅发送给已绑定 Telegram 的管理员。")}
                    checked={telegramRemindersReady && telegramHostStatusNotify}
                    disabled={!telegramRemindersReady}
                    onCheckedChange={setTelegramHostStatusNotify}
                  />
                </div>
              </div>
              <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{translateText("流量提醒")}</p>
                  </div>
                  <HintSwitch
                    aria-label={translateText("流量提醒")}
                    hint={telegramReminderHint || translateText("低于阈值时提醒。")}
                    checked={telegramRemindersReady && telegramTrafficReminder}
                    disabled={!telegramRemindersReady}
                    onCheckedChange={setTelegramTrafficReminder}
                  />
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <Label className="shrink-0 text-xs text-muted-foreground">{translateText("阈值")}</Label>
                  <Input
                    type="number"
                    min={1}
                    max={99}
                    value={telegramTrafficThreshold}
                    onChange={(e) => setTelegramTrafficThreshold(Math.min(99, Math.max(1, Number(e.target.value) || 20)))}
                    className="h-8 w-24"
                  />
                  <span className="text-xs text-muted-foreground">%</span>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleSaveTelegram} disabled={updateSettingsMutation.isPending}>{translateText("保存 Telegram 配置")}</Button>
              <Button
                variant="outline"
                onClick={() => testTelegramMutation.mutate()}
                disabled={
                  testTelegramMutation.isPending ||
                  settings?.notificationChannel !== "telegram" ||
                  !settings?.telegram?.configured ||
                  !settings?.telegram?.enabled
                }
              >{translateText("测试发送")}</Button>
              {settings?.notificationChannel === "telegram" && settings.telegram?.enabled && settings.telegram.updateMode === "webhook" && (
                <Button variant="outline" onClick={() => checkTelegramWebhook.mutate()} disabled={checkTelegramWebhook.isPending || updateSettingsMutation.isPending}>
                  {translateText("检查 Webhook")}
                </Button>
              )}
              {settings?.telegram?.tokenSource === "database" && (
                <Button
                  variant="outline"
                  className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => setShowDeleteTelegramBot(true)}
                  disabled={updateSettingsMutation.isPending}
                >
                  <Trash2 className="mr-2 h-4 w-4" />{translateText("删除机器人")}</Button>
              )}
              {settings?.telegram?.botUsername && (
                <Button variant="ghost" asChild className="gap-2">
                  <a href={`https://t.me/${settings.telegram.botUsername}`} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-4 w-4" />{translateText("打开机器人")}</a>
                </Button>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>

    <Dialog open={showDeleteTelegramBot} onOpenChange={setShowDeleteTelegramBot}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5" />{translateText("删除 Telegram 机器人")}</DialogTitle>
          <DialogDescription>{translateText("删除当前 Bot Token。")}</DialogDescription>
        </DialogHeader>
        <div className="rounded-lg border border-border/40 bg-muted/20 p-3 text-sm">
          <p className="text-xs text-muted-foreground">{translateText("当前机器人")}</p>
          <p className="mt-1 font-medium">{settings?.telegram?.botUsername ? `@${settings.telegram.botUsername}` : translateText("Telegram 机器人")}</p>
          <p className="mt-2 font-mono text-xs text-muted-foreground">{settings?.telegram?.tokenMasked || "-"}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setShowDeleteTelegramBot(false)}>{translateText("取消")}</Button>
          <Button variant="destructive" onClick={handleClearTelegramToken} disabled={updateSettingsMutation.isPending}>{translateText("确认删除")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

export function DeepSeekSettingsCard() {
  const utils = trpc.useUtils();
  const { data: settings, isLoading } = trpc.system.getSettings.useQuery();
  const [deepseekProvider, setDeepseekProvider] = useState<AiProvider>("deepseek");
  const [deepseekEnabled, setDeepseekEnabled] = useState(false);
  const [providerConfigs, setProviderConfigs] = useState<AiProviderLocalConfigMap>(() => createDefaultAiProviderConfigMap());
  const [deepseekMaxTokens, setDeepseekMaxTokens] = useState(1024);
  const [deepseekTemperature, setDeepseekTemperature] = useState(0.2);
  const [deepseekTelegramUserManageEnabled, setDeepseekTelegramUserManageEnabled] = useState(true);
  const [deepseekTelegramAutoRecallEnabled, setDeepseekTelegramAutoRecallEnabled] = useState(false);
  const [deepseekTelegramAutoRecallSeconds, setDeepseekTelegramAutoRecallSeconds] = useState(60);
  const [showDeleteDeepSeekKey, setShowDeleteDeepSeekKey] = useState(false);
  const activeProviderConfig = providerConfigs[deepseekProvider] || createDefaultAiProviderConfig(deepseekProvider);
  const deepseekBaseUrl = activeProviderConfig.baseUrl;
  const deepseekModel = activeProviderConfig.model;
  const providerConfigured = !!activeProviderConfig.configured;
  const aiModelsQuery = trpc.system.listAiModels.useQuery(
    {
      provider: deepseekProvider,
      baseUrl: deepseekBaseUrl.trim() || undefined,
      chatOnly: true,
    },
    {
      enabled: providerConfigured,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
  );

  useEffect(() => {
    if (settings?.deepseek) {
      const provider = normalizeAiProviderValue(settings.deepseek.provider);
      const serverProviders = (settings.deepseek as any).providers || {};
      const activeServerConfig = settings.deepseek as AiProviderServerConfig;
      const deepseekServerConfig = (serverProviders.deepseek as AiProviderServerConfig | undefined)
        || (provider === "deepseek" ? activeServerConfig : undefined);
      const siliconflowServerConfig = (serverProviders.siliconflow as AiProviderServerConfig | undefined)
        || (provider === "siliconflow" ? activeServerConfig : undefined);
      const customServerConfig = (serverProviders.custom as AiProviderServerConfig | undefined)
        || (provider === "custom" ? activeServerConfig : undefined);
      setProviderConfigs({
        deepseek: toLocalAiProviderConfig("deepseek", deepseekServerConfig),
        siliconflow: toLocalAiProviderConfig("siliconflow", siliconflowServerConfig),
        custom: toLocalAiProviderConfig("custom", customServerConfig),
      });
      setDeepseekProvider(provider);
      setDeepseekEnabled(!!settings.deepseek.enabled);
      setDeepseekMaxTokens(Number(settings.deepseek.maxTokens || 1024));
      setDeepseekTemperature(Number(settings.deepseek.temperature ?? 0.2));
      setDeepseekTelegramUserManageEnabled(settings.deepseek.telegramUserManageEnabled !== false);
      setDeepseekTelegramAutoRecallEnabled(!!settings.deepseek.telegramAutoRecallEnabled);
      setDeepseekTelegramAutoRecallSeconds(Math.min(1200, Math.max(30, Number(settings.deepseek.telegramAutoRecallSeconds || 60))));
    }
  }, [settings]);

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: (_data, variables) => {
      utils.system.getSettings.invalidate();
      utils.system.listAiModels.invalidate();
      setProviderConfigs((prev) => ({
        deepseek: { ...prev.deepseek, apiKeyInput: "" },
        siliconflow: { ...prev.siliconflow, apiKeyInput: "" },
        custom: { ...prev.custom, apiKeyInput: "" },
      }));
      if (variables.deepseek?.clearApiKey) {
        const clearedProvider = normalizeAiProviderValue(variables.deepseek.provider);
        setDeepseekEnabled(false);
        setProviderConfigs((prev) => ({
          ...prev,
          [clearedProvider]: {
            ...(prev[clearedProvider] || createDefaultAiProviderConfig(clearedProvider)),
            configured: false,
            apiKeyMasked: "",
            apiKeyInput: "",
          },
        }));
        setShowDeleteDeepSeekKey(false);
        toast.success(translateText("AI API Key 已删除"));
        return;
      }
      toast.success(translateText("AI 配置已保存"));
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
  });

  const selectedModelMeta = useMemo(() => {
    const models = Array.isArray(aiModelsQuery.data?.models) ? aiModelsQuery.data.models : [];
    return models.find((item: any) => String(item?.id || "") === deepseekModel.trim()) || null;
  }, [aiModelsQuery.data?.models, deepseekModel]);

  const updateProviderConfig = (provider: AiProvider, patch: Partial<AiProviderLocalConfig>) => {
    setProviderConfigs((prev) => ({
      ...prev,
      [provider]: {
        ...(prev[provider] || createDefaultAiProviderConfig(provider)),
        ...patch,
      },
    }));
  };

  const updateActiveProviderConfig = (patch: Partial<AiProviderLocalConfig>) => {
    updateProviderConfig(deepseekProvider, patch);
  };

  const handleProviderChange = (value: string) => {
    const provider = normalizeAiProviderValue(value);
    setDeepseekProvider(provider);
  };

  const normalizeMaxTokens = () => {
    const value = Math.floor(Number(deepseekMaxTokens));
    if (!Number.isFinite(value)) return 1024;
    return Math.min(8192, Math.max(128, value));
  };

  const normalizeTemperature = () => {
    const value = Number(deepseekTemperature);
    if (!Number.isFinite(value)) return 0.2;
    return Math.min(2, Math.max(0, value));
  };

  const normalizeTelegramAutoRecallSeconds = () => {
    const value = Math.floor(Number(deepseekTelegramAutoRecallSeconds));
    if (!Number.isFinite(value)) return 60;
    return Math.min(1200, Math.max(30, value));
  };

  const handleSaveDeepSeek = () => {
    const nextApiKey = activeProviderConfig.apiKeyInput.trim();
    const hasApiKey = providerConfigured || !!nextApiKey;
    if (deepseekEnabled && !hasApiKey) {
      toast.error(translateText("请先填写 AI API Key"));
      return;
    }
    const maxTokens = normalizeMaxTokens();
    const temperature = normalizeTemperature();
    const telegramAutoRecallSeconds = normalizeTelegramAutoRecallSeconds();
    updateSettingsMutation.mutate({
      deepseek: {
        provider: deepseekProvider,
        enabled: deepseekEnabled,
        apiKey: !providerConfigured && nextApiKey ? nextApiKey : undefined,
        baseUrl: deepseekBaseUrl.trim() || aiProviderDefaults[deepseekProvider].baseUrl,
        model: deepseekModel.trim() || aiProviderDefaults[deepseekProvider].model,
        maxTokens,
        temperature,
        telegramUserManageEnabled: deepseekTelegramUserManageEnabled,
        telegramAutoRecallEnabled: deepseekTelegramAutoRecallEnabled,
        telegramAutoRecallSeconds,
      },
    });
    setDeepseekMaxTokens(maxTokens);
    setDeepseekTemperature(temperature);
    setDeepseekTelegramAutoRecallSeconds(telegramAutoRecallSeconds);
  };

  const handleClearDeepSeekKey = () => {
    updateSettingsMutation.mutate({
      deepseek: {
        provider: deepseekProvider,
        enabled: false,
        clearApiKey: true,
      },
    });
  };

  const deepseekKeyLocked = providerConfigured;
  const deepseekKeyDisplayValue = deepseekKeyLocked
    ? activeProviderConfig.apiKeyMasked || ""
    : activeProviderConfig.apiKeyInput;
  const hasDeepSeekKeyForEnable = providerConfigured || !!activeProviderConfig.apiKeyInput.trim();
  const activeProviderDefaults = aiProviderDefaults[deepseekProvider];
  const providerLabel = aiProviderOptions.find((item) => item.value === deepseekProvider)?.label || deepseekProvider;
  const models = Array.isArray(aiModelsQuery.data?.models) ? aiModelsQuery.data.models : [];

  return (
    <>
      <Card className="border-emerald-500/25 bg-emerald-500/5 backdrop-blur-md">
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <Key className="h-4 w-4 text-emerald-500" />{translateText("AI 助手模型")}</CardTitle>
              <CardDescription className="mt-1">{translateText("用对话查询和管理；修改前需确认。")}</CardDescription>
              <HelpDetails className="mt-1">
                <p>{translateText("支持 DeepSeek / SiliconFlow / 自定义 OpenAI 兼容接口，用于所选通知渠道的 AI 指令解析。")}</p>
                <p>{translateText("复杂请求会按需发送有权限的最少资源信息给 AI 服务，不包含密码、Token 或隧道密钥。待办可发送“继续”恢复，所有修改仍需确认。")}</p>
                <p>{translateText("支持规则、到期、设置开关、主机、隧道、转发组、用户额度授权、套餐订阅和公告等常用操作；敏感凭据、迁移和升级仍请使用网页。")}</p>
              </HelpDetails>
            </div>
            <Badge variant={providerConfigured ? "default" : "outline"} className="w-fit">
              {providerConfigured ? translateText("已配置") : translateText("未配置")}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {isLoading ? (
            <DataSectionLoading label={translateText("正在加载 AI 配置")} minHeight="min-h-[120px]" />
          ) : (
            <>
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2">
                  <Label>{translateText("提供商")}</Label>
                  <Select value={deepseekProvider} onValueChange={handleProviderChange}>
                    <SelectTrigger className="h-10">
                      <SelectValue placeholder={translateText("选择提供商")} />
                    </SelectTrigger>
                    <SelectContent>
                      {aiProviderOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("启用 AI 助手")}</Label>
                  <div className="flex h-10 items-center justify-between rounded-md border border-border/40 bg-background/50 px-3">
                    <p className="min-w-0 flex-1 truncate pr-3 text-sm text-muted-foreground">
                      {providerConfigured
                        ? `${providerLabel} · ${deepseekModel}${selectedModelMeta?.isFree === true ? " · Free" : (selectedModelMeta?.isFree === false ? " · Paid" : "")}`
                        : translateText("保存 API Key 后启用")}
                    </p>
                    <Switch
                      checked={deepseekEnabled}
                      onCheckedChange={(checked) => {
                        if (checked && !hasDeepSeekKeyForEnable) {
                          toast.error(translateText("请先填写 AI API Key"));
                          return;
                        }
                        setDeepseekEnabled(checked);
                      }}
                    />
                  </div>
                </div>
              </div>

              <div className="grid gap-3 lg:grid-cols-12">
                <div className="space-y-2 lg:col-span-5">
                  <Label>API Key</Label>
                  <Input
                    type="text"
                    placeholder={activeProviderConfig.apiKeyMasked || translateText("从提供商控制台获取，例如 sk-...")}
                    value={deepseekKeyDisplayValue}
                    onChange={(e) => {
                      if (!deepseekKeyLocked) updateActiveProviderConfig({ apiKeyInput: e.target.value });
                    }}
                    readOnly={deepseekKeyLocked}
                    onMouseDown={(e) => {
                      if (deepseekKeyLocked) e.preventDefault();
                    }}
                    onSelect={(e) => {
                      if (deepseekKeyLocked) e.currentTarget.setSelectionRange(0, 0);
                    }}
                    className={deepseekKeyLocked ? "select-none font-mono" : "font-mono"}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("按提供商分别保存 API Key，切换提供商时会自动带出对应配置。")}</p>
                </div>
                <div className="space-y-2 lg:col-span-3">
                  <Label>{translateText("接口地址")}</Label>
                  <Input
                    type="text"
                    value={deepseekBaseUrl}
                    onChange={(e) => updateActiveProviderConfig({ baseUrl: e.target.value })}
                    placeholder={activeProviderDefaults.baseUrl}
                    className="font-mono"
                  />
                </div>
                <div className="space-y-2 lg:col-span-4">
                  <Label htmlFor="ai-model">{translateText("模型")}</Label>
                  <AiModelSelect
                    key={deepseekProvider}
                    id="ai-model"
                    value={deepseekModel}
                    onValueChange={(model) => updateActiveProviderConfig({ model })}
                    placeholder={activeProviderDefaults.model}
                    models={models}
                    loading={aiModelsQuery.isFetching}
                    configured={providerConfigured}
                    error={aiModelsQuery.data?.error || (aiModelsQuery.error ? translateText("暂未获取到模型列表，可手动输入模型名称。") : undefined)}
                    onRefresh={() => void aiModelsQuery.refetch()}
                  />
                </div>
              </div>

              <div className="grid min-w-0 grid-cols-2 gap-3 sm:max-w-[560px] [&>*]:min-w-0">
                <div className="space-y-2">
                  <Label>{translateText("最大输出")}</Label>
                  <Input
                    type="number"
                    min={128}
                    max={8192}
                    value={deepseekMaxTokens}
                    onChange={(e) => setDeepseekMaxTokens(Math.min(8192, Math.max(128, Number(e.target.value) || 1024)))}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{translateText("温度")}</Label>
                  <Input
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    value={deepseekTemperature}
                    onChange={(e) => setDeepseekTemperature(Math.min(2, Math.max(0, Number(e.target.value) || 0)))}
                  />
                </div>
              </div>

              <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_180px]">
                <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">{translateText("普通用户可用 AI 管理")}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{translateText("关闭后普通用户不能使用 AI 对话执行管理操作。")}</p>
                    </div>
                    <Switch
                      checked={deepseekTelegramUserManageEnabled}
                      onCheckedChange={setDeepseekTelegramUserManageEnabled}
                    />
                  </div>
                </div>
                <div className="rounded-lg border border-border/40 bg-background/50 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">{translateText("机器人信息自动撤回")}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{translateText("仅对 AI 相关聊天内容生效，默认关闭。")}</p>
                    </div>
                    <Switch
                      checked={deepseekTelegramAutoRecallEnabled}
                      onCheckedChange={setDeepseekTelegramAutoRecallEnabled}
                    />
                  </div>
                </div>
                <div className="space-y-2 rounded-lg border border-border/40 bg-background/50 p-3">
                  <Label className="text-xs text-muted-foreground">{translateText("撤回时间（秒）")}</Label>
                  <Input
                    type="number"
                    min={30}
                    max={1200}
                    value={deepseekTelegramAutoRecallSeconds}
                    onChange={(e) => setDeepseekTelegramAutoRecallSeconds(Math.min(1200, Math.max(30, Number(e.target.value) || 60)))}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("范围 30-1200 秒，默认 60 秒。")}</p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button onClick={handleSaveDeepSeek} disabled={updateSettingsMutation.isPending}>
                  {updateSettingsMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{translateText("保存 AI 配置")}</Button>
                {providerConfigured && (
                  <Button
                    variant="outline"
                    className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => setShowDeleteDeepSeekKey(true)}
                    disabled={updateSettingsMutation.isPending}
                  >
                    <Trash2 className="mr-2 h-4 w-4" />{translateText("删除 API Key")}</Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <McpAccessCard />

      <Dialog
        open={showDeleteDeepSeekKey}
        onOpenChange={(open) => {
          if (!updateSettingsMutation.isPending) setShowDeleteDeepSeekKey(open);
        }}
      >
        <DialogContent className="flex max-h-[calc(100svh-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
          <div className="min-h-0 flex-1 overflow-y-auto p-4 pr-12 sm:p-6 sm:pr-12">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5 shrink-0" />{translateText("删除 AI API Key")}</DialogTitle>
              <DialogDescription>{translateText("删除后会同时关闭 AI 助手，需要重新填写 API Key 后才能启用。")}</DialogDescription>
            </DialogHeader>
            <div className="mt-4 rounded-lg border border-border/40 bg-muted/20 p-3 text-sm">
              <p className="text-xs text-muted-foreground">{translateText("当前配置")}</p>
              <p className="mt-1 truncate font-medium">{providerLabel}</p>
              <p className="mt-1 truncate font-medium">{deepseekModel || activeProviderDefaults.model}</p>
              <p
                className="mt-2 truncate font-mono text-xs text-muted-foreground"
                title={activeProviderConfig.apiKeyMasked || undefined}
              >
                {activeProviderConfig.apiKeyMasked || "-"}
              </p>
            </div>
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-border/40 p-4 sm:px-6">
            <Button
              variant="outline"
              onClick={() => setShowDeleteDeepSeekKey(false)}
              disabled={updateSettingsMutation.isPending}
            >{translateText("取消")}</Button>
            <Button variant="destructive" onClick={handleClearDeepSeekKey} disabled={updateSettingsMutation.isPending}>
              {updateSettingsMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {updateSettingsMutation.isPending ? translateText("正在删除...") : translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
