import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { useAuth } from "@/_core/hooks/useAuth";
import DataSectionLoading from "@/components/DataSectionLoading";
import { SortableDragHandle, SortableItem, SortableReorderContext, useOptimisticSortableOrder, useSortableReorder } from "@/components/SortableDragHandle";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { trpc } from "@/lib/trpc";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  AlertTriangle,
  Copy,
  Key,
  LayoutGrid,
  List,
  Loader2,
  Pencil,
  Plus,
  Server,
  Terminal,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
import { isTokenHostOnline } from "@/lib/agentTokenStatus";
import { windowsAgentInstallCommand, wrapAgentInstallPipelines } from "@/lib/agentInstallCommand";

type AgentTokenManagerProps = {
  createSignal?: number;
  className?: string;
  showCreateButton?: boolean;
  hideViewModeToggle?: boolean;
  dialogOnly?: boolean;
  viewMode?: AgentTokenViewMode;
  onViewModeChange?: (viewMode: AgentTokenViewMode) => void;
  onCreateSignalHandled?: () => void;
  searchQuery?: string;
  onFilterStatsChange?: (stats: { filtered: number; total: number }) => void;
};

export type AgentTokenViewMode = "card" | "table";
type InstallAddressMode = "public" | "current";
type InstallAddressOption = {
  id: InstallAddressMode;
  label: string;
  description: string;
  url: string;
};

const AGENT_TOKEN_VIEW_MODE_STORAGE_KEY = "forwardx.agentTokens.viewMode";

function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const onVisibilityChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
  return visible;
}

function getStoredAgentTokenViewMode(): AgentTokenViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(AGENT_TOKEN_VIEW_MODE_STORAGE_KEY);
    return value === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeAgentTokenViewMode(viewMode: AgentTokenViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(AGENT_TOKEN_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the token manager remains usable.
  }
}

function shellQuote(value: string) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function isLoopbackPanelUrl(value: string) {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.startsWith("127.");
  } catch {
    return false;
  }
}

function normalizeConfigUrl(value: string) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function panelUrlKey(value: string) {
  return normalizeConfigUrl(value).toLowerCase();
}

function tokenHostAddress(host: any) {
  if (!host) return "";
  return host.entryIp || host.ipv4 || host.ipv6 || host.ip || "";
}

function tokenMatchesSearchQuery(tokenItem: any, query: string) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const host = tokenItem?.host;
  const status = !host
    ? tokenItem?.isUsed ? "已使用 已绑定 关联主机不存在" : "未使用 未绑定 可用"
    : isTokenHostOnline(host) ? "已使用 已绑定 在线" : "已使用 已绑定 离线";
  const haystack = [
    tokenItem?.id,
    tokenItem?.token,
    tokenItem?.description,
    status,
    host?.id,
    host?.name,
    host?.entryIp,
    host?.ipv4,
    host?.ipv6,
    host?.ip,
  ].filter((value) => value !== null && value !== undefined).join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function TokenStatusBadge({ tokenItem }: { tokenItem: any }) {
  const host = tokenItem.host;
  if (!host) {
    return (
      <Badge variant="secondary" className="shrink-0 gap-1.5 text-[11px]">
        <span className="h-2 w-2 rounded-full bg-muted-foreground/40" />{translateText("未绑定")}</Badge>
    );
  }

  const isOnline = isTokenHostOnline(host);
  return isOnline ? (
    <Badge className="shrink-0 gap-1.5 border-chart-2/25 bg-chart-2/10 text-chart-2 text-[11px]">
      <span className="h-2 w-2 rounded-full bg-chart-2 shadow-sm shadow-chart-2/50 animate-pulse" />{translateText("在线")}</Badge>
  ) : (
    <Badge className="shrink-0 gap-1.5 border-destructive/25 bg-destructive/10 text-destructive text-[11px]">
      <span className="h-2 w-2 rounded-full bg-destructive shadow-sm shadow-destructive/50" />{translateText("离线")}</Badge>
  );
}

function TokenHostInfo({ tokenItem, compact = false }: { tokenItem: any; compact?: boolean }) {
  if (!tokenItem.host) {
    return <span className="text-xs text-muted-foreground">{tokenItem.isUsed ? translateText("关联主机不存在") : "-"}</span>;
  }
  const address = tokenHostAddress(tokenItem.host);
  return (
    <div className={`flex min-w-0 items-center gap-2 text-xs leading-5 ${compact ? "" : "max-w-[240px]"}`}>
      <span className="flex h-9 w-7 shrink-0 items-center justify-center rounded-md bg-muted/40">
        <Server className="h-3.5 w-3.5 text-muted-foreground" />
      </span>
      <div className="min-w-0">
        <span className="block truncate font-medium" title={tokenItem.host.name}>
          {tokenItem.host.name}
        </span>
        {address && (
          <span className="block truncate font-mono text-muted-foreground" title={address}>
            {address}
          </span>
        )}
      </div>
    </div>
  );
}

function TokenActionButtons({
  tokenItem,
  loadingScriptTokenId,
  onOpenScript,
  onEdit,
  onDelete,
}: {
  tokenItem: any;
  loadingScriptTokenId: number | null;
  onOpenScript: (id: number) => void;
  onEdit: (tokenItem: any) => void;
  onDelete: (tokenItem: any) => void;
}) {
  return (
    <div className="flex items-center justify-end gap-1">
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        title={translateText("查看安装命令")}
        disabled={loadingScriptTokenId === tokenItem.id}
        onClick={() => onOpenScript(tokenItem.id)}
      >
        {loadingScriptTokenId === tokenItem.id ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Terminal className="h-3.5 w-3.5" />
        )}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        title={translateText("编辑备注")}
        onClick={() => onEdit(tokenItem)}
      >
        <Pencil className="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8 text-destructive hover:text-destructive"
        title={translateText("删除 Token")}
        onClick={() => onDelete(tokenItem)}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

function AgentTokenCard({
  tokenItem,
  loadingScriptTokenId,
  onOpenScript,
  onEdit,
  onDelete,
  dragHandle,
  sortableClassName,
}: {
  tokenItem: any;
  loadingScriptTokenId: number | null;
  onOpenScript: (id: number) => void;
  onEdit: (tokenItem: any) => void;
  onDelete: (tokenItem: any) => void;
  dragHandle?: any;
  sortableClassName?: string;
}) {
  const description = typeof tokenItem.description === "string" ? tokenItem.description.trim() : "";
  const firstOnlineAtText = tokenItem.firstOnlineAt
    ? new Date(tokenItem.firstOnlineAt).toLocaleString(getFormatLocale())
    : translateText("尚未上线");

  return (
    <Card className={cn("action-card group/sortable border-border/40 bg-card/60 backdrop-blur-md", sortableClassName)}>
      <CardContent data-theme-part="agent-card" className="action-card-content space-y-4 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Key className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p data-theme-part="resource-name" className="truncate text-sm font-medium" title={description || "Agent Token"}>
                  {description || "Agent Token"}
                </p>
                <p
                  className="truncate text-xs text-muted-foreground"
                  title={translateText("上线时间：{0}", [firstOnlineAtText])}
                >{translateText("上线时间 · ")}{firstOnlineAtText}
                </p>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {dragHandle}
            <TokenStatusBadge tokenItem={tokenItem} />
          </div>
        </div>

        <code className="block break-all rounded-md border border-border/40 bg-background/60 px-3 py-2 font-mono text-xs">
          {tokenItem.token}
        </code>

        <div className="rounded-md bg-muted/25 p-3">
          <p className="mb-2 text-xs text-muted-foreground">{translateText("对应主机")}</p>
          <TokenHostInfo tokenItem={tokenItem} compact />
        </div>

        <div className="action-card-footer flex justify-end border-t border-border/40 pt-2">
          <TokenActionButtons
            tokenItem={tokenItem}
            loadingScriptTokenId={loadingScriptTokenId}
            onOpenScript={onOpenScript}
            onEdit={onEdit}
            onDelete={onDelete}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function CommandRow({
  label,
  command,
  onCopy,
  copyDisabled,
  placeholder,
}: {
  label: string;
  command: string;
  onCopy: () => void;
  copyDisabled?: boolean;
  placeholder?: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <div className="flex h-10 min-w-0 items-center overflow-hidden rounded-md border bg-muted/30">
          {command ? (
            <code className="block w-full min-w-0 select-all overflow-x-auto whitespace-nowrap px-3 font-mono text-xs leading-5">
              {command}
            </code>
          ) : (
            <div role="status" className="min-w-0 px-3 text-xs leading-4 text-muted-foreground">{placeholder}</div>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-10 w-10 shrink-0"
          aria-label={translateText("复制{0}", [label])}
          title={translateText("复制{0}", [label])}
          disabled={copyDisabled}
          onClick={onCopy}
        >
          <Copy className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

function WindowsAgentInstall({ panelUrl, ready, recover, onCopy }: { panelUrl: string; ready: boolean; recover?: boolean; onCopy: (command: string) => void }) {
  const command = windowsAgentInstallCommand(panelUrl, recover);
  return (
    <details className="min-w-0 rounded-md border p-3 text-xs">
      <summary className="cursor-pointer font-medium">{translateText("安装 Windows Agent")}</summary>
      <p className="my-2 leading-5 text-muted-foreground">
        <a href="https://github.com/poouo/Forwardx/releases" target="_blank" rel="noreferrer" className="text-primary underline">{translateText("下载 Windows ZIP 安装包")}</a>
        {" "}{translateText("完整解压后双击 ForwardX.Config.exe，或在解压目录用管理员 PowerShell 执行下方命令。")}
        {recover ? translateText("按提示输入上方的 Agent 令牌。") : translateText("按提示输入上方的接入密钥。")}
      </p>
      <CommandRow label="Windows PowerShell" command={command} copyDisabled={!ready || !command}
        placeholder={translateText("请先选择 HTTPS 面板地址")}
        onCopy={() => onCopy(command)} />
    </details>
  );
}

function InstallAddressSelector({
  options,
  selectedId,
  onChange,
}: {
  options: InstallAddressOption[];
  selectedId: InstallAddressMode;
  onChange: (value: InstallAddressMode) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-border/50 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">{translateText("安装连接地址")}</p>
          <p className="text-xs text-muted-foreground">{translateText("需要直连 IP 和端口时，请选择“当前访问地址”。")}</p>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => {
          const active = option.id === selectedId;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(option.id)}
              className={cn(
                "min-w-0 min-h-[84px] rounded-md border px-3 py-2 text-left transition-colors",
                active
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border/50 bg-background/70 hover:bg-muted/50",
              )}
            >
              <span className="block text-sm font-medium">{option.label}</span>
              <span className="mt-1 block truncate font-mono text-[11px] text-muted-foreground" title={option.url}>
                {option.url}
              </span>
              <span className="mt-1 block min-h-7 text-[11px] leading-3.5 text-muted-foreground">
                {option.description}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function AgentTokenManager({
  createSignal,
  className,
  showCreateButton = true,
  hideViewModeToggle = false,
  dialogOnly = false,
  viewMode: controlledViewMode,
  onViewModeChange,
  onCreateSignalHandled,
  searchQuery = "",
  onFilterStatsChange,
}: AgentTokenManagerProps) {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const pageVisible = usePageVisible();
  const [showCreate, setShowCreate] = useState(false);
  const [showScript, setShowScript] = useState(false);
  const [scriptToken, setScriptToken] = useState("");
  const [scriptPanelUrl, setScriptPanelUrl] = useState("");
  const [reuseInstall, setReuseInstall] = useState<{ command: string; hostName: string; online: boolean } | null>(null);
  const installTokenIds = useRef(new Map<string, number>());
  const [loadingScriptTokenId, setLoadingScriptTokenId] = useState<number | null>(null);
  const [editingToken, setEditingToken] = useState<any>(null);
  const [editDescription, setEditDescription] = useState("");
  const [tokenToDelete, setTokenToDelete] = useState<any | null>(null);
  const [internalViewMode, setInternalViewMode] = useState<AgentTokenViewMode>(() => getStoredAgentTokenViewMode());
  const [installAddressMode, setInstallAddressMode] = useState<InstallAddressMode>("public");
  const lastCreateSignalRef = useRef(0);
  const viewMode = controlledViewMode ?? internalViewMode;
  const confirm = useConfirmDialog();
  const [discovery, setDiscovery] = useState<{ enabled: boolean; key: string } | null>(null);
  const discoveryMutation = trpc.agentTokens.configureDiscovery.useMutation({
    onError: (err) => toast.error(err.message || translateText("获取统一安装指令失败")),
  });
  const configureDiscovery = (options: { enabled?: boolean; rotate?: boolean }) => {
    discoveryMutation.mutate(options, { onSuccess: setDiscovery });
  };
  const openCreateDialog = () => {
    setShowScript(false);
    setScriptPanelUrl("");
    setScriptToken("");
    setShowCreate(true);
    setDiscovery(null);
    configureDiscovery({});
  };

  const handleViewModeChange = (nextViewMode: AgentTokenViewMode) => {
    if (onViewModeChange) onViewModeChange(nextViewMode);
    else setInternalViewMode(nextViewMode);
    storeAgentTokenViewMode(nextViewMode);
  };

  useEffect(() => {
    if (!createSignal) {
      lastCreateSignalRef.current = 0;
      return;
    }
    if (createSignal === lastCreateSignalRef.current) return;
    lastCreateSignalRef.current = createSignal;
    openCreateDialog();
    onCreateSignalHandled?.();
  }, [createSignal]);

  const { data: tokens, isLoading } = trpc.agentTokens.list.useQuery(
    undefined,
    {
      enabled: user?.role === "admin" && !dialogOnly,
      refetchInterval: !dialogOnly && pageVisible ? 2000 : false,
      refetchOnWindowFocus: true,
    }
  );
  const tokenItems = useMemo(() => (tokens as any[] | undefined) || [], [tokens]);
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const isTextFiltered = normalizedSearchQuery.length > 0;
  const filteredTokenItems = useMemo(
    () => isTextFiltered ? tokenItems.filter((item: any) => tokenMatchesSearchQuery(item, normalizedSearchQuery)) : tokenItems,
    [isTextFiltered, normalizedSearchQuery, tokenItems],
  );
  const tokenOrder = useOptimisticSortableOrder({ items: filteredTokenItems, getId: (item: any) => Number(item.id) });
  const displayedTokenItems = tokenOrder.items;
  const hasVisibleItems = displayedTokenItems.length > 0;
  useEffect(() => {
    onFilterStatsChange?.({ filtered: filteredTokenItems.length, total: tokenItems.length });
  }, [filteredTokenItems.length, tokenItems.length, onFilterStatsChange]);

  const { data: systemSettings } = trpc.system.getSettings.useQuery();
  const configuredPanelUrl = normalizeConfigUrl(systemSettings?.panelPublicUrl || "");
  const currentPanelUrl = typeof window !== "undefined" ? normalizeConfigUrl(window.location.origin) : "";
  const panelUrl = configuredPanelUrl || currentPanelUrl;
  const installAddressOptions = useMemo<InstallAddressOption[]>(() => {
    const options: InstallAddressOption[] = [];
    if (configuredPanelUrl) {
      options.push({
        id: "public",
        label: translateText("公开域名"),
        description: translateText("系统设置中的公开地址。"),
        url: configuredPanelUrl,
      });
    }
    if (currentPanelUrl && (!configuredPanelUrl || panelUrlKey(currentPanelUrl) !== panelUrlKey(configuredPanelUrl))) {
      options.push({
        id: "current",
        label: configuredPanelUrl ? translateText("当前访问地址") : translateText("默认地址"),
        description: configuredPanelUrl ? translateText("当前浏览器使用的地址。") : translateText("当前面板地址。"),
        url: currentPanelUrl,
      });
    }
    if (options.length === 0 && panelUrl) {
      options.push({
        id: "current",
        label: translateText("默认地址"),
        description: translateText("当前面板地址。"),
        url: panelUrl,
      });
    }
    return options;
  }, [configuredPanelUrl, currentPanelUrl, panelUrl]);
  useEffect(() => {
    if (installAddressOptions.length === 0) return;
    if (!installAddressOptions.some((option) => option.id === installAddressMode)) {
      setInstallAddressMode(installAddressOptions[0].id);
    }
  }, [installAddressMode, installAddressOptions]);
  const activeInstallAddress = installAddressOptions.find((option) => option.id === installAddressMode) || installAddressOptions[0];
  const defaultCommandPanelUrl = activeInstallAddress?.url || panelUrl;
  const commandPanelUrl = (showScript && scriptPanelUrl) || defaultCommandPanelUrl;
  const panelUrlUsesLoopback = isLoopbackPanelUrl(commandPanelUrl);
  const githubAcceleratorUrl = normalizeConfigUrl(systemSettings?.githubAccelerator?.url || "");
  const githubAcceleratorActive = !!systemSettings?.githubAccelerator?.enabled && !!githubAcceleratorUrl;
  const agentPreferPanelInstall = !!systemSettings?.agentPreferPanelInstall;

  const deleteTokenMutation = trpc.agentTokens.delete.useMutation({
    onSuccess: (data) => {
      utils.hosts.managementCounts.invalidate();
      utils.agentTokens.list.invalidate();
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.summary.invalidate();
      utils.hosts.statusSummary.invalidate();
      const released = Number(data?.releasedPendingCleanup || 0);
      const removedHosts = Number(data?.removedHosts || 0);
      toast.success(released > 0
        ? translateText("Token 已删除，已释放 {0} 条待清理规则并移除 {1} 台关联主机", [released, removedHosts])
        : removedHosts > 0
          ? translateText("Token 已删除，已移除 {0} 台关联主机", [removedHosts])
          : translateText("Token 已删除"));
    },
    onError: (err) => toast.error(err.message || translateText("删除 Token 失败")),
  });

  const updateTokenMutation = trpc.agentTokens.update.useMutation({
    onSuccess: () => {
      utils.agentTokens.list.invalidate();
      toast.success(translateText("Token 备注已更新"));
      setEditingToken(null);
      setEditDescription("");
    },
    onError: (err) => toast.error(err.message || translateText("更新 Token 备注失败")),
  });
  const reorderTokenMutation = trpc.agentTokens.reorder.useMutation({
    onSuccess: () => toast.success(translateText("Token 顺序已更新")),
    onError: (err) => toast.error(err.message || translateText("更新 Token 顺序失败")),
  });
  const tokenReorderPending = reorderTokenMutation.isPending;
  const tokenSortable = useSortableReorder({
    items: displayedTokenItems,
    getId: (tokenItem: any) => Number(tokenItem.id),
    disabled: isTextFiltered || tokenReorderPending || displayedTokenItems.length < 2,
    onReorder: (nextTokens) => {
      const requestId = tokenOrder.begin(nextTokens);
      reorderTokenMutation.mutate(
        { ids: nextTokens.map((tokenItem: any) => Number(tokenItem.id)) },
        {
          onError: () => tokenOrder.release(requestId),
          onSettled: () => tokenOrder.resync(requestId, () => utils.agentTokens.list.invalidate()),
        },
      );
    },
  });
  const openScriptDialog = async (tokenId: number) => {
    try {
      setLoadingScriptTokenId(tokenId);
      const data = await utils.agentTokens.getInstallToken.fetch({ id: tokenId }, { staleTime: 0 });
      installTokenIds.current.set(data.token, tokenId);
      setScriptPanelUrl(data.agentPanelUrl || "");
      setScriptToken(data.token);
      setShowScript(true);
    } catch (err: any) {
      toast.error(err?.message || translateText("获取安装命令失败"));
    } finally {
      setLoadingScriptTokenId(null);
    }
  };

  const copyToClipboard = async (text: string) => {
    if (await copyTextToClipboard(text)) {
      toast.success(translateText("已复制到剪贴板"));
      return;
    }

    try {
      window.prompt(translateText("复制失败，请手动选中并复制 (Ctrl+C / Cmd+C)："), text);
      toast.warning(translateText("未能自动写入剪贴板，已弹出手动复制窗口"));
    } catch {
      toast.error(translateText("复制未成功。请检查浏览器权限；HTTP 访问建议使用 HTTPS，也可手动复制。"));
    }
  };

  const getAgentScriptCommand = (args: string, targetPanelUrl = commandPanelUrl) => {
    const installPanelUrl = normalizeConfigUrl(targetPanelUrl) || panelUrl;
    const env = [
      githubAcceleratorActive ? "GITHUB_ACCELERATOR_ENABLED=true" : "",
      githubAcceleratorActive ? `GITHUB_ACCELERATOR_URL=${shellQuote(githubAcceleratorUrl)}` : "",
      agentPreferPanelInstall ? "FORWARDX_AGENT_PANEL_FIRST=true" : "",
    ].filter(Boolean).join(" ");
    const bashPrefix = env ? `${env} bash` : "bash";
    const curlScriptArgs = "--connect-timeout 15 --speed-limit 1024 --speed-time 60";
    const panelCommand = `curl -fsSL ${curlScriptArgs} ${shellQuote(`${installPanelUrl}/api/agent/install.sh`)} | PANEL_URL=${shellQuote(installPanelUrl)} ${bashPrefix} -s -- ${args}`;
    const githubScriptUrl = githubAcceleratorActive
      ? `${githubAcceleratorUrl}/https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh`
      : "https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh";
    const githubCommand = `curl -fsSL ${curlScriptArgs} "${githubScriptUrl}" | PANEL_URL=${shellQuote(installPanelUrl)} ${bashPrefix} -s -- ${args}`;
    return wrapAgentInstallPipelines(agentPreferPanelInstall ? [panelCommand, githubCommand] : [githubCommand, panelCommand]);
  };

  const getDiscoveryCommand = () => {
    const target = normalizeConfigUrl(defaultCommandPanelUrl);
    const pipeline = `curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60 ${shellQuote(`${target}/api/agent/discovery.sh`)} | PANEL_URL=${shellQuote(target)} bash -s -- ${shellQuote(discovery?.key || "")}`;
    return wrapAgentInstallPipelines([pipeline]);
  };
  const confirmDiscoveryRotation = () => confirm({
    title: translateText("更换接入密钥"),
    description: translateText("旧的统一安装指令将失效，已注册 Agent 及其专属恢复指令不受影响。"),
    confirmText: translateText("确认更换"),
  });
  const getInstallCommand = (token: string, targetPanelUrl = commandPanelUrl) => getAgentScriptCommand(`install ${token}`, targetPanelUrl);
  const copyInstallCommand = async (token: string, windows = false) => {
    try {
      // Fetch on every copy: an open dialog may outlive the first installation.
      const id = installTokenIds.current.get(token);
      if (!id) throw new Error(translateText("获取安装命令失败"));
      const data = await utils.agentTokens.getInstallToken.fetch({ id }, { staleTime: 0 });
      if (showScript && data.token === scriptToken) setScriptPanelUrl(data.agentPanelUrl || "");
      const address = data.agentPanelUrl || defaultCommandPanelUrl;
      const command = windows ? windowsAgentInstallCommand(address, true) : getInstallCommand(data.token, address);
      if (!command) throw new Error(translateText("请先选择 HTTPS 面板地址"));
      if (data.boundHost) {
        setReuseInstall({ command, hostName: data.boundHost.name, online: !!data.boundHost.isOnline });
        return;
      }
      await copyToClipboard(command);
    } catch (error: any) { toast.error(error?.message || translateText("获取安装命令失败")); }
  };
  const getUninstallCommand = () => getAgentScriptCommand("uninstall");
  const getUpgradeCommand = () => getAgentScriptCommand("upgrade");
  const openEditToken = (tokenItem: any) => {
    setEditingToken(tokenItem);
    setEditDescription(tokenItem.description || "");
  };

  if (user?.role !== "admin") return null;
  const enrollmentLoading = !discovery && discoveryMutation.isPending;
  const enrollmentKey = discovery?.key || "";
  const enrollmentReady = !!discovery?.enabled && !!enrollmentKey && !discoveryMutation.isPending;
  const enrollmentCommand = enrollmentReady ? getDiscoveryCommand() : "";

  return (
    <div className={dialogOnly ? "contents" : `space-y-4 ${className || ""}`}>
      {!dialogOnly && (
      <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">{translateText("统一安装指令接入新机器；已注册 Agent 可查看恢复安装、卸载和升级命令。")}</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {!hideViewModeToggle && <div className="hidden items-center overflow-hidden rounded-md border border-border/40 sm:flex">
            <Button
              variant={viewMode === "card" ? "secondary" : "ghost"}
              size="icon"
              className="h-8 w-8 rounded-none"
              title={translateText("卡片视图")}
              onClick={() => handleViewModeChange("card")}
            >
              <LayoutGrid className="h-4 w-4" />
            </Button>
            <Button
              variant={viewMode === "table" ? "secondary" : "ghost"}
              size="icon"
              className="h-8 w-8 rounded-none"
              title={translateText("列表视图")}
              onClick={() => handleViewModeChange("table")}
            >
              <List className="h-4 w-4" />
            </Button>
          </div>}
          {showCreateButton && (
            <Button onClick={openCreateDialog} className="w-full gap-2 sm:w-auto">
              <Plus className="h-4 w-4" />{translateText("添加主机")}</Button>
          )}
        </div>
      </div>

      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4">
              <DataSectionLoading label={translateText("正在加载 Agent")} />
            </div>
          ) : hasVisibleItems ? (
            <>
              {viewMode === "card" ? (
                <SortableReorderContext sortable={tokenSortable} ids={displayedTokenItems.map((item: any) => Number(item.id))} strategy="rect">
                  <div key="agent-token-card-view" className="standard-card-grid card-mode-transition gap-4 p-3">
                    {displayedTokenItems.map((item: any) => (
                      <SortableItem key={item.id} id={Number(item.id)} disabled={tokenSortable.disabled}>
                        {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                          <div {...itemProps}>
                            <AgentTokenCard tokenItem={item} loadingScriptTokenId={loadingScriptTokenId}
                              onOpenScript={openScriptDialog} onEdit={openEditToken} onDelete={setTokenToDelete}
                              dragHandle={<SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={tokenReorderPending} />}
                              sortableClassName={cn(isDragging && "opacity-55 ring-1 ring-primary/35", isDropTarget && "ring-1 ring-primary/45")} />
                          </div>
                        )}
                      </SortableItem>
                    ))}
                  </div>
                </SortableReorderContext>
              ) : (
              <div key="agent-token-table-view" className="card-mode-transition">
              <SortableReorderContext sortable={tokenSortable} ids={displayedTokenItems.map((tokenItem: any) => Number(tokenItem.id))} strategy="vertical" restrictToList>
                <div className="grid grid-cols-1 gap-4 p-3 sm:hidden">
                  {displayedTokenItems.map((tokenItem: any) => (
                    <SortableItem key={tokenItem.id} id={Number(tokenItem.id)} disabled={tokenSortable.disabled}>
                      {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                        <div {...itemProps}>
                          <AgentTokenCard
                            tokenItem={tokenItem}
                            loadingScriptTokenId={loadingScriptTokenId}
                            onOpenScript={openScriptDialog}
                            onEdit={openEditToken}
                            onDelete={setTokenToDelete}
                            dragHandle={<SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={tokenReorderPending} />}
                            sortableClassName={cn(isDragging && "opacity-55 ring-1 ring-primary/35", isDropTarget && "ring-1 ring-primary/45")}
                          />
                        </div>
                      )}
                    </SortableItem>
                  ))}
                </div>
              </SortableReorderContext>
              <div className="hidden overflow-x-auto sm:block">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-[44px]" />
                      <TableHead>Token</TableHead>
                      <TableHead className="hidden sm:table-cell">{translateText("描述")}</TableHead>
                      <TableHead>{translateText("主机状态")}</TableHead>
                      <TableHead>{translateText("对应主机")}</TableHead>
                      <TableHead className="hidden md:table-cell">{translateText("上线时间")}</TableHead>
                      <TableHead className="text-right">{translateText("操作")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <SortableReorderContext sortable={tokenSortable} ids={displayedTokenItems.map((tokenItem: any) => Number(tokenItem.id))} strategy="vertical" restrictToList>
                  <TableBody>
                    {displayedTokenItems.map((tokenItem: any) => (
                      <SortableItem key={tokenItem.id} id={Number(tokenItem.id)} disabled={tokenSortable.disabled} itemKind="row">
                        {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                      <TableRow
                        {...itemProps}
                        className={cn(
                          "group/sortable",
                          isDragging && "opacity-55 ring-1 ring-primary/35",
                          isDropTarget && "ring-1 ring-primary/45",
                        )}
                      >
                        <TableCell className="w-[44px] px-2">
                          <SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={tokenReorderPending} />
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <code className="text-xs bg-muted/40 px-2 py-1 rounded font-mono">
                              {tokenItem.token}
                            </code>
                          </div>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          <span className="text-sm text-muted-foreground">{tokenItem.description || "-"}</span>
                        </TableCell>
                        <TableCell>
                          <TokenStatusBadge tokenItem={tokenItem} />
                        </TableCell>
                        <TableCell>
                          <TokenHostInfo tokenItem={tokenItem} />
                        </TableCell>
                        <TableCell className="hidden md:table-cell">
                          <span className="text-xs text-muted-foreground">
                            {tokenItem.firstOnlineAt ? new Date(tokenItem.firstOnlineAt).toLocaleString(getFormatLocale()) : translateText("尚未上线")}
                          </span>
                        </TableCell>
                        <TableCell className="text-right">
                          <TokenActionButtons
                            tokenItem={tokenItem}
                            loadingScriptTokenId={loadingScriptTokenId}
                            onOpenScript={openScriptDialog}
                            onEdit={openEditToken}
                            onDelete={setTokenToDelete}
                          />
                        </TableCell>
                      </TableRow>
                        )}
                      </SortableItem>
                    ))}
                  </TableBody>
                  </SortableReorderContext>
                </Table>
              </div>
              </div>
              )}
            </>
          ) : (
            <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
              <div className="h-16 w-16 rounded-2xl bg-muted/30 flex items-center justify-center mb-4">
                <Key className="h-8 w-8 opacity-40" />
              </div>
              <p className="text-lg font-medium">{isTextFiltered && tokenItems.length > 0 ? translateText("未找到匹配 Agent") : translateText("暂无 Agent")}</p>
              <p className="text-sm mt-1 text-muted-foreground/80">
                {isTextFiltered && tokenItems.length > 0 ? translateText("调整筛选内容或清空搜索") : translateText("复制统一安装指令，在机器上执行后会自动出现在列表")}
              </p>
              {showCreateButton && (
                <Button
                  onClick={openCreateDialog}
                  variant="outline"
                  className="mt-4 gap-2"
                >
                  <Plus className="h-4 w-4" />{translateText("添加主机")}</Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      </>
      )}

      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-[42rem] grid-cols-1 sm:w-[calc(100vw-2rem)]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Terminal className="h-5 w-5" />{translateText("安装命令")}</DialogTitle>
            <DialogDescription>
              {translateText("Linux 使用 root 执行命令，Windows 请展开下方的安装说明。")}
              <span className="mt-1 block">{translateText("可在完整安装命令末尾追加 --mimic y 自动安装 Mimic，或 --mimic n 跳过；不传则询问。")}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-3">
            <InstallAddressSelector options={installAddressOptions} selectedId={installAddressMode} onChange={setInstallAddressMode} />
            <CommandRow
              label={"Linux " + translateText("安装命令")}
              command={enrollmentCommand}
              copyDisabled={!enrollmentReady}
              onCopy={() => enrollmentReady && copyToClipboard(enrollmentCommand)}
              placeholder={enrollmentLoading ? translateText("正在获取安装指令")
                : !discovery || !enrollmentKey ? <Button size="sm" variant="ghost" onClick={() => configureDiscovery({})}>{translateText("重试")}</Button>
                : !discovery.enabled ? translateText("自动发现已关闭，开启后可复制安装指令。") : "…"}
            />
            <CommandRow
              label={"Windows / " + translateText("OpenWrt 接入密钥")}
              command={enrollmentKey}
              copyDisabled={!enrollmentReady}
              onCopy={() => enrollmentReady && copyToClipboard(enrollmentKey)}
              placeholder={enrollmentLoading ? "…" : "—"}
            />
            <WindowsAgentInstall panelUrl={defaultCommandPanelUrl} ready={enrollmentReady} onCopy={copyToClipboard} />
            <CommandRow label={"Linux " + translateText("卸载命令")} command={getUninstallCommand()} onCopy={() => copyToClipboard(getUninstallCommand())} />
            <CommandRow label={"Linux " + translateText("升级命令")} command={getUpgradeCommand()} onCopy={() => copyToClipboard(getUpgradeCommand())} />
            {panelUrlUsesLoopback && <Alert><AlertTriangle className="h-4 w-4" /><AlertTitle>{translateText("当前安装地址是本机回环地址")}</AlertTitle>
              <AlertDescription>{translateText("请先设置面板公开地址，或通过实际 IP、域名访问面板后复制命令。")}</AlertDescription></Alert>}
            <div className="rounded-md border border-border/50 p-3 text-xs text-muted-foreground">
              <p>{translateText("自动发现设置")}</p>
              <div className="mt-3 space-y-3">
                <div className="flex items-center justify-between gap-3 sm:gap-6">
                  <div className="flex min-w-0 items-center gap-3">
                    <Label className="min-w-0 leading-5">{translateText("允许新机器自动注册")}</Label>
                    <Switch checked={!!discovery?.enabled} disabled={!discovery || discoveryMutation.isPending}
                      aria-label={translateText("允许新机器自动注册")}
                      onCheckedChange={(enabled) => configureDiscovery({ enabled })} />
                  </div>
                  <Button className="shrink-0" size="sm" variant="outline" disabled={!discovery || discoveryMutation.isPending} onClick={async () => {
                    if (await confirmDiscoveryRotation()) configureDiscovery({ rotate: true });
                  }}>{translateText("更换接入密钥")}</Button>
                </div>
                <p>{translateText("关闭或更换接入密钥不影响已注册 Agent。恢复已有机器请使用该 Agent 的专属安装命令。")}</p>
              </div>
            </div>
          </div>
          <DialogFooter><Button onClick={() => setShowCreate(false)}>{translateText("关闭")}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editingToken} onOpenChange={(open) => {
        if (!open) {
          setEditingToken(null);
          setEditDescription("");
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{translateText("编辑 Token 备注")}</DialogTitle>
            <DialogDescription>{translateText("备注会作为新主机默认名称。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>{translateText("备注")}</Label>
            <Input
              value={editDescription}
              maxLength={200}
              placeholder={translateText("例如：香港节点 Agent")}
              onChange={(event) => setEditDescription(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingToken(null)}>{translateText("取消")}</Button>
            <Button
              disabled={updateTokenMutation.isPending || !editingToken}
              onClick={() => updateTokenMutation.mutate({
                id: editingToken.id,
                description: editDescription.trim() || null,
              })}
            >{translateText("保存")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!tokenToDelete} onOpenChange={(open) => !open && setTokenToDelete(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" />{translateText("删除 Agent Token")}</DialogTitle>
            <DialogDescription>{translateText("删除后该 Token 将失效；如果关联主机没有转发规则、转发组或隧道引用，会同步从主机管理中移除。")}</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-border/50 bg-muted/30 p-3 text-sm">
            <div className="font-mono break-all">{tokenToDelete?.token}</div>
            {tokenToDelete?.description && (
              <div className="mt-2 text-xs text-muted-foreground">{tokenToDelete.description}</div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTokenToDelete(null)}>{translateText("取消")}</Button>
            <Button
              variant="destructive"
              disabled={deleteTokenMutation.isPending || !tokenToDelete}
              onClick={() => {
                if (!tokenToDelete) return;
                const id = tokenToDelete.id;
                setTokenToDelete(null);
                deleteTokenMutation.mutate({ id });
              }}
            >{translateText("确认删除")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showScript} onOpenChange={(open) => {
        setShowScript(open);
        if (!open) setScriptPanelUrl("");
        if (!open) setScriptToken("");
      }}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-[42rem] grid-cols-1 sm:w-[calc(100vw-2rem)]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Terminal className="h-5 w-5" />{translateText("安装命令")}</DialogTitle>
            <DialogDescription>
              {translateText("Linux 使用 root 执行命令，Windows 请展开下方的安装说明。")}
              <span className="mt-1 block">{translateText("可在完整安装命令末尾追加 --mimic y 自动安装 Mimic，或 --mimic n 跳过；不传则询问。")}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-3">
            {!scriptPanelUrl && <InstallAddressSelector options={installAddressOptions} selectedId={installAddressMode} onChange={setInstallAddressMode} />}
            {panelUrlUsesLoopback && (
              <Alert className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>{translateText("当前安装地址是本机回环地址")}</AlertTitle>
                <AlertDescription>{translateText("localhost、127.0.0.1 和 ::1 指向的是 Agent 所在的机器，装到其他主机上连不上面板，装在面板本机也可能不上线。请先在系统设置里填写面板公开地址，或用实际 IP、域名打开面板后再复制命令。")}</AlertDescription>
              </Alert>
            )}
            <CommandRow
              label={"Linux " + translateText("安装命令")}
              command={scriptToken ? getInstallCommand(scriptToken) : ""}
              copyDisabled={!scriptToken}
              onCopy={() => scriptToken && copyInstallCommand(scriptToken)}
            />
            <CommandRow
              label={translateText("Agent 令牌")}
              command={scriptToken}
              copyDisabled={!scriptToken}
              onCopy={() => scriptToken && copyToClipboard(scriptToken)}
            />
            <WindowsAgentInstall panelUrl={commandPanelUrl} ready={!!scriptToken} recover onCopy={() => scriptToken && copyInstallCommand(scriptToken, true)} />
            <CommandRow
              label={"Linux " + translateText("卸载命令")}
              command={getUninstallCommand()}
              onCopy={() => copyToClipboard(getUninstallCommand())}
            />
            <CommandRow
              label={"Linux " + translateText("升级命令")}
              command={getUpgradeCommand()}
              onCopy={() => copyToClipboard(getUpgradeCommand())}
            />
          </div>
          <DialogFooter>
            <Button onClick={() => {
              setShowScript(false);
              setScriptToken("");
            }}>{translateText("关闭")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!reuseInstall} onOpenChange={(open) => { if (!open) setReuseInstall(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{translateText("此 Token 已关联 Agent")}</DialogTitle>
            <DialogDescription>
              {translateText("已关联主机：{0}（{1}）。", [reuseInstall?.hostName || "", reuseInstall?.online ? translateText("在线") : translateText("离线")])}
              {translateText("继续安装将由新 Agent 接管该主机及规则。旧 Agent 停止面板同步，已有转发保留运行；如需添加新机器，请使用统一安装指令。")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReuseInstall(null)}>{translateText("取消")}</Button>
            <Button onClick={() => {
              if (reuseInstall) void copyToClipboard(reuseInstall.command);
              setReuseInstall(null);
            }}>{translateText("确认并复制")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
