import { usePanelApp } from "@/lib/usePanelApp";
import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import DashboardLayout from "@/components/DashboardLayout";
import DatePickerInput, { formatDateInputValue, parseDateInputValue } from "@/components/DatePickerInput";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { AvatarPicker } from "@/components/AvatarPicker";
import { UserAvatar } from "@/components/UserAvatar";
import { migrateLegacyAvatarValue } from "@/lib/avatar";
import { subscriptionPortRangeText } from "@/lib/planDisplay";
import { formatUserDisplayLabel } from "@shared/userDisplay";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { HelpDetails } from "@/components/ui/help-details";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SlidingTabsList, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { SubscriptionStatusTabs, type SubscriptionListStatus } from "@/components/SubscriptionStatusTabs";
import SubscriptionTermsDialog, { type EditableSubscription } from "@/components/SubscriptionTermsDialog";
import DataSectionLoading from "@/components/DataSectionLoading";
import { pollingInterval } from "@/lib/polling";
import { getTunnelRouteText } from "@/lib/tunnelDisplay";
import { useUrlTab } from "@/hooks/useUrlTab";
import { trpc } from "@/lib/trpc";
import { openUserBackend } from "@/lib/userImpersonation";
import {
  ArrowDownToLine,
  LogIn,
  ArrowRightLeft,
  ArrowUpFromLine,
  ShieldOff,
  Package,
  Plus,
  Shield,
  ShieldCheck,
  Trash2,
  User,
  Users as UsersIcon,
  Settings,
  RotateCcw,
  CalendarClock,
  Database,
  Server,
  Gauge,
  WalletCards,
  Send,
  Mail,
  MoreHorizontal,
  Pencil,
  Search,
  XCircle,
} from "lucide-react";
import { useState, useEffect, useMemo, type ElementType } from "react";
import { toast } from "@/lib/localizedToast";
import { useLocation } from "wouter";
import { BILLING_DATE_TIME_FORMAT_OPTIONS, billingCalendarParts } from "@shared/billingTime";
import { FORWARD_TYPES } from "@shared/forwardTypes";

// Only an explicit edit should replace grants. A cached query may return the
// same array when reopening a user, so never initialize a draft to an empty list.
function usePermissionDraft(saved: number[] | undefined) {
  const [draft, setDraft] = useState<number[] | null>(null);
  const edit = (change: (ids: number[]) => number[]) => {
    if (saved) setDraft(previous => change(previous ?? saved));
  };
  return [draft ?? saved ?? [], edit, () => setDraft(null), draft !== null] as const;
}

function formatBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 GB";
  const gigabytes = num / (1024 ** 3);
  return `${parseFloat(gigabytes.toFixed(2))} GB`;
}

function parseTrafficInputGB(value: string): number {
  // 纯数字输入，单位 GB，0 表示不限制
  const num = parseFloat(String(value).trim());
  if (isNaN(num) || num <= 0) return 0;
  return Math.floor(num * 1024 * 1024 * 1024);
}

function parseSpeedInputMbps(value: string): number {
  const num = parseFloat(String(value).trim());
  if (isNaN(num) || num <= 0) return 0;
  return Math.floor(num);
}

function formatSpeedMbps(mbps: number | string | null | undefined): string {
  const num = Number(mbps);
  if (!num || isNaN(num) || num <= 0) return translateText("不限");
  return `${parseFloat(num.toFixed(2))} Mbps`;
}

function formatForwardRateLimit(inMbps: unknown, outMbps: unknown): string {
  const speed = Math.max(0, Math.floor(Number(inMbps) || 0), Math.floor(Number(outMbps) || 0));
  return speed > 0 ? translateText("上下行 {0}", [formatSpeedMbps(speed)]) : translateText("不限");
}

function userLabel(user: any) {
  return formatUserDisplayLabel(user?.name || user?.username || `#${user?.userId ?? user?.id}`, user?.displayRemark);
}

function subscriptionUserLabel(subscription: any) {
  return String(subscription?.email || subscription?.username || `#${subscription?.userId ?? subscription?.id}`).trim();
}

function formatCurrencyCny(cents: number | string | null | undefined): string {
  return new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency: "CNY" }).format((Number(cents) || 0) / 100);
}

const USER_MANAGE_TYPES = ["accounts", "subscriptions"] as const;
type UserManageType = typeof USER_MANAGE_TYPES[number];

function dateText(value?: string | Date | null) {
  if (!value) return translateText("永久");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleDateString(getFormatLocale());
}

function billingDateTimeText(value?: string | Date | null) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString(getFormatLocale(), BILLING_DATE_TIME_FORMAT_OPTIONS);
}

function currentBillingResetDay() {
  return Math.min(billingCalendarParts(new Date()).day, 28);
}

function subscriptionStatusLabel(status?: string) {
  if (status === "active") return translateText("生效中");
  if (status === "expired") return translateText("已过期");
  if (status === "exhausted") return translateText("流量用尽");
  if (status === "cancelled") return translateText("已取消");
  return status || "-";
}

function subscriptionSourceLabel(source?: string) {
  if (source === "admin") return translateText("管理员分配");
  if (source === "balance") return translateText("余额购买");
  if (source === "payment") return translateText("在线支付");
  if (source === "redeem") return translateText("兑换套餐");
  return source || translateText("套餐记录");
}

function isSubscriptionActive(sub: any) {
  return sub?.status === "active" && (!sub.expiresAt || new Date(sub.expiresAt).getTime() > Date.now());
}

function UserStatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  loading,
  cacheKey,
  fallbackValue,
  className,
}: {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: ElementType;
  loading?: boolean;
  cacheKey: string;
  fallbackValue?: string | number;
  className?: string;
}) {
  return (
    <Card hoverable className={`group relative overflow-hidden border-border/40 bg-card/60 ${className || ""}`}>
      <CardContent className="relative p-3 sm:p-4">
        <div className="flex items-start justify-between gap-2 sm:gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{title}</p>
            <AnimatedStatValue
              as="p"
              value={value}
              loading={loading}
              cacheKey={cacheKey}
              fallbackValue={fallbackValue}
              className="break-words text-xl font-bold leading-tight tracking-tight tabular-nums sm:text-2xl"
            />
            {subtitle && (
              <AnimatedStatValue
                as="p"
                value={subtitle}
                loading={loading}
                cacheKey={`${cacheKey}.subtitle`}
                fallbackValue=""
                className="break-words text-xs text-muted-foreground/80"
              />
            )}
          </div>
          <div className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border/60 bg-muted/70 sm:flex">
            <Icon className="h-5 w-5 text-muted-foreground" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function UsersContent() {
  const commerce = usePanelApp("commerce");
  const messaging = usePanelApp("messaging");
  const { user: currentUser } = useAuth();
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();

  // Create user dialog
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [newUserName, setNewUserName] = useState("");
  // 出于安全考虑，后台创建的用户一律为普通用户
  const [newCanAddRules, setNewCanAddRules] = useState(true);
  // Reset password dialog
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetUserId, setResetUserId] = useState<number | null>(null);
  const [resetUserName, setResetUserName] = useState("");
  const [resetUsernameInput, setResetUsernameInput] = useState("");
  const [resetDisplayNameInput, setResetDisplayNameInput] = useState("");
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [resetAvatarInput, setResetAvatarInput] = useState("");
  const [showResetTraffic, setShowResetTraffic] = useState(false);
  const [resetTrafficUserId, setResetTrafficUserId] = useState<number | null>(null);
  const [resetTrafficUserName, setResetTrafficUserName] = useState("");
  const [showRecharge, setShowRecharge] = useState(false);
  const [rechargeUserId, setRechargeUserId] = useState<number | null>(null);
  const [rechargeUserName, setRechargeUserName] = useState("");
  const [rechargeAmount, setRechargeAmount] = useState("");
  const [showSetBalance, setShowSetBalance] = useState(false);
  const [setBalanceUserId, setSetBalanceUserId] = useState<number | null>(null);
  const [setBalanceUserName, setSetBalanceUserName] = useState("");
  const [setBalanceAmount, setSetBalanceAmount] = useState("");
  const [showSendEmail, setShowSendEmail] = useState(false);
  const [emailUserId, setEmailUserId] = useState<number | null>(null);
  const [emailUserName, setEmailUserName] = useState("");
  const [emailTo, setEmailTo] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailContent, setEmailContent] = useState("");
  const [deleteUserId, setDeleteUserId] = useState<number | null>(null);
  const [deleteUserName, setDeleteUserName] = useState("");
  const [showDeleteUser, setShowDeleteUser] = useState(false);
  const [removeTwoFactorUserId, setRemoveTwoFactorUserId] = useState<number | null>(null);
  const [removeTwoFactorUserName, setRemoveTwoFactorUserName] = useState("");
  const [showRemoveTwoFactor, setShowRemoveTwoFactor] = useState(false);

  // Traffic settings dialog
  const [showTrafficSettings, setShowTrafficSettings] = useState(false);
  const [trafficUserId, setTrafficUserId] = useState<number | null>(null);
  const [trafficUserName, setTrafficUserName] = useState("");
  const [trafficDisplayRemark, setTrafficDisplayRemark] = useState("");
  const [trafficLimitInput, setTrafficLimitInput] = useState("");
  const [gostRateLimitInInput, setGostRateLimitInInput] = useState("");
  const [gostRateLimitOutInput, setGostRateLimitOutInput] = useState("");
  const [expiresAtInput, setExpiresAtInput] = useState("");
  const [trafficAutoReset, setTrafficAutoReset] = useState(false);
  const [trafficResetDay, setTrafficResetDay] = useState(1);

  // Subscription management dialogs
  const [requestedType, setManageType] = useUrlTab<UserManageType>({
    values: USER_MANAGE_TYPES,
    defaultValue: "accounts",
    storageKey: "forwardx.users.type",
  });
  const manageType = commerce ? requestedType : "accounts";
  const [showAddonDialog, setShowAddonDialog] = useState(false);
  const [addonUserId, setAddonUserId] = useState<number | null>(null);
  const [addonUserName, setAddonUserName] = useState("");
  const [addonSubscriptionId, setAddonSubscriptionId] = useState("");
  const [addonSubscriptionLabel, setAddonSubscriptionLabel] = useState("");
  const [addonTrafficGB, setAddonTrafficGB] = useState("");
  const [editingSubscription, setEditingSubscription] = useState<EditableSubscription | null>(null);
  const [showExtendDialog, setShowExtendDialog] = useState(false);
  const [extendSubscriptionId, setExtendSubscriptionId] = useState<number | null>(null);
  const [extendSubscriptionLabel, setExtendSubscriptionLabel] = useState("");
  const [extendExpiresAtInput, setExtendExpiresAtInput] = useState("");
  const [showCancelSubscriptionDialog, setShowCancelSubscriptionDialog] = useState(false);
  const [cancelSubscriptionId, setCancelSubscriptionId] = useState<number | null>(null);
  const [cancelSubscriptionLabel, setCancelSubscriptionLabel] = useState("");
  const [cancelSubscriptionPlanLabel, setCancelSubscriptionPlanLabel] = useState("");
  const [hiddenCancelledSubscriptionIds, setHiddenCancelledSubscriptionIds] = useState<number[]>([]);
  const [maxRules, setMaxRules] = useState(0);
  const [maxPorts, setMaxPorts] = useState(0);
  const [maxConnections, setMaxConnections] = useState(0);
  const [maxIPs, setMaxIPs] = useState(0);
  // 允许使用的转发方式：默认三种全部允许
  const [allowIptables, setAllowIptables] = useState(true);
  const [allowNftables, setAllowNftables] = useState(true);
  const [allowRealm, setAllowRealm] = useState(true);
  const [allowSocat, setAllowSocat] = useState(true);
  const [allowGost, setAllowGost] = useState(true);

  const [addAllowedHostId, setAddAllowedHostId] = useState("");
  const [addAllowedPortForwardId, setAddAllowedPortForwardId] = useState("");
  const [addAllowedForwardGroupId, setAddAllowedForwardGroupId] = useState("");
  const [addAllowedTunnelId, setAddAllowedTunnelId] = useState("");
  const [addBillingHostId, setAddBillingHostId] = useState("");
  const [addBillingTunnelId, setAddBillingTunnelId] = useState("");
  const [addBillingForwardGroupId, setAddBillingForwardGroupId] = useState("");
  const { data: allHosts } = trpc.hosts.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allTunnels } = trpc.tunnels.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allForwardGroups } = trpc.forwardGroups.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: trafficBillingConfigs } = trpc.trafficBilling.configs.useQuery(undefined, { enabled: commerce && showTrafficSettings });
  const permissionInput = { userId: trafficUserId! };
  const permissionOptions = { enabled: showTrafficSettings && !!trafficUserId };
  const hostGrants = trpc.users.getHostPermissions.useQuery(permissionInput, permissionOptions);
  const groupGrants = trpc.users.getForwardGroupPermissions.useQuery(permissionInput, permissionOptions);
  const tunnelGrants = trpc.users.getTunnelPermissions.useQuery(permissionInput, permissionOptions);
  const billingGrants = trpc.users.getTrafficBillingPermissions.useQuery(permissionInput, { enabled: commerce && permissionOptions.enabled });
  const grants = [hostGrants, groupGrants, tunnelGrants, ...(commerce ? [billingGrants] : [])];
  const permissionDataLoading = grants.some(query => query.isPending || query.isFetching);
  const permissionLoadFailed = grants.some(query => query.isError);
  const [allowedHostIds, setAllowedHostIds, resetHosts, hostsEdited] = usePermissionDraft(hostGrants.data);
  const [allowedForwardGroupIds, setAllowedForwardGroupIds, resetGroups, groupsEdited] = usePermissionDraft(groupGrants.data);
  const [allowedTunnelIds, setAllowedTunnelIds, resetTunnels, tunnelsEdited] = usePermissionDraft(tunnelGrants.data);
  const [trafficBillingHostIds, setTrafficBillingHostIds, resetBillingHosts, billingHostsEdited] = usePermissionDraft(billingGrants.data?.hostIds);
  const [trafficBillingTunnelIds, setTrafficBillingTunnelIds, resetBillingTunnels, billingTunnelsEdited] = usePermissionDraft(billingGrants.data?.tunnelIds);
  const [trafficBillingForwardGroupIds, setTrafficBillingForwardGroupIds, resetBillingGroups, billingGroupsEdited] = usePermissionDraft(billingGrants.data?.forwardGroupIds);
  const { data: userSummary, isLoading: summaryLoading } = trpc.users.summary.useQuery(undefined, {
    enabled: currentUser?.role === "admin",
    refetchInterval: pollingInterval("slow"),
    placeholderData: (previousData) => previousData,
  });
  const subscriptionPageRequest = usePersistentPageRequest("forwardx.users.subscriptions.page");
  const [subscriptionStatus, setSubscriptionStatus] = useState<SubscriptionListStatus>("active");
  const confirmDialog = useConfirmDialog();
  const subscriptionPageQuery = trpc.plans.subscriptionsPage.useQuery({
    page: subscriptionPageRequest.page,
    pageSize: 12,
    status: subscriptionStatus,
  }, {
    enabled: currentUser?.role === "admin" && manageType === "subscriptions",
    refetchInterval: pollingInterval("slow"),
  });
  const allSubscriptions = subscriptionPageQuery.data?.items || [];
  const subscriptionsLoading = subscriptionPageQuery.isLoading;
  const enterUserBackend = trpc.users.enterUserBackend.useMutation();
  const enterBackend = (userId: number) => {
    void openUserBackend(() => enterUserBackend.mutateAsync({ userId }))
      .catch(error => toast.error(error instanceof Error ? error.message : translateText("进入用户后台失败")));
  };

  const updateForwardGroupPermsMutation = trpc.users.setForwardGroupPermissions.useMutation({
    onSuccess: (_, { userId }) => {
      void utils.users.getForwardGroupPermissions.invalidate({ userId });
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新转发组授权失败")),
  });
  const updateHostPermsMutation = trpc.users.setHostPermissions.useMutation({
    onSuccess: (_, { userId }) => {
      void utils.users.getHostPermissions.invalidate({ userId });
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新主机授权失败")),
  });
  const updateTunnelPermsMutation = trpc.users.setTunnelPermissions.useMutation({
    onSuccess: (_, { userId }) => {
      void utils.users.getTunnelPermissions.invalidate({ userId });
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新隧道权限失败")),
  });
  const updateTrafficBillingPermsMutation = trpc.users.setTrafficBillingPermissions.useMutation({
    onSuccess: (_, { userId }) => {
      void utils.users.getTrafficBillingPermissions.invalidate({ userId });
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新流量计费授权失败")),
  });


  useEffect(() => {
    if (currentUser && currentUser.role !== "admin") {
      setLocation("/");
    }
  }, [currentUser, setLocation]);

  const userPageRequest = usePersistentPageRequest("forwardx.users.page");
  const [userSearch, setUserSearch] = useState("");
  const userPageInput = { page: userPageRequest.page, pageSize: 12, search: userSearch } as const;
  const userPageQuery = trpc.users.listPage.useQuery(userPageInput, {
    enabled: currentUser?.role === "admin" && manageType === "accounts",
    placeholderData: (previousData) => previousData,
  });
  const users = userPageQuery.data?.items;
  const isLoading = userPageQuery.isLoading;

  const patchCachedUser = (userId: number, patch: Record<string, unknown>) => {
    const current = utils.users.listPage.getData(userPageInput);
    if (!current) return;
    utils.users.listPage.setData(userPageInput, {
      ...current,
      items: current.items.map((user: any) => (Number(user.id) === Number(userId) ? { ...user, ...patch } : user)),
    });
  };

  const createUserMutation = trpc.users.create.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("用户创建成功"));
      setShowCreateUser(false);
      setNewUsername("");
      setNewUserPassword("");
      setNewUserName("");
      setNewCanAddRules(true);
    },
    onError: (err) => toast.error(err.message || translateText("创建用户失败")),
  });

  const resetPasswordMutation = trpc.users.resetPassword.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("账户信息已更新"));
      setShowResetPassword(false);
      setResetUsernameInput("");
      setResetNewPassword("");
      setResetAvatarInput("");
    },
    onError: (err) => toast.error(err.message || translateText("更新账户信息失败")),
  });

  const deleteMutation = trpc.users.delete.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      void utils.rules.invalidate();
      void utils.plans.subscriptionsPage.invalidate();
      void utils.payment.invalidate();
      void utils.billing.invalidate();
      toast.success(translateText("用户已删除"));
      setShowDeleteUser(false);
      setDeleteUserId(null);
      setDeleteUserName("");
    },
    onError: (err) => toast.error(err.message || translateText("删除用户失败")),
  });

  const removeTwoFactorMutation = trpc.users.removeTwoFactor.useMutation({
    onSuccess: (data) => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      toast.success(data.removed ? translateText("双因素认证已移除") : translateText("该用户未绑定双因素认证"));
      setShowRemoveTwoFactor(false);
      setRemoveTwoFactorUserId(null);
      setRemoveTwoFactorUserName("");
    },
    onError: (err) => toast.error(err.message || translateText("移除双因素认证失败")),
  });

  const sendEmailMutation = trpc.users.sendEmail.useMutation({
    onSuccess: () => {
      toast.success(translateText("邮件已发送"));
      setShowSendEmail(false);
      setEmailSubject("");
      setEmailContent("");
    },
    onError: (err) => toast.error(err.message || translateText("邮件发送失败")),
  });

  const updateTrafficMutation = trpc.users.updateTrafficSettings.useMutation({
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, {
        displayRemark: variables.displayRemark,
        manualTrafficLimit: variables.trafficLimit,
        manualGostRateLimitIn: variables.gostRateLimitIn,
        manualGostRateLimitOut: variables.gostRateLimitOut,
        manualExpiresAt: variables.expiresAt ? parseDateInputValue(variables.expiresAt) : null,
        trafficAutoReset: variables.trafficAutoReset,
        trafficResetDay: variables.trafficResetDay,
        manualMaxRules: variables.maxRules,
        manualMaxPorts: variables.maxPorts,
        manualMaxConnections: variables.maxConnections,
        manualMaxIPs: variables.maxIPs,
        allowedForwardTypes: variables.allowedForwardTypes,
      });
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      if (variables.displayRemark !== undefined) {
        void utils.users.options.invalidate();
        void utils.users.optionsPage.invalidate();
        void utils.users.optionsByIds.invalidate();
        void utils.plans.subscriptions.invalidate();
        void utils.plans.subscriptionsPage.invalidate();
        void utils.billing.listTransactionsPage.invalidate();
        void utils.billing.ledgerPage.invalidate();
        void utils.billing.listRedemptionCodesPage.invalidate();
        void utils.supportTickets.invalidate();
        void utils.affiliates.adminOverview.invalidate();
        void utils.operations.invalidate();
      }
    },
    onError: (err) => toast.error(err.message || translateText("更新流量设置失败")),
  });

  const resetTrafficMutation = trpc.users.resetTraffic.useMutation({
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, {
        trafficUsed: 0,
        trafficBillingUsed: 0,
      });
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("流量统计已重置"));
      setShowResetTraffic(false);
      setResetTrafficUserId(null);
      setResetTrafficUserName("");
    },
    onError: (err) => toast.error(err.message || translateText("重置流量失败")),
  });

  const updateForwardAccessMutation = trpc.users.setForwardAccess.useMutation({
    onMutate: async (variables) => {
      await utils.users.listPage.cancel(userPageInput);
      const previousUsers = utils.users.listPage.getData(userPageInput);
      patchCachedUser(variables.userId, {
        canAddRules: variables.enabled,
        manualCanAddRules: variables.enabled,
        manualAllowForwardXTunnel: variables.enabled,
        forwardAccessPauseReason: variables.enabled ? null : "manual",
      });
      return { previousUsers };
    },
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, {
        canAddRules: variables.enabled,
        manualCanAddRules: variables.enabled,
        manualAllowForwardXTunnel: variables.enabled,
        forwardAccessPauseReason: variables.enabled ? null : "manual",
      });
      utils.rules.list.invalidate();
      toast.success(variables.enabled ? translateText("用户转发已开启") : translateText("用户转发已关闭"));
    },
    onError: (err, _variables, context) => {
      if (context?.previousUsers) utils.users.listPage.setData(userPageInput, context.previousUsers);
      toast.error(err.message || translateText("更新转发权限失败"));
    },
    onSettled: async () => {
      await Promise.all([
        utils.users.list.invalidate(),
        utils.users.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
      ]);
    },
  });

  const updateAccountEnabledMutation = trpc.users.setAccountEnabled.useMutation({
    onMutate: async (variables) => {
      await utils.users.listPage.cancel(userPageInput);
      const previousUsers = utils.users.listPage.getData(userPageInput);
      patchCachedUser(variables.userId, { accountEnabled: variables.enabled });
      return { previousUsers };
    },
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, { accountEnabled: variables.enabled });
      utils.rules.list.invalidate();
      toast.success(variables.enabled ? translateText("账户已启用") : translateText("账户已禁用，已有规则已失效"));
    },
    onError: (err, _variables, context) => {
      if (context?.previousUsers) utils.users.listPage.setData(userPageInput, context.previousUsers);
      toast.error(err.message || translateText("更新账户状态失败"));
    },
    onSettled: async () => {
      await Promise.all([
        utils.users.list.invalidate(),
        utils.users.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
      ]);
    },
  });

  const adminRechargeMutation = trpc.billing.adminRecharge.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.billing.me.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.listTransactions.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
      toast.success(translateText("余额已充值"));
      setShowRecharge(false);
      setRechargeAmount("");
    },
    onError: (err) => toast.error(err.message || translateText("充值失败")),
  });

  const adminSetBalanceMutation = trpc.billing.adminSetBalance.useMutation({
    onSuccess: (data) => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.billing.me.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.listTransactions.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
      toast.success(data.changed ? translateText("余额已修改") : translateText("余额未变化"));
      setShowSetBalance(false);
      setSetBalanceAmount("");
    },
    onError: (err) => toast.error(err.message || translateText("修改余额失败")),
  });
  const adminAddTrafficAddonMutation = trpc.billing.adminAddTrafficAddon.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      utils.plans.subscriptions.invalidate();
      utils.plans.subscriptionsPage.invalidate();
      toast.success(translateText("本周期附加流量已生效"));
      setShowAddonDialog(false);
      setAddonUserId(null);
      setAddonSubscriptionId("");
      setAddonSubscriptionLabel("");
      setAddonTrafficGB("");
    },
    onError: (err) => toast.error(err.message || translateText("附加流量失败")),
  });

  const updateSubscriptionTerms = trpc.plans.updateSubscriptionTerms.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      utils.plans.subscriptions.invalidate();
      utils.plans.subscriptionsPage.invalidate();
      utils.plans.mySubscriptions.invalidate();
      utils.plans.renewalPlan.invalidate();
      utils.plans.storeList.invalidate();
      setEditingSubscription(null);
      toast.success(translateText("订阅设置已更新"));
    },
    onError: (error) => toast.error(error.message || translateText("更新订阅设置失败")),
  });

  const extendSubscriptionMutation = trpc.plans.extendSubscription.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      utils.plans.subscriptions.invalidate();
      utils.plans.subscriptionsPage.invalidate();
      utils.plans.mySubscriptions.invalidate();
      toast.success(translateText("订阅到期时间已更新"));
      setShowExtendDialog(false);
      setExtendSubscriptionId(null);
      setExtendSubscriptionLabel("");
      setExtendExpiresAtInput("");
    },
    onError: (err) => toast.error(err.message || translateText("更新订阅到期时间失败")),
  });

  const deleteExpiredSubscription = trpc.plans.deleteExpiredSubscription.useMutation({
    onSuccess: async () => {
      toast.success(translateText("已删除过期订阅"));
      await Promise.all([
        utils.plans.subscriptions.invalidate(),
        utils.plans.subscriptionsPage.invalidate(),
        utils.plans.mySubscriptions.invalidate(),
      ]);
    },
    onError: (error) => toast.error(error.message || translateText("删除订阅记录失败")),
  });

  const confirmDeleteExpiredSubscription = async (sub: any) => {
    const user = subscriptionUserLabel(sub);
    const plan = sub.planName || translateText("套餐 #{0}", [sub.planId]);
    const confirmed = await confirmDialog({
      title: translateText("删除订阅记录"),
      description: translateText("确认删除“{0}”记录？支付和余额流水会继续保留。", [`${user} · ${plan}`]),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (confirmed) deleteExpiredSubscription.mutate({ id: Number(sub.id) });
  };

  const cancelSubscriptionMutation = trpc.plans.cancelSubscription.useMutation({
    onMutate: (variables) => {
      const id = Number(variables.id);
      if (id > 0) {
        setHiddenCancelledSubscriptionIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
      }
    },
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      utils.plans.subscriptions.invalidate();
      utils.plans.subscriptionsPage.invalidate();
      toast.success(translateText("订阅已取消"));
      setShowCancelSubscriptionDialog(false);
      setCancelSubscriptionId(null);
      setCancelSubscriptionLabel("");
      setCancelSubscriptionPlanLabel("");
    },
    onError: (err, variables) => {
      const id = Number(variables.id);
      setHiddenCancelledSubscriptionIds((ids) => ids.filter((item) => item !== id));
      toast.error(err.message || translateText("取消订阅失败"));
    },
  });
  const setSubscriptionSelfRenewalMutation = trpc.plans.setSubscriptionSelfRenewal.useMutation({
    onSuccess: (_result, variables) => {
      utils.plans.subscriptions.invalidate();
      utils.plans.subscriptionsPage.invalidate();
      toast.success(variables.allowSelfRenew ? translateText("已允许用户自行续费") : translateText("已关闭用户自行续费"));
    },
    onError: (err) => toast.error(err.message || translateText("更新续费设置失败")),
  });

  const adminCount = Number(userSummary?.adminUsers ?? userPageQuery.data?.adminItems ?? 0);
  const visibleSubscriptions = useMemo(
    () => (allSubscriptions as any[]).filter((sub: any) => sub?.status !== "cancelled" && !hiddenCancelledSubscriptionIds.includes(Number(sub?.id))),
    [allSubscriptions, hiddenCancelledSubscriptionIds],
  );
  const activeSubscriptionCount = Number(userSummary?.activeSubscriptions ?? subscriptionPageQuery.data?.activeItems ?? 0);
  const userManageTabItems = useMemo<SlidingTabItem<UserManageType>[]>(() => [
    { value: "accounts", label: translateText("账户管理"), icon: UsersIcon },
    {
      value: "subscriptions",
      label: translateText("用户订阅管理"),
      icon: Package,
      badge: (summaryLoading || activeSubscriptionCount > 0) ? (
        <AnimatedStatValue
          value={activeSubscriptionCount}
          loading={summaryLoading}
          cacheKey="users.tabs.activeSubscriptionCount"
          fallbackValue={0}
          className="leading-none"
        />
      ) : null,
    },
  ], [activeSubscriptionCount, summaryLoading]);
  const userPagination = useServerPagination(users || [], Number(userPageQuery.data?.totalItems || 0), userPageRequest, {
    pageSize: 12,
    isReady: !isLoading && !!userPageQuery.data,
  });
  const pagedUsers = userPagination.items;
  const subscriptionPagination = useServerPagination(visibleSubscriptions, Number(subscriptionPageQuery.data?.totalItems || 0), subscriptionPageRequest, {
    pageSize: 12,
    isReady: !subscriptionsLoading && !!subscriptionPageQuery.data,
  });
  const pagedSubscriptions = subscriptionPagination.items;

  if (currentUser?.role !== "admin") return null;

  const handleCreateUser = () => {
    if (!newUsername.trim()) {
      toast.error(translateText("请输入用户名"));
      return;
    }
    if (newUserName.trim().length > 24) {
      toast.error(translateText("显示名称最多 24 个字符"));
      return;
    }
    if (newUserPassword.length < 6) {
      toast.error(translateText("密码至少6个字符"));
      return;
    }
    createUserMutation.mutate({
      username: newUsername.trim(),
      password: newUserPassword,
      name: newUserName.trim() || undefined,
      canAddRules: newCanAddRules,
    });
  };

  const handleResetPassword = () => {
    if (!resetUserId) return;
    const username = resetUsernameInput.trim();
    const password = resetNewPassword.trim();
    if (!username) {
      toast.error(translateText("请输入账号"));
      return;
    }
    if (resetDisplayNameInput.trim().length > 24) {
      toast.error(translateText("显示名称最多 24 个字符"));
      return;
    }
    if (password && password.length < 6) {
      toast.error(translateText("密码至少6个字符"));
      return;
    }
    resetPasswordMutation.mutate({
      userId: resetUserId,
      username,
      name: resetDisplayNameInput.trim() || null,
      avatar: resetAvatarInput || migrateLegacyAvatarValue("", `user-${resetUserId}`),
      newPassword: password || undefined,
    });
  };

  const handleResetTraffic = () => {
    if (!resetTrafficUserId) return;
    resetTrafficMutation.mutate({ userId: resetTrafficUserId });
  };

  const openRechargeDialog = (u: any) => {
    setRechargeUserId(u.id);
    setRechargeUserName(userLabel(u));
    setRechargeAmount("");
    setShowRecharge(true);
  };

  const openSetBalanceDialog = (u: any) => {
    setSetBalanceUserId(u.id);
    setSetBalanceUserName(userLabel(u));
    setSetBalanceAmount((Number(u.balanceCents || 0) / 100).toFixed(2));
    setShowSetBalance(true);
  };

  const openResetTrafficDialog = (u: any) => {
    setResetTrafficUserId(u.id);
    setResetTrafficUserName(userLabel(u));
    setShowResetTraffic(true);
  };

  const openAccountDialog = (u: any) => {
    setResetUserId(u.id);
    setResetUserName(userLabel(u));
    setResetUsernameInput(u.username || "");
    setResetDisplayNameInput(u.name || u.username || "");
    setResetNewPassword("");
    setResetAvatarInput(migrateLegacyAvatarValue(u.avatar, `user-${u.id}`));
    setShowResetPassword(true);
  };

  const confirmDeleteUser = (u: any) => {
    if (u.id === currentUser?.id) return;
    setDeleteUserId(u.id);
    setDeleteUserName(userLabel(u));
    setShowDeleteUser(true);
  };

  const openRemoveTwoFactorDialog = (u: any) => {
    setRemoveTwoFactorUserId(u.id);
    setRemoveTwoFactorUserName(userLabel(u));
    setShowRemoveTwoFactor(true);
  };

  const handleDeleteUser = () => {
    if (!deleteUserId) return;
    deleteMutation.mutate({ userId: deleteUserId });
  };

  const handleRemoveTwoFactor = () => {
    if (!removeTwoFactorUserId) return;
    removeTwoFactorMutation.mutate({ userId: removeTwoFactorUserId });
  };

  const openSendEmail = (u: any) => {
    if (!u.email || !u.emailVerified) {
      toast.error(translateText("该用户邮箱尚未验证，不能发送邮件"));
      return;
    }
    setEmailUserId(u.id);
    setEmailUserName(userLabel(u));
    setEmailTo(u.email);
    setEmailSubject("");
    setEmailContent("");
    setShowSendEmail(true);
  };

  const handleSendEmail = () => {
    if (!emailUserId) return;
    if (!emailSubject.trim() || !emailContent.trim()) {
      toast.error(translateText("请填写邮件标题和内容"));
      return;
    }
    sendEmailMutation.mutate({
      userId: emailUserId,
      subject: emailSubject.trim(),
      content: emailContent.trim(),
    });
  };

  const openTrafficSettings = (u: any) => {
    if (u.role === "admin") {
      toast.info(translateText("管理员默认拥有全部权限，且不受流量/资源限制"));
      return;
    }
    setTrafficUserId(u.id);
    setTrafficUserName(userLabel(u));
    setTrafficDisplayRemark(String(u.displayRemark || ""));
    const limitBytes = Number(u.manualTrafficLimit) || 0;
    if (limitBytes > 0) {
      const gb = limitBytes / (1024 * 1024 * 1024);
      // 以 GB 为单位、保留最多 2 位小数（去尾零）
      setTrafficLimitInput(parseFloat(gb.toFixed(2)).toString());
    } else {
      setTrafficLimitInput("0");
    }
    setExpiresAtInput(formatDateInputValue(u.manualExpiresAt));
    setTrafficAutoReset(!!u.trafficAutoReset);
    setTrafficResetDay(u.trafficResetDay || 1);
    const gostIn = Number(u.manualGostRateLimitIn) || 0;
    const gostOut = Number(u.manualGostRateLimitOut) || 0;
    const unifiedRateLimit = Math.max(gostIn, gostOut);
    setGostRateLimitInInput(unifiedRateLimit > 0 ? String(unifiedRateLimit) : "0");
    setGostRateLimitOutInput(unifiedRateLimit > 0 ? String(unifiedRateLimit) : "0");
    setMaxRules(u.manualMaxRules || 0);
    setMaxPorts(u.manualMaxPorts || 0);
    setMaxConnections(u.manualMaxConnections || 0);
    setMaxIPs(u.manualMaxIPs || 0);
    // 转发方式权限：allowedForwardTypes 为 null 表示全部允许，空串表示全部禁用
    const allowedRaw = (u.allowedForwardTypes as string | null) || "";
    if (u.allowedForwardTypes === null || u.allowedForwardTypes === undefined) {
      setAllowIptables(true); setAllowNftables(true); setAllowRealm(true); setAllowSocat(true); setAllowGost(true);
    } else {
      const set = new Set(allowedRaw.split(",").map((s: string) => s.trim()));
      setAllowIptables(set.has("iptables"));
      setAllowNftables(set.has("nftables"));
      setAllowRealm(set.has("realm"));
      setAllowSocat(set.has("socat"));
      setAllowGost(set.has("gost"));
    }
    resetHosts();
    resetGroups();
    resetTunnels();
    resetBillingHosts();
    resetBillingTunnels();
    resetBillingGroups();
    setAddAllowedPortForwardId("");
    setAddAllowedForwardGroupId("");
    setAddAllowedTunnelId("");
    setAddBillingHostId("");
    setAddBillingTunnelId("");
    setAddBillingForwardGroupId("");
    setShowTrafficSettings(true);
  };

  const savingTrafficSettings = updateTrafficMutation.isPending || updateHostPermsMutation.isPending
    || updateForwardGroupPermsMutation.isPending || updateTunnelPermsMutation.isPending || updateTrafficBillingPermsMutation.isPending;
  const handleSaveTrafficSettings = async () => {
    if (!trafficUserId || permissionDataLoading || permissionLoadFailed || savingTrafficSettings) return;
    const limitBytes = parseTrafficInputGB(trafficLimitInput);
    // 拼接转发方式权限：三种都允许时传 null（后端为 null 表示全部）
    const allowed: string[] = [];
    if (allowIptables) allowed.push("iptables");
    if (allowNftables) allowed.push("nftables");
    if (allowRealm) allowed.push("realm");
    if (allowSocat) allowed.push("socat");
    if (allowGost) allowed.push("gost");
    const allowedForwardTypes = allowed.length === FORWARD_TYPES.length ? null : allowed.join(",");
    const unifiedRateLimit = parseSpeedInputMbps(gostRateLimitInInput);
    const displayRemark = trafficDisplayRemark.trim().slice(0, 24);
    const expiresAt = expiresAtInput.trim() || null;
    const changes: Promise<unknown>[] = [updateTrafficMutation.mutateAsync({
      userId: trafficUserId,
      displayRemark: displayRemark || null,
      trafficLimit: limitBytes,
      gostRateLimitIn: unifiedRateLimit,
      gostRateLimitOut: unifiedRateLimit,
      expiresAt,
      trafficAutoReset,
      trafficResetDay,
      maxRules,
      maxPorts,
      maxConnections,
      maxIPs,
      allowedForwardTypes,
    })];
    if (hostsEdited) changes.push(updateHostPermsMutation.mutateAsync({ userId: trafficUserId, hostIds: allowedHostIds }));
    if (groupsEdited) changes.push(updateForwardGroupPermsMutation.mutateAsync({ userId: trafficUserId, forwardGroupIds: allowedForwardGroupIds }));
    if (tunnelsEdited) changes.push(updateTunnelPermsMutation.mutateAsync({ userId: trafficUserId, tunnelIds: allowedTunnelIds }));
    if (commerce && (billingHostsEdited || billingTunnelsEdited || billingGroupsEdited)) {
      changes.push(updateTrafficBillingPermsMutation.mutateAsync({
        userId: trafficUserId,
        hostIds: trafficBillingHostIds,
        tunnelIds: trafficBillingTunnelIds,
        forwardGroupIds: trafficBillingForwardGroupIds,
      }));
    }
    const results = await Promise.allSettled(changes);
    if (results.every(result => result.status === "fulfilled")) {
      toast.success(translateText("流量设置已更新"));
      setShowTrafficSettings(false);
    }
  };

  const addForwardGroupPermission = (value: string) => {
    const forwardGroupId = Number(value);
    if (!Number.isFinite(forwardGroupId)) return;
    setAllowedForwardGroupIds(prev => (prev.includes(forwardGroupId) ? prev : [...prev, forwardGroupId]));
    setAddAllowedPortForwardId("");
    setAddAllowedForwardGroupId("");
  };

  const addHostPermission = (value: string) => {
    const hostId = Number(value);
    if (!Number.isFinite(hostId)) return;
    setAllowedHostIds(prev => (prev.includes(hostId) ? prev : [...prev, hostId]));
    setAddAllowedHostId("");
  };

  const addTunnelPermission = (value: string) => {
    const tunnelId = Number(value);
    if (!Number.isFinite(tunnelId)) return;
    setAllowedTunnelIds(prev => (prev.includes(tunnelId) ? prev : [...prev, tunnelId]));
    setAddAllowedTunnelId("");
  };

  const addTrafficBillingHost = (value: string) => {
    const hostId = Number(value);
    if (!Number.isFinite(hostId)) return;
    setTrafficBillingHostIds(prev => (prev.includes(hostId) ? prev : [...prev, hostId]));
    setAddBillingHostId("");
  };

  const addTrafficBillingTunnel = (value: string) => {
    const tunnelId = Number(value);
    if (!Number.isFinite(tunnelId)) return;
    setTrafficBillingTunnelIds(prev => (prev.includes(tunnelId) ? prev : [...prev, tunnelId]));
    setAddBillingTunnelId("");
  };

  const addTrafficBillingForwardGroup = (value: string) => {
    const forwardGroupId = Number(value);
    if (!Number.isFinite(forwardGroupId)) return;
    setTrafficBillingForwardGroupIds(prev => (prev.includes(forwardGroupId) ? prev : [...prev, forwardGroupId]));
    setAddBillingForwardGroupId("");
  };

  const handleRecharge = () => {
    if (!rechargeUserId) return;
    const amountCents = Math.round(Number(rechargeAmount || 0) * 100);
    if (amountCents <= 0) return toast.error(translateText("请输入有效充值金额"));
    adminRechargeMutation.mutate({ userId: rechargeUserId, amountCents, description: translateText("用户管理手动充值") });
  };

  const handleSetBalance = () => {
    if (!setBalanceUserId) return;
    const balanceCents = Math.round(Number(setBalanceAmount || 0) * 100);
    if (!Number.isFinite(balanceCents) || balanceCents < 0) return toast.error(translateText("请输入有效余额"));
    adminSetBalanceMutation.mutate({ userId: setBalanceUserId, balanceCents, description: translateText("用户管理手动修改余额") });
  };

  const handleManageTypeChange = (value: string) => {
    const next = value === "subscriptions" ? "subscriptions" : "accounts";
    setManageType(next);
  };

  const openAddonDialog = (sub: any) => {
    if (!isSubscriptionActive(sub) || Number(sub.trafficLimit || 0) <= 0) {
      toast.error(translateText("只有生效中的流量套餐可以附加流量"));
      return;
    }
    setAddonUserId(Number(sub.userId));
    setAddonUserName(subscriptionUserLabel(sub));
    setAddonSubscriptionId(String(sub.id));
    setAddonSubscriptionLabel(`${sub.planName || translateText("套餐 #{0}", [sub.planId])} · ${formatBytes(sub.trafficLimit)}`);
    setAddonTrafficGB("");
    setShowAddonDialog(true);
  };

  const openExtendDialog = (sub: any) => {
    if (sub.status === "cancelled") {
      toast.error(translateText("已取消的订阅不能更改到期时间"));
      return;
    }
    setExtendSubscriptionId(Number(sub.id));
    setExtendSubscriptionLabel(`${subscriptionUserLabel(sub)} · ${sub.planName || translateText("套餐 #{0}", [sub.planId])}`);
    setExtendExpiresAtInput(formatDateInputValue(sub.expiresAt));
    setShowExtendDialog(true);
  };

  const openCancelSubscriptionDialog = (sub: any) => {
    if (!isSubscriptionActive(sub)) {
      toast.error(translateText("只有生效中的订阅可以取消"));
      return;
    }
    setCancelSubscriptionId(Number(sub.id));
    setCancelSubscriptionLabel(subscriptionUserLabel(sub));
    setCancelSubscriptionPlanLabel(sub.planName || translateText("套餐 #{0}", [sub.planId]));
    setShowCancelSubscriptionDialog(true);
  };

  const handleAdminAddTrafficAddon = () => {
    if (!addonUserId) return;
    const trafficBytes = parseTrafficInputGB(addonTrafficGB);
    if (trafficBytes <= 0) return toast.error(translateText("请输入大于 0 的附加流量"));
    adminAddTrafficAddonMutation.mutate({
      userId: addonUserId,
      trafficBytes,
      subscriptionId: addonSubscriptionId ? Number(addonSubscriptionId) : undefined,
      description: translateText("管理员手动附加本周期流量"),
    });
  };

  const handleExtendSubscription = () => {
    if (!extendSubscriptionId) return;
    const text = extendExpiresAtInput.trim();
    if (text && !parseDateInputValue(text)) return toast.error(translateText("请选择有效到期日期"));
    extendSubscriptionMutation.mutate({
      id: extendSubscriptionId,
      expiresAt: text ? parseDateInputValue(text)?.toISOString() || null : null,
    });
  };

  const handleCancelSubscription = () => {
    if (!cancelSubscriptionId) return;
    cancelSubscriptionMutation.mutate({ id: cancelSubscriptionId });
  };

  const hostNameById = (hostId: number) => allHosts?.find((h: any) => h.id === hostId)?.name || `#${hostId}`;
  const tunnelRouteText = (tunnel: any) => getTunnelRouteText(tunnel, allHosts);
  const billableHostIds = new Set((trafficBillingConfigs?.configs || []).filter((item: any) => item.resourceType === "host" && item.enabled && item.requiresPermission).map((item: any) => Number(item.resourceId)));
  const billableTunnelIds = new Set((trafficBillingConfigs?.configs || []).filter((item: any) => item.resourceType === "tunnel" && item.enabled && item.requiresPermission).map((item: any) => Number(item.resourceId)));
  const billableForwardGroupIds = new Set((trafficBillingConfigs?.configs || []).filter((item: any) => item.resourceType === "forward_group" && item.enabled && item.requiresPermission).map((item: any) => Number(item.resourceId)));
  const normalizeForwardGroupModeForAuth = (group: any | null | undefined) => {
    const mode = String(group?.groupMode || "failover");
    return mode === "port" || mode === "chain" || mode === "failover" ? mode : "other";
  };
  const forwardGroupAuthLabel = (group: any | null | undefined) => {
    const mode = normalizeForwardGroupModeForAuth(group);
    if (mode === "port") return translateText("端口转发");
    if (mode === "chain") return translateText("转发链");
    return translateText("转发组");
  };
  const authForwardGroups = (allForwardGroups || []).filter((group: any) => {
    const mode = normalizeForwardGroupModeForAuth(group);
    return mode === "port" || mode === "chain" || mode === "failover";
  });
  const portForwardGroups = authForwardGroups.filter((group: any) => normalizeForwardGroupModeForAuth(group) === "port");
  const chainAndFailoverGroups = authForwardGroups.filter((group: any) => normalizeForwardGroupModeForAuth(group) !== "port");
  const selectedAllowedPortForwards = portForwardGroups.filter((group: any) => allowedForwardGroupIds.includes(Number(group.id)));
  const availableAllowedPortForwards = portForwardGroups.filter((group: any) => !allowedForwardGroupIds.includes(Number(group.id)));
  const selectedAllowedChainAndFailoverGroups = chainAndFailoverGroups.filter((group: any) => allowedForwardGroupIds.includes(Number(group.id)));
  const availableAllowedChainAndFailoverGroups = chainAndFailoverGroups.filter((group: any) => !allowedForwardGroupIds.includes(Number(group.id)));
  const selectedAllowedHosts = (allHosts || []).filter((host: any) => allowedHostIds.includes(Number(host.id)));
  const availableAllowedHosts = (allHosts || []).filter((host: any) => !allowedHostIds.includes(Number(host.id)));
  const selectedAllowedTunnels = (allTunnels || []).filter((t: any) => allowedTunnelIds.includes(Number(t.id)));
  const availableAllowedTunnels = (allTunnels || []).filter((t: any) => !allowedTunnelIds.includes(Number(t.id)));
  const billableHosts = (allHosts || []).filter((h: any) => billableHostIds.has(Number(h.id)));
  const availableBillingHosts = billableHosts.filter((h: any) => !trafficBillingHostIds.includes(Number(h.id)));
  const selectedBillingHosts = billableHosts.filter((h: any) => trafficBillingHostIds.includes(Number(h.id)));
  const billableTunnels = (allTunnels || []).filter((t: any) => billableTunnelIds.has(Number(t.id)));
  const availableBillingTunnels = billableTunnels.filter((t: any) => !trafficBillingTunnelIds.includes(Number(t.id)));
  const selectedBillingTunnels = billableTunnels.filter((t: any) => trafficBillingTunnelIds.includes(Number(t.id)));
  const billableForwardGroups = authForwardGroups.filter((group: any) => billableForwardGroupIds.has(Number(group.id)));
  const availableBillingForwardGroups = billableForwardGroups.filter((group: any) => !trafficBillingForwardGroupIds.includes(Number(group.id)));
  const selectedBillingForwardGroups = billableForwardGroups.filter((group: any) => trafficBillingForwardGroupIds.includes(Number(group.id)));

  const renderAccountEnabledControl = (u: any, compact = false) => {
    const enabled = u.accountEnabled !== false;
    const isSelf = u.id === currentUser?.id;
    const title = isSelf
      ? translateText("不能停用当前登录账号")
      : translateText("{0}账号 {1}", [enabled ? translateText("停用") : translateText("启用"), formatUserDisplayLabel(u.username || "", u.displayRemark)]);
    return (
      <div
        className={
          compact
            ? "flex min-w-0 items-center justify-between gap-2 rounded-md border border-border/50 px-2 py-1.5"
            : "flex items-center justify-center"
        }
      >
        {compact && <span className="min-w-0 truncate text-xs text-muted-foreground">{translateText("账户")}</span>}
        <OptimisticSwitch
          checked={enabled}
          disabled={isSelf}
          onCheckedChangeAsync={(checked) => updateAccountEnabledMutation.mutateAsync({ userId: u.id, enabled: checked })}
          className="shrink-0"
          title={title}
          aria-label={title}
        />
      </div>
    );
  };

  const renderUserMoreMenu = (u: any, triggerClassName = "h-8 px-2") => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={triggerClassName} title={translateText("更多操作")}>
          <MoreHorizontal className="h-4 w-4" />
          <span className="text-xs">{translateText("更多")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem disabled={u.role === "admin" || u.accountEnabled === false || enterUserBackend.isPending} onSelect={() => enterBackend(u.id)}>
          <LogIn />
          <span>{translateText("进入后台")}</span>
        </DropdownMenuItem>
        {commerce && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => openRechargeDialog(u)}>
          <WalletCards />
          <span>{translateText("余额充值")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openSetBalanceDialog(u)}>
          <Pencil />
          <span>{translateText("修改余额")}</span>
        </DropdownMenuItem>
        </>}
        <DropdownMenuItem onSelect={() => openAccountDialog(u)}>
          <User />
          <span>{translateText("账户信息")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!u.emailVerified || !u.email} onSelect={() => openSendEmail(u)}>
          <Mail />
          <span>{translateText("发送邮件")}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => openResetTrafficDialog(u)}>
          <RotateCcw />
          <span>{translateText("重置流量统计")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!u.twoFactorEnabled} onSelect={() => openRemoveTwoFactorDialog(u)}>
          <ShieldOff />
          <span>{translateText("移除 2FA")}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={u.id === currentUser?.id}
          onSelect={() => confirmDeleteUser(u)}
          variant="destructive"
        >
          <Trash2 />
          <span>{translateText("删除用户")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">{translateText("用户管理")}</h1>
        </div>
        <div className="responsive-actions grid min-w-0 w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:gap-3">
          <Badge variant="outline" className="justify-center gap-1.5 px-3 py-1.5 text-xs">
            <ShieldCheck className="h-3 w-3 text-amber-400" />
            <AnimatedStatValue
              value={translateText("{0} 管理员", [adminCount])}
              loading={isLoading || !users}
              cacheKey="users.header.adminCount"
              fallbackValue={translateText("0 管理员")}
            />
          </Badge>
          <Badge variant="outline" className="justify-center gap-1.5 px-3 py-1.5 text-xs">
            <UsersIcon className="h-3 w-3 text-primary" />
            <AnimatedStatValue
              value={translateText("{0} 用户", [userPageQuery.data?.totalItems ?? 0])}
              loading={isLoading || !users}
              cacheKey="users.header.totalUsers"
              fallbackValue={translateText("0 用户")}
            />
          </Badge>
          <Button size="sm" className="col-span-2 sm:col-span-1" onClick={() => setShowCreateUser(true)}>
            <Plus className="h-4 w-4 mr-1" />{translateText("添加用户")}</Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <UserStatCard
          title={translateText("用户总数")}
          value={userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0}
          subtitle={translateText("{0} 个管理员", [adminCount])}
          icon={UsersIcon}
          loading={summaryLoading || isLoading}
          cacheKey="users.summary.totalUsers"
          fallbackValue={0}
        />
        <UserStatCard
          title={translateText("转发规则")}
          value={userSummary?.totalRules ?? 0}
          subtitle={translateText("{0} 条已启用", [userSummary?.activeRules ?? 0])}
          icon={ArrowRightLeft}
          loading={summaryLoading}
          cacheKey="users.summary.totalRules"
          fallbackValue={0}
        />
        <UserStatCard
          title={translateText("入向流量")}
          value={formatBytes(userSummary?.totalTrafficIn ?? 0)}
          subtitle={translateText("所有用户累计入向")}
          icon={ArrowDownToLine}
          loading={summaryLoading}
          cacheKey="users.summary.totalTrafficIn"
          fallbackValue="0 B"
          className="col-span-2 sm:col-span-1"
        />
        <UserStatCard
          title={translateText("出向流量")}
          value={formatBytes(userSummary?.totalTrafficOut ?? 0)}
          subtitle={translateText("所有用户累计出向")}
          icon={ArrowUpFromLine}
          loading={summaryLoading}
          cacheKey="users.summary.totalTrafficOut"
          fallbackValue="0 B"
          className="col-span-2 sm:col-span-1"
        />
      </div>

      <Tabs value={manageType} onValueChange={handleManageTypeChange} className="space-y-4">
        {commerce && <SlidingTabsList items={userManageTabItems} activeValue={manageType} onValueChange={handleManageTypeChange} ariaLabel={translateText("用户管理")} minItemWidthRem={10.5} />}

        <TabsContent value="accounts" className="space-y-4 data-[state=inactive]:hidden">

      {isLoading && (
        <DataSectionLoading className="sm:hidden" label={translateText("正在加载用户数据")} minHeight="min-h-[220px]" />
      )}

      <div className="flex flex-col gap-2 rounded-lg border border-border/40 bg-card/60 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={userSearch}
            onChange={(event) => {
              setUserSearch(event.target.value);
              userPageRequest.setPage(1);
            }}
            placeholder={translateText("搜索用户名 / 姓名 / 邮箱 / 备注 / ID")}
            aria-label={translateText("搜索用户")}
            className="h-9 pl-8 pr-8 text-sm"
          />
          {userSearch && (
            <button
              type="button"
              aria-label={translateText("清空搜索")}
              className="absolute right-2 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => {
                setUserSearch("");
                userPageRequest.setPage(1);
              }}
            >
              <XCircle className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {Number(userPageQuery.data?.totalItems || 0)} / {Number(userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0)} {translateText("个用户")}
        </span>
      </div>

      {!isLoading && users && users.length > 0 && (
        <AutoAnimateContainer className="space-y-3 sm:hidden">
          {pagedUsers.map((u: any) => {
            const limit = Number(u.trafficLimit) || 0;
            const used = Number(u.trafficUsed) || 0;
            const billingUsed = Number(u.trafficBillingUsed) || 0;
            const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
            const isExpired = u.expiresAt && new Date(u.expiresAt) <= new Date();
            const isOverLimit = limit > 0 && used >= limit;
            const speedLimit = Math.max(Number(u.gostRateLimitIn) || 0, Number(u.gostRateLimitOut) || 0);
            const usernameLabel = formatUserDisplayLabel(u.username || translateText("未命名"), u.displayRemark);

            return (
              <div key={u.id} className="rounded-lg border border-border/50 bg-card/70 p-3 shadow-sm">
                <div className="flex items-start gap-3">
                  <UserAvatar user={u} className="h-10 w-10 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="min-w-0 max-w-full truncate text-sm font-semibold" title={usernameLabel}>{usernameLabel}</p>
                      <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 px-1.5 text-[11px]">
                        {u.role === "admin" ? translateText("管理员") : translateText("普通用户")}
                      </Badge>
                      {u.id === currentUser?.id && (
                        <Badge variant="outline" className="h-5 px-1.5 text-[11px] text-primary">{translateText("当前")}</Badge>
                      )}
                      {u.accountEnabled === false && (
                        <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>
                      )}
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      #{u.id}
                    </p>
                  </div>
                </div>

                <div className="mt-3 grid gap-2">
                  <div className="rounded-md bg-muted/25 p-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="shrink-0 text-muted-foreground">{translateText("套餐/分配")}</span>
                      <span className="min-w-0 truncate text-right tabular-nums">
                        {formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}
                      </span>
                    </div>
                    {limit > 0 && (
                      <Progress value={pct} className={`mt-2 h-1.5 ${isOverLimit ? "[&>div]:bg-destructive" : ""}`} />
                    )}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {isOverLimit && <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("超额")}</Badge>}
                      {u.trafficAutoReset && (
                        <Badge variant="outline" className="h-5 px-1.5 text-[11px]">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</Badge>
                      )}
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/40 pt-2 text-xs">
                      <span className="shrink-0 text-muted-foreground">{translateText("按量计费")}</span>
                      <span className="min-w-0 truncate text-right font-medium tabular-nums">{formatBytes(billingUsed)}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    {commerce && <>
                    <div className="min-w-0 rounded-md bg-muted/25 p-2">
                      <p className="text-muted-foreground">{translateText("余额")}</p>
                      <p className="mt-1 truncate font-medium">{formatCurrencyCny(u.balanceCents)}</p>
                    </div>
                    </>}
                    <div className="min-w-0 rounded-md bg-muted/25 p-2">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-muted-foreground">{translateText("到期")}</p>
                        {isExpired && <Badge variant="destructive" className="h-5 shrink-0 px-1.5 text-[11px]">{translateText("已到期")}</Badge>}
                      </div>
                      <p className={`mt-1 truncate font-medium ${isExpired ? "text-destructive" : ""}`}>
                        {u.expiresAt ? new Date(u.expiresAt).toLocaleDateString(getFormatLocale()) : translateText("不限")}
                      </p>
                    </div>
                    {messaging && <div className="min-w-0 rounded-md bg-muted/25 p-2">
                      <p className="text-muted-foreground">Telegram</p>
                      <p className="mt-1 truncate font-medium">
                        {u.telegramId ? (u.telegramUsername ? `@${u.telegramUsername}` : u.telegramFirstName || u.telegramId) : translateText("未绑定")}
                      </p>
                    </div>}
                    <div className="min-w-0 rounded-md bg-muted/25 p-2">
                      <p className="text-muted-foreground">{translateText("邮箱")}</p>
                      <p className="mt-1 truncate font-medium">{u.emailVerified ? translateText("已验证") : u.email ? translateText("未验证") : translateText("未填写")}</p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <span>{translateText("规则: ")}{u.maxRules ? translateText("{0} 条", [u.maxRules]) : translateText("不限")}</span>
                    <span>{translateText("端口: ")}{u.maxPorts ? translateText("{0} 个", [u.maxPorts]) : translateText("不限")}</span>
                    <span>{translateText("连接: ")}{u.maxConnections ? `${u.maxConnections}` : translateText("不限")}</span>
                    <span>{translateText("IP: ")}{u.maxIPs ? `${u.maxIPs}` : translateText("不限")}</span>
                    {speedLimit > 0 && <span className="col-span-2">{translateText("转发限速: ")}{formatForwardRateLimit(u.gostRateLimitIn, u.gostRateLimitOut)}</span>}
                  </div>

                  <div className="grid gap-2">
                    <div className="flex h-9 items-center justify-between rounded-md border border-border/50 px-2">
                      <span className="text-xs text-muted-foreground">{translateText("转发")}</span>
                      <OptimisticSwitch
                        checked={u.role === "admin" || !!u.canAddRules}
                        disabled={u.role === "admin"}
                        onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 pt-1">
                    {renderAccountEnabledControl(u, true)}
                    <Button variant="outline" size="sm" className="h-9 px-2 text-xs" onClick={() => openTrafficSettings(u)}>
                      <Pencil className="mr-1 h-3.5 w-3.5" />{translateText("编辑")}</Button>
                    {renderUserMoreMenu(u, "h-9 justify-center gap-1 rounded-md border border-border/50 px-2 text-xs")}
                  </div>
                </div>
              </div>
            );
          })}
        </AutoAnimateContainer>
      )}

      {!isLoading && (!users || users.length === 0) && (
        <div className="flex flex-col items-center justify-center rounded-lg border border-border/50 bg-card/60 py-16 text-muted-foreground sm:hidden">
          <div className="h-14 w-14 rounded-2xl bg-muted/30 flex items-center justify-center mb-4">
            <UsersIcon className="h-7 w-7 opacity-40" />
          </div>
          <p className="text-base font-medium">{userSearch.trim() ? translateText("没有匹配用户") : translateText("暂无其他用户")}</p>
          <p className="mt-1 text-sm text-muted-foreground/80">{userSearch.trim() ? translateText("请调整搜索条件") : translateText("点击添加用户创建账号")}</p>
        </div>
      )}

      <Card className="glass-panel hidden overflow-hidden sm:block">
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4">
              <DataSectionLoading label={translateText("正在加载用户数据")} />
            </div>
          ) : users && users.length > 0 ? (
            <div className="overflow-x-auto">
              <Table className="min-w-[720px] sm:min-w-[860px] md:min-w-[1120px] lg:min-w-[1380px] xl:min-w-[1520px]">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-[60px] whitespace-nowrap">ID</TableHead>
                    <TableHead className="w-[260px] whitespace-nowrap">{translateText("用户")}</TableHead>
                    <TableHead className="w-[210px] whitespace-nowrap">{translateText("流量使用")}</TableHead>
                    {messaging && <TableHead className="hidden w-[140px] whitespace-nowrap xl:table-cell">Telegram</TableHead>}
                    {commerce && <>
                    <TableHead className="hidden w-[120px] whitespace-nowrap md:table-cell">{translateText("余额")}</TableHead>
                    </>}
                    <TableHead className="hidden w-[140px] whitespace-nowrap md:table-cell">{translateText("到期时间")}</TableHead>
                    <TableHead className="hidden w-[160px] whitespace-nowrap text-center lg:table-cell">{translateText("转发总开关")}</TableHead>
                    <TableHead className="hidden w-[240px] whitespace-nowrap lg:table-cell">{translateText("规则限制")}</TableHead>
                    <TableHead className="w-[150px] whitespace-nowrap text-center">{translateText("账户状态")}</TableHead>
                    <TableHead className="w-[190px] whitespace-nowrap text-right">{translateText("操作")}</TableHead>
                  </TableRow>
                </TableHeader>
                <AutoAnimateContainer as={TableBody}>
                  {pagedUsers.map((u: any) => {
                    const limit = Number(u.trafficLimit) || 0;
                    const used = Number(u.trafficUsed) || 0;
                    const billingUsed = Number(u.trafficBillingUsed) || 0;
                    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
                    const isExpired = u.expiresAt && new Date(u.expiresAt) <= new Date();
                    const isOverLimit = limit > 0 && used >= limit;
                    const usernameLabel = formatUserDisplayLabel(u.username || translateText("未命名"), u.displayRemark);

                    return (
                      <TableRow key={u.id}>
                        <TableCell>
                          <span className="text-xs text-muted-foreground font-mono">#{u.id}</span>
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="flex items-center gap-2.5">
                            <UserAvatar user={u} className="h-8 w-8 shrink-0" />
                            <div className="min-w-0 py-0.5">
                              <p className="truncate text-sm font-medium leading-5" title={usernameLabel}>{usernameLabel}</p>
                              <div className="mt-1.5 flex min-w-0 items-center gap-1 whitespace-nowrap">
                                <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 w-fit shrink-0 px-1.5 text-[11px] leading-4">
                                  {u.role === "admin" ? translateText("管理员") : translateText("普通用户")}
                                </Badge>
                                {u.accountEnabled === false && (
                                  <Badge variant="destructive" className="h-5 w-fit shrink-0 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>
                                )}
                                {u.id === currentUser?.id && (
                                  <span className="shrink-0 text-[11px] font-medium leading-4 text-primary">{translateText("当前登录")}</span>
                                )}
                              </div>
                              {u.role !== "admin" && (
                                <div className="mt-2 flex w-fit items-center gap-2 rounded-md border border-border/50 bg-muted/20 px-2 py-1 lg:hidden">
                                  <OptimisticSwitch
                                    checked={!!u.canAddRules}
                                    onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })}
                                    className="shrink-0"
                                  />
                                  <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
                                    {u.canAddRules ? translateText("转发启用") : translateText("转发停用")}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="min-w-[190px] space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="shrink-0 text-[11px] text-muted-foreground">{translateText("套餐/分配")}</span>
                              <div className="flex min-w-0 items-center justify-end gap-1">
                                {isOverLimit && (
                                  <Badge variant="destructive" className="h-3.5 shrink-0 px-1 py-0 text-[11px]">{translateText("超额")}</Badge>
                                )}
                                <span className="truncate text-xs tabular-nums">
                                  {formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}
                                </span>
                              </div>
                            </div>
                            {limit > 0 && (
                              <Progress
                                value={pct}
                                className={`h-1 ${isOverLimit ? "[&>div]:bg-destructive" : ""}`}
                              />
                            )}
                            <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-1.5">
                              <span className="shrink-0 text-[11px] text-muted-foreground">{translateText("按量计费")}</span>
                              <span className="truncate text-xs font-medium tabular-nums">{formatBytes(billingUsed)}</span>
                            </div>
                          </div>
                        </TableCell>
                        {messaging && <TableCell className="hidden xl:table-cell">
                          {u.telegramId ? (
                            <div className="flex items-center gap-2">
                              <Send className="h-3.5 w-3.5 text-primary" />
                              <div className="min-w-0">
                                <p className="truncate text-xs font-medium">
                                  {u.telegramUsername ? `@${u.telegramUsername}` : u.telegramFirstName || u.telegramId}
                                </p>
                                <p className="text-[11px] text-muted-foreground">
                                  {u.telegramLinkedAt ? new Date(u.telegramLinkedAt).toLocaleDateString(getFormatLocale()) : translateText("已绑定")}
                                </p>
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">{translateText("未绑定")}</span>
                          )}
                        </TableCell>}
                        {commerce && <>
                        <TableCell className="hidden md:table-cell">
                          <span className="text-sm font-medium">
                            {formatCurrencyCny(u.balanceCents)}
                          </span>
                        </TableCell>
                        </>}
                        <TableCell className="hidden md:table-cell">
                          <div className="flex min-w-[120px] flex-col items-start gap-1">
                            {u.expiresAt ? (
                              <>
                                <div className="flex items-center gap-1.5 whitespace-nowrap">
                                  <CalendarClock className="h-3 w-3 text-muted-foreground" />
                                  <span className={`text-xs ${isExpired ? "text-destructive" : "text-muted-foreground"}`}>
                                    {new Date(u.expiresAt).toLocaleDateString(getFormatLocale())}
                                  </span>
                                </div>
                                {isExpired && (
                                  <Badge variant="destructive" className="h-4 px-1.5 py-0 text-[11px]">{translateText("已到期")}</Badge>
                                )}
                              </>
                            ) : (
                              <span className="text-xs text-muted-foreground">{translateText("不限")}</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="hidden min-w-[160px] text-center lg:table-cell">
                          <div className="mx-auto flex w-fit min-w-[140px] flex-col items-center gap-1">
                            <div className="flex items-center justify-center gap-2 whitespace-nowrap">
                              <OptimisticSwitch
                                checked={u.role === "admin" || !!u.canAddRules}
                                disabled={u.role === "admin"}
                                onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })}
                                className="shrink-0"
                              />
                              {u.canAddRules || u.role === "admin" ? (
                                <Badge variant="outline" className="h-5 w-fit shrink-0 whitespace-nowrap border-chart-2/30 px-2 py-0 text-[11px] text-chart-2">{translateText("转发启用")}</Badge>
                              ) : (
                                <Badge variant="outline" className="h-5 w-fit shrink-0 whitespace-nowrap border-muted-foreground/30 px-2 py-0 text-[11px] text-muted-foreground">{translateText("转发停用")}</Badge>
                              )}
                            </div>
                            {u.trafficAutoReset && (
                              <span className="whitespace-nowrap text-center text-[11px] text-muted-foreground">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="hidden min-w-[240px] lg:table-cell">
                          <div className="flex min-w-[220px] flex-wrap items-center gap-1.5 text-[11px] leading-none text-muted-foreground">
                            <span className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-border/50 bg-muted/20 px-2">{translateText("规则 ")}{u.maxRules ? translateText("{0} 条", [u.maxRules]) : translateText("不限")}</span>
                            <span className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-border/50 bg-muted/20 px-2">{translateText("端口 ")}{u.maxPorts ? translateText("{0} 个", [u.maxPorts]) : translateText("不限")}</span>
                            <span className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-border/50 bg-muted/20 px-2">{translateText("连接 ")}{u.maxConnections ? `${u.maxConnections}` : translateText("不限")}</span>
                            <span className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-border/50 bg-muted/20 px-2">{translateText("IP ")}{u.maxIPs ? `${u.maxIPs}` : translateText("不限")}</span>
                            {(Number(u.gostRateLimitIn) > 0 || Number(u.gostRateLimitOut) > 0) && (
                              <span className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-border/50 bg-muted/20 px-2">{translateText("转发限速 ")}{formatForwardRateLimit(u.gostRateLimitIn, u.gostRateLimitOut)}</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-center">
                          <div className="flex justify-center">
                            {renderAccountEnabledControl(u)}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1 px-2 text-xs"
                              title={translateText("流量与权限")}
                              onClick={() => openTrafficSettings(u)}
                            >
                              <Pencil className="h-3.5 w-3.5" />{translateText("编辑")}</Button>
                            {renderUserMoreMenu(u, "h-8 gap-1 rounded-md border border-border/50 px-2 text-xs")}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </AutoAnimateContainer>
              </Table>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
              <div className="h-16 w-16 rounded-2xl bg-muted/30 flex items-center justify-center mb-4">
                <UsersIcon className="h-8 w-8 opacity-40" />
              </div>
              <p className="text-lg font-medium">{userSearch.trim() ? translateText("没有匹配用户") : translateText("暂无其他用户")}</p>
              <p className="text-sm mt-1 text-muted-foreground/80">{userSearch.trim() ? translateText("请调整搜索条件") : translateText("点击\"添加用户\"按钮创建新用户")}</p>
            </div>
          )}
        </CardContent>
      </Card>
      {!isLoading && users && users.length > 0 && (
        <PersistentPagination pagination={userPagination} itemName={translateText("个用户")} />
      )}
        </TabsContent>

        <TabsContent value="subscriptions" className="space-y-4 data-[state=inactive]:hidden">
          <SubscriptionStatusTabs showExhausted value={subscriptionStatus} onChange={(next) => {
            setSubscriptionStatus(next);
            subscriptionPageRequest.setPage(1);
          }}>
          {subscriptionsLoading ? (
            <DataSectionLoading label={translateText("正在加载订阅数据")} minHeight="min-h-[240px]" />
          ) : visibleSubscriptions.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-lg border border-border/50 bg-card/60 py-16 text-muted-foreground">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-muted/30">
                <Package className="h-7 w-7 opacity-40" />
              </div>
              <p className="text-base font-medium">{translateText(subscriptionStatus === "exhausted" ? "暂无流量用尽的用户" : subscriptionStatus === "active" ? "暂无有效订阅" : "暂无过期订阅")}</p>
            </div>
          ) : (
            <>
              <AutoAnimateContainer className="standard-card-grid gap-3">
                {pagedSubscriptions.map((sub: any) => {
                  const active = isSubscriptionActive(sub);
                  const trafficLimit = Number(sub.trafficLimit || 0);
                  const purchasedAddonBytes = Number(sub.purchasedTrafficAddonBytes || 0);
                  const grantedAddonBytes = Number(sub.grantedTrafficAddonBytes || 0);
                  const canAddAddon = active && trafficLimit > 0;
                  const canChangeExpiry = sub.status !== "cancelled";
                  const account = sub.email?.trim() || sub.username?.trim() || `#${sub.userId}`;
                  const label = translateText("用户：{0}", [account]);
                  return (
                    <Card key={sub.id} className="border-border/40 bg-card/60">
                      <CardContent className="space-y-3 p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="[overflow-wrap:anywhere] text-sm font-semibold" title={label}>{label}</p>
                            <p className="mt-1 truncate text-xs text-muted-foreground">{translateText("套餐：{0}", [sub.planName || translateText("套餐 #{0}", [sub.planId])])}</p>
                          </div>
                          <Badge variant={subscriptionStatus === "exhausted" ? "destructive" : active ? "default" : "secondary"} className="shrink-0 text-[11px]">
                            {subscriptionStatusLabel(subscriptionStatus)}
                          </Badge>
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground">{translateText("来源")}</p>
                            <p className="mt-1 truncate font-medium">{subscriptionSourceLabel(sub.source)}</p>
                          </div>
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground">{translateText("端口段")}</p>
                            <p className="mt-1 truncate font-medium tabular-nums">
                              {subscriptionPortRangeText(sub)}
                            </p>
                          </div>
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground">{translateText("套餐额度")}</p>
                            <p className="mt-1 break-words font-medium">{trafficLimit > 0 ? formatBytes(trafficLimit) : translateText("不限")}</p>
                          </div>
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground" title={translateText("当前用户的已用流量，多个套餐共用统计。")}>{translateText("用户已用流量")}</p>
                            <p className="mt-1 break-words font-medium tabular-nums">{formatBytes(sub.userTrafficUsed)}{subscriptionStatus === "exhausted" && ` / ${formatBytes(sub.userTrafficLimit)}`}</p>
                          </div>
                          {purchasedAddonBytes > 0 && (
                            <div className={`min-w-0 rounded-md bg-muted/25 p-2 ${grantedAddonBytes > 0 ? "" : "col-span-2"}`}>
                              <p className="text-muted-foreground">{translateText("已购附加流量")}</p>
                              <p className="mt-1 break-words font-medium">{formatBytes(purchasedAddonBytes)}</p>
                            </div>
                          )}
                          {grantedAddonBytes > 0 && (
                            <div className={`min-w-0 rounded-md bg-muted/25 p-2 ${purchasedAddonBytes > 0 ? "" : "col-span-2"}`}>
                              <p className="text-muted-foreground">{translateText("管理员加赠")}</p>
                              <p className="mt-1 break-words font-medium">{formatBytes(grantedAddonBytes)}</p>
                            </div>
                          )}
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground">{translateText("到期")}</p>
                            <p className={`mt-1 truncate font-medium ${sub.expiresAt && !active ? "text-destructive" : ""}`}>{dateText(sub.expiresAt)}</p>
                          </div>
                          <div className="min-w-0 rounded-md bg-muted/25 p-2">
                            <p className="text-muted-foreground">{translateText("流量周期")}</p>
                            <p className="mt-1 truncate font-medium">{billingDateTimeText(sub.nextTrafficResetAt)}</p>
                          </div>
                        </div>

                        {sub.source === "admin" && sub.status !== "cancelled" && (
                          <div className="flex items-center justify-between gap-3 rounded-md border border-border/50 px-3 py-2">
                            <div className="min-w-0">
                              <p className="text-xs font-medium">{translateText("允许用户自行续费")}</p>
                              <p className="mt-0.5 text-[11px] text-muted-foreground">{translateText(Number(sub.planAcceptsSubscriberRenewal) === 1
                                ? "此套餐允许已有订阅用户通过商店续费。打开此开关后，关闭商店时也可从订阅页续费。"
                                : "续费按订阅设置或当前套餐价格支付")}</p>
                            </div>
                            <Switch
                              className="shrink-0"
                              checked={sub.allowSelfRenew === true || Number(sub.allowSelfRenew) === 1}
                              disabled={setSubscriptionSelfRenewalMutation.isPending}
                              onCheckedChange={(allowSelfRenew) => setSubscriptionSelfRenewalMutation.mutate({ id: Number(sub.id), allowSelfRenew })}
                            />
                          </div>
                        )}

                        <div className="flex flex-wrap gap-2 pt-1">
                          {canChangeExpiry && <Button type="button" variant="outline" size="sm" className="h-8 flex-1 px-2 text-xs sm:flex-none"
                            onClick={() => setEditingSubscription(sub)}>{translateText("编辑订阅")}</Button>}
                          {active && <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 flex-1 px-2 text-xs sm:flex-none"
                            onClick={() => openAddonDialog(sub)}
                            disabled={!canAddAddon || adminAddTrafficAddonMutation.isPending}
                          >{translateText("加赠流量")}</Button>}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 flex-1 px-2 text-xs sm:flex-none"
                            onClick={() => openExtendDialog(sub)}
                            disabled={!canChangeExpiry || extendSubscriptionMutation.isPending}
                          >{translateText(active ? "更改到期" : "续期")}</Button>
                          {active ? <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 flex-1 px-2 text-xs text-destructive hover:text-destructive sm:flex-none"
                            disabled={!active || cancelSubscriptionMutation.isPending}
                            onClick={() => openCancelSubscriptionDialog(sub)}
                          >{translateText("取消")}</Button> : <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 flex-1 px-2 text-xs text-destructive hover:text-destructive sm:flex-none"
                            disabled={deleteExpiredSubscription.isPending}
                            onClick={() => { void confirmDeleteExpiredSubscription(sub); }}
                          >{translateText("删除")}</Button>}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </AutoAnimateContainer>
              <PersistentPagination pagination={subscriptionPagination} itemName={translateText("条订阅")} />
            </>
          )}
          </SubscriptionStatusTabs>
        </TabsContent>
      </Tabs>

      {/* Create User Dialog */}
      <Dialog open={showCreateUser} onOpenChange={setShowCreateUser}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("添加用户")}</DialogTitle>
          <DialogDescription>{translateText("创建系统用户。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="create-username">{translateText("用户名")}</Label>
              <Input
                id="create-username"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder={translateText("请输入用户名")}
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-password">{translateText("密码")}</Label>
              <Input
                id="create-password"
                type="password"
                value={newUserPassword}
                onChange={(e) => setNewUserPassword(e.target.value)}
                placeholder={translateText("请输入密码（至少6个字符）")}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-name">{translateText("显示名称（可选）")}</Label>
              <Input
                id="create-name"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                placeholder={translateText("请输入显示名称")}
                maxLength={24}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("转发总开关")}</Label>
              <div className="flex items-center justify-between rounded-lg border border-border/40 p-3">
                <div className="min-w-0 pr-3">
                  <p className="text-xs text-muted-foreground">{translateText("关闭后不能创建或启用规则。")}</p>
                </div>
                <Switch
                  checked={newCanAddRules}
                  onCheckedChange={setNewCanAddRules}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreateUser(false)}>{translateText("取消")}</Button>
            <Button onClick={handleCreateUser} disabled={createUserMutation.isPending}>
              {createUserMutation.isPending ? translateText("创建中...") : translateText("创建用户")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Account Dialog */}
      <Dialog open={showResetPassword} onOpenChange={setShowResetPassword}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("账户信息")}</DialogTitle>
          <DialogDescription>{translateText("修改 \"")}{resetUserName}{translateText("\" 的账号信息。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="reset-username">{translateText("账号")}</Label>
              <Input
                id="reset-username"
                value={resetUsernameInput}
                onChange={(e) => setResetUsernameInput(e.target.value)}
                placeholder={translateText("请输入账号")}
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-display-name">{translateText("显示名称")}</Label>
              <Input
                id="reset-display-name"
                value={resetDisplayNameInput}
                onChange={(e) => setResetDisplayNameInput(e.target.value)}
                placeholder={translateText("请输入显示名称")}
                maxLength={24}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-password">{translateText("新密码")}</Label>
              <Input
                id="reset-password"
                type="password"
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                placeholder={translateText("留空不修改密码")}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("用户头像")}</Label>
              <AvatarPicker
                value={resetAvatarInput}
                onChange={setResetAvatarInput}
                fallback={resetUserId || resetUsernameInput}
                disabled={resetPasswordMutation.isPending}
                onError={(message) => toast.error(message)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowResetPassword(false)}>{translateText("取消")}</Button>
            <Button onClick={handleResetPassword} disabled={resetPasswordMutation.isPending}>
              {resetPasswordMutation.isPending ? translateText("保存中...") : translateText("保存")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reset Traffic Dialog */}
      <Dialog open={showResetTraffic} onOpenChange={setShowResetTraffic}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("重置流量统计")}</DialogTitle>
          <DialogDescription>{translateText("确认重置 \"")}{resetTrafficUserName}{translateText("\" 的套餐/分配流量和按量计费流量统计？已产生的扣费记录不会撤销。")}</DialogDescription>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowResetTraffic(false)}
              disabled={resetTrafficMutation.isPending}
            >{translateText("取消")}</Button>
            <Button onClick={handleResetTraffic} disabled={resetTrafficMutation.isPending}>
              {resetTrafficMutation.isPending ? translateText("重置中...") : translateText("确认重置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showRemoveTwoFactor} onOpenChange={setShowRemoveTwoFactor}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("移除双因素认证")}</DialogTitle>
          <DialogDescription>{translateText("确认移除 \"")}{removeTwoFactorUserName}{translateText("\" 已绑定的 2FA？移除后该用户下次登录不再需要双因素验证码。")}</DialogDescription>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowRemoveTwoFactor(false)}
              disabled={removeTwoFactorMutation.isPending}
            >{translateText("取消")}</Button>
            <Button
              variant="destructive"
              onClick={handleRemoveTwoFactor}
              disabled={removeTwoFactorMutation.isPending}
            >
              {removeTwoFactorMutation.isPending ? translateText("移除中...") : translateText("确认移除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showDeleteUser} onOpenChange={setShowDeleteUser}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("删除用户")}</DialogTitle>
          <DialogDescription>{translateText("确认删除用户 \"")}{deleteUserName}{translateText("\"？该操作会同时移除转发规则、订阅、权限和关联记录，且不可撤销。")}</DialogDescription>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowDeleteUser(false)}
              disabled={deleteMutation.isPending}
            >{translateText("取消")}</Button>
            <Button variant="destructive" onClick={handleDeleteUser} disabled={deleteMutation.isPending}>
              {deleteMutation.isPending ? translateText("删除中...") : translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showRecharge} onOpenChange={setShowRecharge}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("余额充值")}</DialogTitle>
          <DialogDescription>{translateText("给 \"")}{rechargeUserName}{translateText("\" 增加余额。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{translateText("充值金额")}</Label>
              <Input
                type="number"
                min={0.01}
                step="0.01"
                value={rechargeAmount}
                onChange={(e) => setRechargeAmount(e.target.value)}
                placeholder={translateText("例如：50")}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowRecharge(false)}>{translateText("取消")}</Button>
            <Button onClick={handleRecharge} disabled={adminRechargeMutation.isPending}>
              {adminRechargeMutation.isPending ? translateText("充值中...") : translateText("确认充值")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showSetBalance} onOpenChange={setShowSetBalance}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("修改余额")}</DialogTitle>
          <DialogDescription>{translateText("直接设置 \"")}{setBalanceUserName}{translateText("\" 的当前余额。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{translateText("当前余额")}</Label>
              <Input
                type="number"
                min={0}
                step="0.01"
                value={setBalanceAmount}
                onChange={(e) => setSetBalanceAmount(e.target.value)}
                placeholder={translateText("例如：50")}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSetBalance(false)} disabled={adminSetBalanceMutation.isPending}>{translateText("取消")}</Button>
            <Button onClick={handleSetBalance} disabled={adminSetBalanceMutation.isPending}>
              {adminSetBalanceMutation.isPending ? translateText("修改中...") : translateText("确认修改")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showSendEmail} onOpenChange={setShowSendEmail}>
        <DialogContent className="sm:max-w-lg">
          <DialogTitle>{translateText("发送邮件")}</DialogTitle>
          <DialogDescription>{translateText("发送给用户 \"")}{emailUserName}{translateText("\" 的已验证邮箱：")}{emailTo}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{translateText("邮件标题")}</Label>
              <Input
                value={emailSubject}
                maxLength={120}
                onChange={(e) => setEmailSubject(e.target.value)}
                placeholder={translateText("请输入邮件标题")}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("邮件内容")}</Label>
              <textarea
                value={emailContent}
                maxLength={4000}
                onChange={(e) => setEmailContent(e.target.value)}
                placeholder={translateText("请输入邮件内容")}
                className="flex min-h-40 w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/25"
              />
              <p className="text-right text-xs text-muted-foreground">{emailContent.length}/4000</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSendEmail(false)}>{translateText("取消")}</Button>
            <Button onClick={handleSendEmail} disabled={sendEmailMutation.isPending}>
              {sendEmailMutation.isPending ? translateText("发送中...") : translateText("发送邮件")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showAddonDialog} onOpenChange={setShowAddonDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("加赠本周期流量")}</DialogTitle>
          <DialogDescription>{translateText("给 \"")}{addonUserName}{translateText("\" 的 ")}{addonSubscriptionLabel || translateText("当前套餐")}{translateText(" 增加仅本周期有效的流量。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{translateText("加赠流量")}</Label>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="0.01"
                  value={addonTrafficGB}
                  onChange={(e) => setAddonTrafficGB(e.target.value)}
                  placeholder={translateText("例如：50")}
                />
                <span className="shrink-0 text-sm text-muted-foreground">GB</span>
              </div>
              <p className="text-xs text-muted-foreground">{translateText("附加流量会在当前套餐流量周期结束或订阅到期时自动失效。")}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAddonDialog(false)}>{translateText("取消")}</Button>
            <Button onClick={handleAdminAddTrafficAddon} disabled={adminAddTrafficAddonMutation.isPending}>
              {adminAddTrafficAddonMutation.isPending ? translateText("加赠中...") : translateText("确认加赠")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {editingSubscription && <SubscriptionTermsDialog key={editingSubscription.id} subscription={editingSubscription}
        pending={updateSubscriptionTerms.isPending} onClose={() => setEditingSubscription(null)} onSave={changes => updateSubscriptionTerms.mutate(changes)} />}

      <Dialog open={showExtendDialog} onOpenChange={setShowExtendDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("更改到期时间")}</DialogTitle>
          <DialogDescription>{translateText("给 \"")}{extendSubscriptionLabel}{translateText("\" 设置订阅到期时间。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{translateText("到期日期")}</Label>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                <DatePickerInput
                  value={extendExpiresAtInput}
                  onChange={setExtendExpiresAtInput}
                  placeholder={translateText("永久有效")}
                />
                <Button type="button" variant="outline" className="h-8 px-3" onClick={() => setExtendExpiresAtInput("")}>{translateText("永久有效")}</Button>
              </div>
              <p className="text-xs text-muted-foreground">{translateText("留空表示永久有效。")}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowExtendDialog(false)}>{translateText("取消")}</Button>
            <Button onClick={handleExtendSubscription} disabled={extendSubscriptionMutation.isPending}>
              {extendSubscriptionMutation.isPending ? translateText("保存中...") : translateText("保存")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={showCancelSubscriptionDialog}
        onOpenChange={(open) => {
          if (cancelSubscriptionMutation.isPending) return;
          setShowCancelSubscriptionDialog(open);
          if (!open) {
            setCancelSubscriptionId(null);
            setCancelSubscriptionLabel("");
            setCancelSubscriptionPlanLabel("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("取消订阅")}</DialogTitle>
          <DialogDescription>{translateText("确认取消 \"")}{cancelSubscriptionLabel}{translateText("\" 的 ")}{cancelSubscriptionPlanLabel || translateText("当前套餐")}{translateText(" 订阅？")}</DialogDescription>
          <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-muted-foreground">{translateText("取消后该订阅会立即停止生效，关联的本周期附加流量也会失效。用户账户和历史记录不会被删除。")}</div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowCancelSubscriptionDialog(false)}
              disabled={cancelSubscriptionMutation.isPending}
            >{translateText("取消")}</Button>
            <Button
              variant="destructive"
              onClick={handleCancelSubscription}
              disabled={!cancelSubscriptionId || cancelSubscriptionMutation.isPending}
            >
              {cancelSubscriptionMutation.isPending ? translateText("取消中...") : translateText("确认取消")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Traffic & Permission Settings Dialog */}
      <Dialog open={showTrafficSettings} onOpenChange={open => { if (!savingTrafficSettings) setShowTrafficSettings(open); }}>
        <DialogContent className="sm:max-w-lg max-h-[90svh] flex flex-col">
          <DialogHeader>
            <DialogTitle>{translateText("流量与权限设置")}</DialogTitle>
            <DialogDescription>{translateText("设置 \"")}{trafficUserName}{translateText("\" 的管理员额外配额和权限；套餐权益在订阅管理中单独体现。")}</DialogDescription>
          </DialogHeader>
          <Tabs defaultValue="permission" className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 min-w-0 overflow-x-auto pb-1">
              <TabsList className="w-max min-w-full flex-nowrap [&>[role=tab]]:shrink-0 [&>[role=tab]]:whitespace-nowrap">
                <TabsTrigger value="permission" className="gap-1.5">
                  <Shield className="h-3.5 w-3.5" />
                  <span>{translateText("权限")}</span>
                </TabsTrigger>
                <TabsTrigger value="traffic" className="gap-1.5">
                  <Database className="h-3.5 w-3.5" />
                  <span>{translateText("流量")}</span>
                </TabsTrigger>
                <TabsTrigger value="hosts" className="gap-1.5">
                  <Server className="h-3.5 w-3.5" />
                  <span>{translateText("授权")}</span>
                </TabsTrigger>
              </TabsList>
            </div>

            {/* 权限标签页 */}
            <TabsContent value="permission" className="flex-1 min-h-0 overflow-y-auto pr-1 mt-3 space-y-3 data-[state=inactive]:hidden">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <Label>{translateText("用户备注")}</Label>
                    <span className="text-xs text-muted-foreground">{trafficDisplayRemark.trim().length}/24</span>
                  </div>
                  <Input
                    value={trafficDisplayRemark}
                    maxLength={24}
                    onChange={(e) => setTrafficDisplayRemark(e.target.value.slice(0, 24))}
                    placeholder={translateText("可选，留空则不显示")}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大规则数")}</Label>
                  <Input
                    type="number"
                    value={maxRules || ""}
                    onChange={(e) => setMaxRules(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("0 或留空表示不限制")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大端口数")}</Label>
                  <Input
                    type="number"
                    value={maxPorts || ""}
                    onChange={(e) => setMaxPorts(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("0 或留空表示不限制")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大连接数")}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={maxConnections || ""}
                    onChange={(e) => setMaxConnections(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("按主机或隧道聚合。")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("IP 限制")}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={maxIPs || ""}
                    onChange={(e) => setMaxIPs(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("同时在线来源 IP 数，0 为不限；同用户、同入口主机的规则共享。")}</p>
                  <HelpDetails title={translateText("限制范围")}><p>{translateText("持续至少 5 秒且双向累计流量达到 512 字节后计入，短时扫描不占名额。")}</p><p>{translateText("TCP/UDP 共用 IP 名额，IPv4/IPv6 分别计数；UDP 无流量约 30 秒释放，TCP 断开后约 10 秒释放。需要新版 Agent 及防火墙、连接跟踪权限。")}</p></HelpDetails>
                </div>
              </div>
              <Separator />
              <div className="space-y-2">
                <Label className="text-sm font-medium">{translateText("允许使用的转发方式")}</Label>
                <p className="text-xs text-muted-foreground">{translateText("全部关闭则禁止转发。")}</p>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(132px,1fr))] gap-2">
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">iptables</span>
                    <Switch className="shrink-0" checked={allowIptables} onCheckedChange={setAllowIptables} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">nftables</span>
                    <Switch className="shrink-0" checked={allowNftables} onCheckedChange={setAllowNftables} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">realm</span>
                    <Switch className="shrink-0" checked={allowRealm} onCheckedChange={setAllowRealm} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">socat</span>
                    <Switch className="shrink-0" checked={allowSocat} onCheckedChange={setAllowSocat} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">gost</span>
                    <Switch className="shrink-0" checked={allowGost} onCheckedChange={setAllowGost} />
                  </div>
                </div>
              </div>
            </TabsContent>

            {/* 流量标签页 */}
            <TabsContent value="traffic" className="flex-1 min-h-0 overflow-y-auto pr-1 mt-3 space-y-4 data-[state=inactive]:hidden">
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm">
                  <Database className="h-3.5 w-3.5" />{translateText("流量限额")}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="0.01"
                    value={trafficLimitInput}
                    onChange={(e) => setTrafficLimitInput(e.target.value)}
                    placeholder="0"
                    className="flex-1"
                  />
                  <span className="text-sm text-muted-foreground select-none">GB</span>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("单位 GB，0 表示不限。")}</p>
              </div>

              <Separator />

              <div className="space-y-3 rounded-lg border border-border/50 bg-muted/20 p-3">
                <div className="space-y-1">
                  <Label className="flex items-center gap-1.5 text-sm">
                    <Gauge className="h-3.5 w-3.5" />{translateText("转发限速")}</Label>
                  <p className="text-xs text-muted-foreground">{translateText("对普通端口转发和隧道入口的上下行同时生效。")}</p>
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">{translateText("最大速度")}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={1000000}
                      step="1"
                      value={gostRateLimitInInput}
                      onChange={(e) => {
                        setGostRateLimitInInput(e.target.value);
                        setGostRateLimitOutInput(e.target.value);
                      }}
                      placeholder="0"
                    />
                    <span translate="no" className="notranslate text-xs text-muted-foreground select-none whitespace-nowrap">Mbps</span>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("填 0 表示不限速。保存后会同时限制入站和出站，Agent 刷新转发配置时生效。")}</p>
              </div>

              <Separator />

              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm">
                  <CalendarClock className="h-3.5 w-3.5" />{translateText("到期日期")}</Label>
                <DatePickerInput
                  value={expiresAtInput}
                  onChange={setExpiresAtInput}
                  placeholder={translateText("永久有效")}
                />
                <p className="text-xs text-muted-foreground">{translateText("留空表示永久有效。")}</p>
              </div>

              <Separator />

              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-border/40 p-3">
                  <div className="min-w-0 pr-3">
                    <p className="text-sm font-medium flex items-center gap-1.5">
                      <RotateCcw className="h-3.5 w-3.5" />{translateText("启用月度自动重置")}</p>
                    <p className="text-xs text-muted-foreground">{translateText("每月自动清零已用流量。")}</p>
                  </div>
                  <Switch
                    checked={trafficAutoReset}
                    onCheckedChange={(checked) => {
                      setTrafficAutoReset(checked);
                      // 启用时默认以当前日期作为重置日（最大 28）
                      if (checked) {
                        const today = currentBillingResetDay();
                        setTrafficResetDay(today);
                      }
                    }}
                  />
                </div>
                {trafficAutoReset && (
                  <div className="space-y-2 pt-1">
                    <Label>{translateText("重置日期（每月第几天）")}</Label>
                    <Select
                      value={String(trafficResetDay)}
                      onValueChange={(v) => setTrafficResetDay(parseInt(v))}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                          <SelectItem key={d} value={String(d)}>{translateText("每月 ")}{d}{translateText(" 日")}{d === currentBillingResetDay() ? translateText("（今日）") : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">{translateText("默认以启用当天作为重置日，可修改为每月 1–28 号中任意一天")}</p>
                  </div>
                )}
              </div>
            </TabsContent>

            {/* 授权标签页 */}
            <TabsContent value="hosts" className="flex-1 min-h-0 overflow-y-auto pr-1 mt-3 space-y-4 data-[state=inactive]:hidden">
              <p className="text-xs text-muted-foreground">{translateText("按需添加用户可用的资源。")}</p>

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("端口转发授权")}</Label>
                  <Badge variant="outline" className="text-[11px]">{selectedAllowedPortForwards.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addAllowedPortForwardId} onValueChange={addForwardGroupPermission} disabled={!availableAllowedPortForwards.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedPortForwards.length ? translateText("选择要授权的端口转发") : translateText("暂无可添加端口转发")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedPortForwards.map((group: any) => (
                      <SelectItem key={group.id} value={String(group.id)}>
                        {group.name} · {String(group.forwardType || "-")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedPortForwards.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedPortForwards.map((group: any) => (
                      <div key={group.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-sm font-medium truncate">{group.name}</span>
                          <span className="text-[11px] text-muted-foreground font-mono truncate">{String(group.forwardType || "-")}</span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedForwardGroupIds(prev => prev.filter(id => id !== Number(group.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权端口转发，可从上方选择添加。")}</p>
                )}
              </div>

              <Separator />

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("转发链/转发组授权")}</Label>
                  <Badge variant="outline" className="text-[11px]">{selectedAllowedChainAndFailoverGroups.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addAllowedForwardGroupId} onValueChange={addForwardGroupPermission} disabled={!availableAllowedChainAndFailoverGroups.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedChainAndFailoverGroups.length ? translateText("选择要授权的转发链或转发组") : translateText("暂无可添加转发链或转发组")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedChainAndFailoverGroups.map((group: any) => (
                      <SelectItem key={group.id} value={String(group.id)}>
                        {group.name} · {forwardGroupAuthLabel(group)} · {String(group.forwardType || "-")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedChainAndFailoverGroups.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedChainAndFailoverGroups.map((group: any) => (
                      <div key={group.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-sm font-medium truncate">{group.name}</span>
                          <Badge variant="outline" className="text-[11px] px-1.5 py-0">{forwardGroupAuthLabel(group)}</Badge>
                          <span className="text-[11px] text-muted-foreground font-mono truncate">{String(group.forwardType || "-")}</span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedForwardGroupIds(prev => prev.filter(id => id !== Number(group.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权转发链或转发组，可从上方选择添加。")}</p>
                )}
              </div>

              <Separator />

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("隧道转发")}</Label>
                  <Badge variant="outline" className="text-[11px]">{allowedTunnelIds.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addAllowedTunnelId} onValueChange={addTunnelPermission} disabled={!availableAllowedTunnels.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedTunnels.length ? translateText("选择要授权的隧道") : translateText("暂无可添加隧道")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedTunnels.map((t: any) => (
                      <SelectItem key={t.id} value={String(t.id)}>
                        {t.name} · {tunnelRouteText(t)} :{t.listenPort}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedTunnels.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedTunnels.map((t: any) => (
                      <div key={t.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium truncate">{t.name}</span>
                            <Badge variant="outline" className="text-[11px] px-1.5 py-0">{String(t.mode || "tls")}</Badge>
                          </div>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {tunnelRouteText(t)} :{t.listenPort}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedTunnelIds(prev => prev.filter(id => id !== Number(t.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权隧道，可从上方选择添加。")}</p>
                )}
              </div>

              <Separator />

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("网络测试主机授权")}</Label>
                  <Badge variant="outline" className="text-[11px]">{allowedHostIds.length}{translateText(" 台")}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("用户在网络测试里能看到自己创建的主机，以及通过主机授权或套餐获得的主机。这里可以手动追加授权；端口转发、转发链和转发组里的成员主机不会因此显示。")}</p>
                <Select value={addAllowedHostId} onValueChange={addHostPermission} disabled={!availableAllowedHosts.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedHosts.length ? translateText("选择要授权用于网络测试的主机") : translateText("暂无可添加网络测试主机")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedHosts.map((host: any) => (
                      <SelectItem key={host.id} value={String(host.id)} textValue={String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}>
                        {String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedHosts.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedHosts.map((host: any) => (
                      <div key={host.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <span className="min-w-0 truncate text-sm font-medium">{String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedHostIds(prev => prev.filter(id => id !== Number(host.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未额外授权网络测试主机。")}</p>
                )}
              </div>

              {commerce && <>
              <Separator />

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("流量计费转发资源")}</Label>
                  <Badge variant="outline" className="text-[11px]">{trafficBillingForwardGroupIds.length}{translateText(" 个")}</Badge>
                </div>
                <Select value={addBillingForwardGroupId} onValueChange={addTrafficBillingForwardGroup} disabled={!availableBillingForwardGroups.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableBillingForwardGroups.length ? translateText("选择要授权的计费转发资源") : translateText("暂无可添加计费转发资源")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableBillingForwardGroups.map((group: any) => (
                      <SelectItem key={group.id} value={String(group.id)}>
                        {group.name || translateText("转发资源 #{0}", [group.id])} · {forwardGroupAuthLabel(group)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedBillingForwardGroups.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedBillingForwardGroups.map((group: any) => (
                      <div key={group.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{group.name || translateText("转发资源 #{0}", [group.id])}</span>
                            <Badge variant="outline" className="px-1.5 py-0 text-[11px]">{forwardGroupAuthLabel(group)}</Badge>
                          </div>
                          <p className="truncate text-[11px] text-muted-foreground">
                            {(group.members || []).length ? translateText("{0} 成员", [group.members.length]) : translateText("链路管理资源")}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setTrafficBillingForwardGroupIds(prev => prev.filter(id => id !== Number(group.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权计费转发资源，可从上方选择添加。")}</p>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("历史计费主机")}</Label>
                  <Badge variant="outline" className="text-[11px]">{trafficBillingHostIds.length}{translateText(" 台")}</Badge>
                </div>
                <Select value={addBillingHostId} onValueChange={addTrafficBillingHost} disabled={!availableBillingHosts.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableBillingHosts.length ? translateText("选择要授权的历史计费主机") : translateText("暂无可添加历史计费主机")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableBillingHosts.map((h: any) => (
                      <SelectItem key={h.id} value={String(h.id)}>
                        {h.name} {h.ip ? `· ${h.ip}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedBillingHosts.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedBillingHosts.map((h: any) => (
                      <div key={h.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-sm font-medium">{h.name}</span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground">{h.ip}</span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setTrafficBillingHostIds(prev => prev.filter(id => id !== Number(h.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权历史计费主机。")}</p>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("流量计费隧道")}</Label>
                  <Badge variant="outline" className="text-[11px]">{trafficBillingTunnelIds.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addBillingTunnelId} onValueChange={addTrafficBillingTunnel} disabled={!availableBillingTunnels.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableBillingTunnels.length ? translateText("选择要授权计费的隧道") : translateText("暂无可添加计费隧道")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableBillingTunnels.map((t: any) => (
                      <SelectItem key={t.id} value={String(t.id)}>
                        {t.name} · {tunnelRouteText(t)} :{t.listenPort}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedBillingTunnels.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedBillingTunnels.map((t: any) => (
                      <div key={t.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-background/50 p-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{t.name}</span>
                            <Badge variant="outline" className="px-1.5 py-0 text-[11px]">{String(t.mode || "tls")}</Badge>
                          </div>
                          <p className="truncate text-[11px] text-muted-foreground">
                            {tunnelRouteText(t)} :{t.listenPort}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setTrafficBillingTunnelIds(prev => prev.filter(id => id !== Number(t.id)))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/50 px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权计费隧道，可从上方选择添加。")}</p>
                )}
              </div>
              </>}
            </TabsContent>
          </Tabs>
          <DialogFooter className="shrink-0">
            {permissionLoadFailed && <span role="alert" className="text-sm text-destructive">{translateText("设置加载失败，请重试")}</span>}
            <Button variant="outline" disabled={savingTrafficSettings} onClick={() => setShowTrafficSettings(false)}>{translateText("取消")}</Button>
            <Button onClick={handleSaveTrafficSettings} disabled={savingTrafficSettings || permissionDataLoading || permissionLoadFailed}>
              {savingTrafficSettings ? translateText("保存中...") : permissionDataLoading ? translateText("权限加载中...") : translateText("保存设置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );

}

export default function Users() {
  return (
    <DashboardLayout>
      <UsersContent />
    </DashboardLayout>
  );
}
