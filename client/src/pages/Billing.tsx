import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import DashboardLayout from "@/components/DashboardLayout";
import UserSelect from "@/components/UserSelect";
import BillingExportButton from "@/components/BillingExportButton";
import { subscriptionPortRangeText } from "@/lib/planDisplay";
import { paymentStatusText } from "@/lib/paymentStatus";
import { formatUserDisplayLabel } from "@shared/userDisplay";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import DataSectionLoading from "@/components/DataSectionLoading";
import DatePickerInput, { parseDateInputValue } from "@/components/DatePickerInput";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { SlidingTabsList, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { useUrlTab } from "@/hooks/useUrlTab";
import { trpc } from "@/lib/trpc";
import { CreditCard, Download, Gift, Package, ReceiptText, Shuffle, TicketPercent, Trash2, WalletCards } from "lucide-react";
import { useEffect, useMemo, useState, type ElementType, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const BILLING_CODE_BODY_LENGTH = 24;
type BillingTab = "ledger" | "subscriptions" | "balance" | "redeem" | "discount";
const BILLING_TABS = ["ledger", "subscriptions", "balance", "redeem", "discount"] as const;
const BILLING_TAB_ITEMS = [
  { value: "ledger", label: translateText("账单流水") },
  { value: "subscriptions", label: translateText("订阅记录") },
  { value: "balance", label: translateText("余额流水") },
  { value: "redeem", label: translateText("兑换码") },
  { value: "discount", label: translateText("折扣码") },
] as const satisfies readonly SlidingTabItem<BillingTab>[];
const BILLING_TAB_STORAGE_KEY = "forwardx.billing.tab";

function money(cents?: number, currency = "CNY") {
  return new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency }).format((Number(cents) || 0) / 100);
}

function dateText(value?: string | Date | null) {
  return value ? new Date(value).toLocaleString(getFormatLocale()) : translateText("不限");
}

function randomBillingCode(prefix = "") {
  const randomValues = new Uint8Array(BILLING_CODE_BODY_LENGTH);
  const cryptoSource = globalThis.crypto;
  if (cryptoSource?.getRandomValues) {
    cryptoSource.getRandomValues(randomValues);
  } else {
    for (let i = 0; i < BILLING_CODE_BODY_LENGTH; i++) {
      randomValues[i] = Math.floor(Math.random() * 256);
    }
  }
  const body = Array.from(randomValues, (value) => CODE_CHARS[value % CODE_CHARS.length]).join("");
  return `${prefix}${body}`.slice(0, 64).toUpperCase();
}

function parseLocalTime(value: string) {
  const date = parseDateInputValue(value);
  return date ? date.getTime() : 0;
}

function discountStatus(code: any) {
  const now = Date.now();
  if (!code.isActive) return translateText("停用");
  if (code.startsAt && new Date(code.startsAt).getTime() > now) return translateText("等待生效");
  if (code.expiresAt && new Date(code.expiresAt).getTime() <= now) return translateText("已过期");
  if (Number(code.maxUses || 0) > 0 && Number(code.usedCount || 0) >= Number(code.maxUses)) return translateText("已用完");
  return translateText("生效中");
}

function BillingStatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  tone,
  loading = false,
  cacheKey,
  fallbackValue,
}: {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: ElementType;
  tone: string;
  loading?: boolean;
  cacheKey: string;
  fallbackValue?: string | number;
}) {
  return (
    <Card hoverable className="group relative overflow-hidden border-border/40 bg-card/60">
      <div className={`absolute inset-0 opacity-[0.04] transition-opacity group-hover:opacity-[0.08] ${tone}`} />
      <CardContent className="relative p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground" title={title}>{title}</p>
            <AnimatedStatValue
              as="p"
              value={value}
              loading={loading}
              cacheKey={cacheKey}
              fallbackValue={fallbackValue}
              className="truncate text-2xl font-bold tracking-tight tabular-nums"
              title={String(value)}
            />
            {subtitle && (
              <AnimatedStatValue
                as="p"
                value={subtitle}
                loading={loading}
                cacheKey={`${cacheKey}.subtitle`}
                fallbackValue=""
                className="truncate text-xs text-muted-foreground/80"
                title={subtitle}
              />
            )}
          </div>
          <div className={`hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl shadow-sm sm:flex ${tone}`}>
            <Icon className="h-5 w-5 text-white" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function BillingToggleCard({
  title,
  enabled,
  onCheckedChange,
  icon: Icon,
  tone,
  loading = false,
}: {
  title: string;
  enabled: boolean;
  onCheckedChange: (checked: boolean) => Promise<unknown>;
  icon: ElementType;
  tone: string;
  loading?: boolean;
}) {
  return (
    <Card hoverable className="group relative overflow-hidden border-border/40 bg-card/60">
      <div className={`absolute inset-0 opacity-[0.04] transition-opacity group-hover:opacity-[0.08] ${tone}`} />
      <CardContent className="relative p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground" title={title}>{title}</p>
            <AnimatedStatValue
              as="p"
              value={enabled ? translateText("已开启") : translateText("已关闭")}
              loading={loading}
              cacheKey={`billing.toggle.${title}`}
              fallbackValue={translateText("已关闭")}
              className="truncate whitespace-nowrap text-2xl font-bold tracking-tight"
              title={enabled ? translateText("已开启") : translateText("已关闭")}
            />
          </div>
          <div className={`hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl shadow-sm sm:flex ${tone}`}>
            <Icon className="h-5 w-5 text-white" />
          </div>
        </div>
        <div className="mt-2 flex min-w-0 items-center justify-between gap-3">
          <p className="min-w-0 truncate text-xs text-muted-foreground/80" title={translateText("入口状态")}>{translateText("入口状态")}</p>
          <OptimisticSwitch checked={enabled} onCheckedChangeAsync={onCheckedChange} disabled={loading} aria-label={title} />
        </div>
      </CardContent>
    </Card>
  );
}

function normalizeCodeInput(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 64);
}

function balanceTypeText(type?: string | null) {
  if (type === "admin_recharge") return translateText("管理员充值");
  if (type === "admin_adjust") return translateText("管理员修改");
  if (type === "payment") return translateText("在线充值入账");
  if (type === "purchase") return translateText("余额消费");
  if (type === "redeem") return translateText("兑换入账");
  if (type === "traffic_billing") return translateText("流量计费");
  if (type === "traffic_addon_purchase") return translateText("购买附加流量");
  return type || translateText("余额变动");
}

function downloadCodeTextFile(codes: string[], filename = `redemption-codes-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`) {
  if (!codes.length || typeof window === "undefined") return;
  const blob = new Blob([codes.join("\r\n")], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function ledgerTone(item: any) {
  if (item.kind === "balance" && Number(item.amountCents) < 0) return "text-destructive";
  if (item.kind === "balance" && Number(item.amountCents) > 0) return "text-emerald-600 dark:text-emerald-400";
  if (item.kind === "payment" && (item.status === "paid" || item.status === "completed")) return "text-emerald-600 dark:text-emerald-400";
  return "";
}

function ledgerIcon(item: any) {
  if (item.kind === "payment") return CreditCard;
  if (item.kind === "subscription") return Package;
  return WalletCards;
}

function MobileInfoRow({
  label,
  children,
  valueClassName = "",
}: {
  label: string;
  children: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className="grid grid-cols-[4.75rem_1fr] gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <div className={`min-w-0 text-right break-words ${valueClassName}`}>{children}</div>
    </div>
  );
}

function PaymentLedgerDetails({ item }: { item: any }) {
  if (item.kind !== "payment") return null;
  const providers: Record<string, string> = { easypay: "易支付", alipay: "支付宝官方", wxpay: "微信官方", stripe: "Stripe", paypal: "PayPal", gmpay: "GM Pay" };
  const methods: Record<string, string> = { alipay: "支付宝", wxpay: "微信", stripe: "Stripe", paypal: "PayPal", usdt: "USDT" };
  return <div className="mt-1 space-y-1 text-xs">
    <p className="text-muted-foreground">{translateText(providers[item.provider] || item.provider || "-")} · {translateText(methods[item.paymentType] || item.paymentType || "-")}</p>
    {item.failureReason && <p className="max-w-80 break-words text-destructive">{translateText(item.failureReason)}</p>}
  </div>;
}

export default function Billing() {
  const utils = trpc.useUtils();
  const confirmDialog = useConfirmDialog();
  const [activeTab, setActiveTab] = useUrlTab<BillingTab>({
    values: BILLING_TABS,
    defaultValue: "balance",
    storageKey: BILLING_TAB_STORAGE_KEY,
  });
  const [ledgerUserId, setLedgerUserId] = useState("all");
  const [redemptionUsageFilter, setRedemptionUsageFilter] = useState<"all" | "unused" | "used">("all");
  const ledgerPageRequest = usePersistentPageRequest("forwardx.billing.ledger.page");
  const transactionPageRequest = usePersistentPageRequest("forwardx.billing.transactions.page");
  const subscriptionPageRequest = usePersistentPageRequest("forwardx.billing.subscriptions.page");
  const redemptionPageRequest = usePersistentPageRequest("forwardx.billing.redemption.page");
  const discountPageRequest = usePersistentPageRequest("forwardx.billing.discount.page");

  const { data: billingSummary, isLoading: billingSummaryLoading } = trpc.billing.summary.useQuery(undefined, {
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const { data: plans = [] } = trpc.plans.options.useQuery(undefined, {
    enabled: activeTab === "redeem" || activeTab === "discount",
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData: any) => previousData,
  });
  const subscriptionPageQuery = trpc.plans.subscriptionsPage.useQuery({
    page: subscriptionPageRequest.page,
    pageSize: 20,
  }, {
    enabled: activeTab === "subscriptions",
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const subscriptions = (subscriptionPageQuery.data?.items || []) as any[];
  const subscriptionsLoading = subscriptionPageQuery.isLoading || subscriptionPageQuery.isPlaceholderData;
  const transactionPageQuery = trpc.billing.listTransactionsPage.useQuery(
    { page: transactionPageRequest.page, pageSize: 20 },
    { enabled: activeTab === "balance", staleTime: 10_000, refetchOnWindowFocus: false, placeholderData: (previousData) => previousData },
  );
  const transactions = transactionPageQuery.data?.items || [];
  const transactionsLoading = transactionPageQuery.isLoading || transactionPageQuery.isPlaceholderData;
  const ledgerPageQuery = trpc.billing.ledgerPage.useQuery({
    page: ledgerPageRequest.page,
    pageSize: 20,
    userId: ledgerUserId === "all" ? undefined : Number(ledgerUserId),
  }, {
    enabled: activeTab === "ledger",
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const ledger = ledgerPageQuery.data?.items || [];
  const ledgerLoading = ledgerPageQuery.isLoading || ledgerPageQuery.isPlaceholderData;
  const redemptionPageQuery = trpc.billing.listRedemptionCodesPage.useQuery({
    page: redemptionPageRequest.page,
    pageSize: 50,
    usage: redemptionUsageFilter,
  }, {
    enabled: activeTab === "redeem",
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const redemptionCodes = (redemptionPageQuery.data?.items || []) as any[];
  const redemptionCodesLoading = redemptionPageQuery.isLoading || redemptionPageQuery.isPlaceholderData;
  const discountPageQuery = trpc.billing.listDiscountCodesPage.useQuery({
    page: discountPageRequest.page,
    pageSize: 50,
  }, {
    enabled: activeTab === "discount",
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const discountCodes = (discountPageQuery.data?.items || []) as any[];
  const discountCodesLoading = discountPageQuery.isLoading || discountPageQuery.isPlaceholderData;
  const { data: featureStatus, isLoading: featureStatusLoading } = trpc.billing.featureStatus.useQuery();

  const ledgerPagination = useServerPagination(ledger, Number(ledgerPageQuery.data?.totalItems || 0), ledgerPageRequest,
    { pageSize: 20, isReady: !ledgerLoading && !!ledgerPageQuery.data });
  const transactionPagination = useServerPagination(transactions, Number(transactionPageQuery.data?.totalItems || 0), transactionPageRequest,
    { pageSize: 20, isReady: !transactionsLoading && !!transactionPageQuery.data });
  const subscriptionPagination = useServerPagination(
    subscriptions,
    Number(subscriptionPageQuery.data?.totalItems || 0),
    subscriptionPageRequest,
    { pageSize: 20, isReady: !subscriptionsLoading && !!subscriptionPageQuery.data },
  );
  const redemptionPagination = useServerPagination(
    redemptionCodes,
    Number(redemptionPageQuery.data?.totalItems || 0),
    redemptionPageRequest,
    { pageSize: 50, isReady: !redemptionCodesLoading && !!redemptionPageQuery.data },
  );
  const discountPagination = useServerPagination(
    discountCodes,
    Number(discountPageQuery.data?.totalItems || 0),
    discountPageRequest,
    { pageSize: 50, isReady: !discountCodesLoading && !!discountPageQuery.data },
  );

  useEffect(() => {
    redemptionPageRequest.setPage(1);
    setSelectedRedemptionIds([]);
  }, [redemptionUsageFilter, redemptionPageRequest.setPage]);

  const [redeemType, setRedeemType] = useState<"plan" | "balance">("plan");
  const [redeemCode, setRedeemCode] = useState("");
  const [redeemPlanId, setRedeemPlanId] = useState("");
  const [redeemDuration, setRedeemDuration] = useState("30");
  const [redeemAmount, setRedeemAmount] = useState("");
  const [redeemCount, setRedeemCount] = useState("1");
  const [redeemStartsAt, setRedeemStartsAt] = useState("");
  const [redeemExpiresAt, setRedeemExpiresAt] = useState("");
  const [selectedRedemptionIds, setSelectedRedemptionIds] = useState<number[]>([]);

  const [discountCode, setDiscountCode] = useState("");
  const [discountType, setDiscountType] = useState<"percent" | "amount">("percent");
  const [discountValue, setDiscountValue] = useState("");
  const [discountMaxUses, setDiscountMaxUses] = useState("0");
  const [discountPlanIds, setDiscountPlanIds] = useState<number[]>([]);
  const [discountStartsAt, setDiscountStartsAt] = useState("");
  const [discountExpiresAt, setDiscountExpiresAt] = useState("");

  const setFeatureStatus = trpc.billing.setFeatureStatus.useMutation({
    onSuccess: async (_data, variables) => {
      const redemptionToggle = typeof variables.redemptionEnabled === "boolean";
      const enabled = redemptionToggle ? variables.redemptionEnabled : !!variables.discountEnabled;
      toast.success(translateText("{0}已{1}", [redemptionToggle ? translateText("兑换入口") : translateText("折扣入口"), enabled ? translateText("开启") : translateText("关闭")]));
      await utils.billing.featureStatus.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("更新失败")),
  });

  const deletePaymentOrder = trpc.billing.deletePaymentOrder.useMutation({
    onSuccess: () => {
      toast.success(translateText("订单已删除"));
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.payment.invalidate();
      utils.plans.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("删除订单失败")),
  });

  const confirmDeletePaymentOrder = async (item: any) => {
    const confirmed = await confirmDialog({
      title: translateText("删除订单"),
      description: translateText("确认删除订单 {0}？待支付订单将关闭并释放库存和折扣占用。若后续确认收到真实付款，订单会重新显示并继续入账。", [item.paymentOrderNo]),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (confirmed) deletePaymentOrder.mutate({ outTradeNo: item.paymentOrderNo });
  };

  const deleteCancelledSubscription = trpc.plans.deleteCancelledSubscription.useMutation({
    onSuccess: () => {
      toast.success(translateText("已取消的订阅记录已删除"));
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.plans.subscriptionsPage.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("删除订阅记录失败")),
  });

  const confirmDeleteCancelledSubscription = async (item: any) => {
    const confirmed = await confirmDialog({
      title: translateText("删除订阅记录"),
      description: translateText("确认删除“{0}”记录？支付和余额流水会继续保留。", [item.title || translateText("已取消套餐")]),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (confirmed) deleteCancelledSubscription.mutate({ id: Number(item.sourceId) });
  };

  const createRedemptionCodes = trpc.billing.createRedemptionCodes.useMutation({
    onSuccess: (res) => {
      toast.success(translateText("已生成 {0} 个兑换码", [res.codes.length]));
      downloadCodeTextFile(res.codes);
      setRedeemCode("");
      setSelectedRedemptionIds([]);
      utils.billing.listRedemptionCodes.invalidate();
      utils.billing.listRedemptionCodesPage.invalidate();
      utils.billing.summary.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("生成失败")),
  });

  const deleteRedemptionCode = trpc.billing.deleteRedemptionCode.useMutation({
    onSuccess: (_data, variables) => {
      toast.success(translateText("兑换码已删除"));
      setSelectedRedemptionIds((ids) => ids.filter((id) => id !== variables.id));
      utils.billing.listRedemptionCodes.invalidate();
      utils.billing.listRedemptionCodesPage.invalidate();
      utils.billing.summary.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("删除失败")),
  });

  const deleteRedemptionCodes = trpc.billing.deleteRedemptionCodes.useMutation({
    onSuccess: (data) => {
      toast.success(translateText("已删除 {0} 个兑换码", [data.deleted]));
      setSelectedRedemptionIds([]);
      utils.billing.listRedemptionCodes.invalidate();
      utils.billing.listRedemptionCodesPage.invalidate();
      utils.billing.summary.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("删除失败")),
  });

  const createDiscountCode = trpc.billing.createDiscountCode.useMutation({
    onSuccess: () => {
      toast.success(translateText("折扣码已创建"));
      setDiscountCode("");
      setDiscountValue("");
      setDiscountMaxUses("0");
      setDiscountPlanIds([]);
      utils.billing.listDiscountCodes.invalidate();
      utils.billing.listDiscountCodesPage.invalidate();
      utils.billing.summary.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("创建失败")),
  });

  const deleteDiscountCode = trpc.billing.deleteDiscountCode.useMutation({
    onSuccess: () => {
      toast.success(translateText("折扣码已删除"));
      utils.billing.listDiscountCodes.invalidate();
      utils.billing.listDiscountCodesPage.invalidate();
      utils.billing.summary.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("删除失败")),
  });

  const validateWindow = (startsAt: string, expiresAt: string) => {
    if (startsAt && expiresAt && parseLocalTime(expiresAt) <= parseLocalTime(startsAt)) {
      toast.error(translateText("失效时间必须晚于生效时间"));
      return false;
    }
    return true;
  };

  const submitRedemption = () => {
    const count = Math.floor(Number(redeemCount || 1));
    if (!Number.isFinite(count) || count < 1 || count > 500) {
      toast.error(translateText("生成数量需要在 1 到 500 之间"));
      return;
    }
    if (redeemType === "plan" && !redeemPlanId) {
      toast.error(translateText("请选择要兑换的套餐"));
      return;
    }
    if (redeemType === "balance") {
      const amount = Number(redeemAmount || 0);
      if (!Number.isFinite(amount) || amount <= 0) {
        toast.error(translateText("请输入大于 0 的余额金额"));
        return;
      }
    }
    if (!validateWindow(redeemStartsAt, redeemExpiresAt)) return;
    createRedemptionCodes.mutate({
      type: redeemType,
      code: redeemCode.trim() || undefined,
      count,
      planId: redeemType === "plan" ? Number(redeemPlanId) : null,
      durationDays: redeemType === "plan" ? (Number(redeemDuration) as 30 | 90 | 180 | 365) : null,
      amountCents: redeemType === "balance" ? Math.round(Number(redeemAmount || 0) * 100) : 0,
      startsAt: redeemStartsAt || null,
      expiresAt: redeemExpiresAt || null,
    });
  };

  const filteredRedemptionCodes = useMemo(() => {
    if (redemptionUsageFilter === "unused") return redemptionCodes.filter((code: any) => !code.usedAt && !code.usedByUserId);
    if (redemptionUsageFilter === "used") return redemptionCodes.filter((code: any) => !!code.usedAt || !!code.usedByUserId);
    return redemptionCodes;
  }, [redemptionCodes, redemptionUsageFilter]);

  const filteredRedemptionIds = useMemo(
    () => filteredRedemptionCodes.map((code: any) => Number(code.id)).filter(Boolean),
    [filteredRedemptionCodes]
  );
  const selectedRedemptionSet = useMemo(() => new Set(selectedRedemptionIds), [selectedRedemptionIds]);
  const selectedRedemptionCodes = useMemo(
    () => redemptionCodes.filter((code: any) => selectedRedemptionSet.has(Number(code.id))),
    [redemptionCodes, selectedRedemptionSet]
  );
  const allFilteredRedemptionSelected = filteredRedemptionIds.length > 0 && filteredRedemptionIds.every((id: number) => selectedRedemptionSet.has(id));

  useEffect(() => {
    const existingIds = new Set(redemptionCodes.map((code: any) => Number(code.id)));
    setSelectedRedemptionIds((ids) => {
      if (ids.length === 0) return ids;
      const next = ids.filter((id) => existingIds.has(id));
      return next.length === ids.length ? ids : next;
    });
  }, [redemptionCodes]);

  const toggleAllFilteredRedemptionCodes = (checked: boolean) => {
    setSelectedRedemptionIds((ids) => {
      const next = new Set(ids);
      filteredRedemptionIds.forEach((id: number) => {
        if (checked) next.add(id);
        else next.delete(id);
      });
      return Array.from(next);
    });
  };

  const toggleRedemptionCode = (id: number, checked: boolean) => {
    setSelectedRedemptionIds((ids) => {
      if (checked) return ids.includes(id) ? ids : [...ids, id];
      return ids.filter((item) => item !== id);
    });
  };

  const exportRedemptionCodes = (items: any[]) => {
    const codes = items.map((item) => String(item.code || "").trim()).filter(Boolean);
    if (codes.length === 0) {
      toast.error(translateText("没有可导出的兑换码"));
      return;
    }
    downloadCodeTextFile(codes);
    toast.success(translateText("已导出 {0} 个兑换码", [codes.length]));
  };

  const deleteSelectedRedemptionCodes = async () => {
    if (selectedRedemptionIds.length === 0) {
      toast.error(translateText("请先选择兑换码"));
      return;
    }
    const confirmed = await confirmDialog({
      title: translateText("删除兑换码"),
      description: translateText("确认删除选中的 {0} 个兑换码？此操作不会影响已经完成的兑换记录。", [selectedRedemptionIds.length]),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (!confirmed) return;
    deleteRedemptionCodes.mutate({ ids: selectedRedemptionIds });
  };

  const submitDiscount = () => {
    const code = discountCode.trim();
    const rawValue = Number(discountValue || 0);
    if (!code) {
      toast.error(translateText("请填写折扣码，或点击随机生成"));
      return;
    }
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      toast.error(translateText("请输入有效的折扣数值"));
      return;
    }
    if (discountType === "percent" && rawValue > 100) {
      toast.error(translateText("百分比折扣不能超过 100"));
      return;
    }
    if (!validateWindow(discountStartsAt, discountExpiresAt)) return;
    createDiscountCode.mutate({
      code,
      discountType,
      discountValue: discountType === "percent" ? Math.floor(rawValue) : Math.round(rawValue * 100),
      maxUses: Math.max(0, Math.floor(Number(discountMaxUses || 0))),
      planIds: discountPlanIds,
      startsAt: discountStartsAt || null,
      expiresAt: discountExpiresAt || null,
    });
  };

  const totalBalance = Number(billingSummary?.totalBalanceCents || 0);
  const activeRedemptionCodes = Number(billingSummary?.activeRedemptionCodes || 0);
  const activeDiscountCodes = Number(billingSummary?.activeDiscountCodes || 0);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="pearl-page-header block">
          <h1 className="text-2xl font-bold tracking-tight">{translateText("余额与营销")}</h1>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-4 [&>*]:min-w-0">
          <BillingStatCard
            title={translateText("用户余额总额")}
            value={money(totalBalance)}
            subtitle={translateText("{0} 个用户", [Number(billingSummary?.userCount || 0)])}
            icon={WalletCards}
            tone="bg-gradient-to-br from-teal-500 to-teal-600"
            loading={billingSummaryLoading}
            cacheKey="billing.totalBalance"
            fallbackValue={money(0)}
          />
          <BillingStatCard
            title={translateText("可用兑换码")}
            value={activeRedemptionCodes}
            subtitle={translateText("未使用且已启用")}
            icon={Gift}
            tone="bg-gradient-to-br from-emerald-500 to-emerald-600"
            loading={billingSummaryLoading}
            cacheKey="billing.activeRedemptionCodes"
            fallbackValue={0}
          />
          <BillingStatCard
            title={translateText("生效折扣码")}
            value={activeDiscountCodes}
            subtitle={translateText("当前可抵扣")}
            icon={TicketPercent}
            tone="bg-gradient-to-br from-orange-500 to-orange-600"
            loading={billingSummaryLoading}
            cacheKey="billing.activeDiscountCodes"
            fallbackValue={0}
          />
          <BillingToggleCard
            title={translateText("用户兑换入口")}
            enabled={featureStatus?.redemptionEnabled ?? true}
            onCheckedChange={(redemptionEnabled) => setFeatureStatus.mutateAsync({ redemptionEnabled })}
            icon={Gift}
            tone="bg-gradient-to-br from-amber-500 to-amber-600"
            loading={featureStatusLoading}
          />
          <BillingToggleCard
            title={translateText("购买折扣入口")}
            enabled={featureStatus?.discountEnabled ?? true}
            onCheckedChange={(discountEnabled) => setFeatureStatus.mutateAsync({ discountEnabled })}
            icon={TicketPercent}
            tone="bg-gradient-to-br from-rose-500 to-rose-600"
            loading={featureStatusLoading}
          />
        </div>

        <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as BillingTab)}>
          <SlidingTabsList items={BILLING_TAB_ITEMS} activeValue={activeTab} onValueChange={setActiveTab} ariaLabel={translateText("余额与营销")} minItemWidthRem={6.75} />

          <TabsContent value="ledger" className="mt-4 space-y-4">
            <Card>
              <CardHeader className="gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2"><ReceiptText className="h-5 w-5" />{translateText(" 账单流水")}</CardTitle>
                </div>
                <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
                  <UserSelect value={ledgerUserId} onValueChange={value => { setLedgerUserId(value); ledgerPageRequest.setPage(1); }} className="w-full sm:w-56"
                    specialOptions={[{ value: "all", label: translateText("全部用户") }]} />
                  <BillingExportButton userId={ledgerUserId === "all" ? undefined : Number(ledgerUserId)} />
                </div>
              </CardHeader>
              <CardContent>
                {ledgerLoading ? (
                  <DataSectionLoading label={translateText("正在加载账单流水")} />
                ) : (
                  <>
                <div className="grid gap-3 md:hidden">
                  {ledger.map((item: any) => {
                    const Icon = ledgerIcon(item);
                    const relatedInfo = item.paymentOrderNo || item.tradeNo || (item.planId ? `plan#${item.planId}` : "-");
                    return (
                      <div key={item.id} className="rounded-lg border border-border/50 bg-background/40 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 items-start gap-3">
                            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-muted/30">
                              <Icon className="h-4 w-4 text-muted-foreground" />
                            </div>
                            <div className="min-w-0">
                              <p className="break-words text-sm font-medium">{item.title}</p>
                              <p className="mt-0.5 break-words text-xs text-muted-foreground">{item.description || "-"}</p>
                              <PaymentLedgerDetails item={item} />
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <div className={`text-right text-sm font-medium ${ledgerTone(item)}`}>
                              {item.kind === "subscription" && Number(item.amountCents || 0) === 0 ? "-" : money(item.amountCents, item.currency || "CNY")}
                            </div>
                            {item.kind === "payment" && item.canDelete && (
                              <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-destructive"
                                title={translateText("删除订单")} aria-label={translateText("删除订单")}
                                onClick={() => void confirmDeletePaymentOrder(item)} disabled={deletePaymentOrder.isPending}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                            {item.kind === "subscription" && item.status === "cancelled" && (
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-8 w-8 text-destructive"
                                title={translateText("删除已取消订阅")}
                                aria-label={translateText("删除已取消订阅")}
                                onClick={() => void confirmDeleteCancelledSubscription(item)}
                                disabled={deleteCancelledSubscription.isPending}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                          </div>
                        </div>
                        <div className="mt-3 space-y-2 border-t border-border/40 pt-3">
                          <MobileInfoRow label={translateText("用户")}>{formatUserDisplayLabel(item.name || item.username || `#${item.userId}`, item.displayRemark)}</MobileInfoRow>
                          <MobileInfoRow label={translateText("类型")}><Badge className="shrink-0 whitespace-nowrap" variant="outline">{item.category}</Badge></MobileInfoRow>
                          <MobileInfoRow label={translateText("状态")}>
                            <Badge className="shrink-0 whitespace-nowrap" variant={item.status === "completed" || item.status === "paid" || item.status === "active" ? "default" : "secondary"}>{item.statusLabel ? translateText(item.statusLabel) : paymentStatusText(item.status)}</Badge>
                          </MobileInfoRow>
                          <MobileInfoRow label={translateText("关联")} valueClassName="font-mono text-xs text-muted-foreground">{relatedInfo}</MobileInfoRow>
                          {item.kind === "payment" && item.tradeNo && <MobileInfoRow label={translateText("网关流水")} valueClassName="font-mono text-xs text-muted-foreground">{item.tradeNo}</MobileInfoRow>}
                          <MobileInfoRow label={translateText("时间")}>{dateText(item.createdAt)}</MobileInfoRow>
                          {item.paidAt && <MobileInfoRow label={translateText("支付时间")}>{dateText(item.paidAt)}</MobileInfoRow>}
                        </div>
                      </div>
                    );
                  })}
                  {ledger.length === 0 && (
                    <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{translateText("暂无账单流水")}</div>
                  )}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{translateText("用户")}</TableHead>
                      <TableHead>{translateText("项目")}</TableHead>
                      <TableHead>{translateText("类型")}</TableHead>
                      <TableHead>{translateText("金额")}</TableHead>
                      <TableHead>{translateText("状态")}</TableHead>
                      <TableHead>{translateText("关联信息")}</TableHead>
                      <TableHead>{translateText("时间")}</TableHead>
                      <TableHead className="w-12"><span className="sr-only">{translateText("操作")}</span></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {ledger.map((item: any) => {
                      const Icon = ledgerIcon(item);
                      return (
                        <TableRow key={item.id}>
                          <TableCell>{formatUserDisplayLabel(item.name || item.username || `#${item.userId}`, item.displayRemark)}</TableCell>
                          <TableCell>
                            <div className="flex min-w-60 items-start gap-3">
                              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-muted/30">
                                <Icon className="h-4 w-4 text-muted-foreground" />
                              </div>
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium">{item.title}</p>
                                <p className="truncate text-xs text-muted-foreground">{item.description || "-"}</p>
                                <PaymentLedgerDetails item={item} />
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="whitespace-nowrap"><Badge className="shrink-0 whitespace-nowrap" variant="outline">{item.category}</Badge></TableCell>
                          <TableCell className={`whitespace-nowrap ${ledgerTone(item)}`}>
                            {item.kind === "subscription" && Number(item.amountCents || 0) === 0 ? "-" : money(item.amountCents, item.currency || "CNY")}
                          </TableCell>
                          <TableCell className="whitespace-nowrap"><Badge className="shrink-0 whitespace-nowrap" variant={item.status === "completed" || item.status === "paid" || item.status === "active" ? "default" : "secondary"}>{item.statusLabel ? translateText(item.statusLabel) : paymentStatusText(item.status)}</Badge></TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            <p>{item.paymentOrderNo || item.tradeNo || (item.planId ? `plan#${item.planId}` : "-")}</p>
                            {item.kind === "payment" && item.tradeNo && <p className="mt-1">{translateText("网关流水")}：{item.tradeNo}</p>}
                          </TableCell>
                          <TableCell>
                            <p>{dateText(item.createdAt)}</p>
                            {item.paidAt && <p className="mt-1 text-xs text-muted-foreground">{translateText("支付时间")}：{dateText(item.paidAt)}</p>}
                          </TableCell>
                          <TableCell>
                            {item.kind === "payment" && item.canDelete && (
                              <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-destructive"
                                title={translateText("删除订单")} aria-label={translateText("删除订单")}
                                onClick={() => void confirmDeletePaymentOrder(item)} disabled={deletePaymentOrder.isPending}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                            {item.kind === "subscription" && item.status === "cancelled" && (
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-8 w-8 text-destructive"
                                title={translateText("删除已取消订阅")}
                                aria-label={translateText("删除已取消订阅")}
                                onClick={() => void confirmDeleteCancelledSubscription(item)}
                                disabled={deleteCancelledSubscription.isPending}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                    {ledger.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">{translateText("暂无账单流水")}</TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
                </div>
                  </>
                )}
              </CardContent>
            </Card>
            <PersistentPagination pagination={ledgerPagination} itemName={translateText("条记录")} />
          </TabsContent>

          <TabsContent value="subscriptions" className="mt-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Package className="h-5 w-5" />{translateText(" 订阅记录")}</CardTitle>
              </CardHeader>
              <CardContent>
                {subscriptionsLoading ? (
                  <DataSectionLoading label={translateText("正在加载订阅记录")} />
                ) : (
                  <>
                <div className="grid gap-3 md:hidden">
                  {subscriptions.map((sub: any) => (
                    <div key={sub.id} className="rounded-lg border border-border/50 bg-background/40 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="break-words text-sm font-medium">{formatUserDisplayLabel(sub.name || sub.username || translateText("用户 #{0}", [sub.userId]), sub.displayRemark)}</p>
                          <p className="mt-1 break-words text-xs text-muted-foreground">{sub.planName || translateText("套餐 #{0}", [sub.planId])}</p>
                        </div>
                        <Badge variant="outline" className="shrink-0">{sub.source === "payment" ? translateText("购买") : translateText("后台分配")}</Badge>
                      </div>
                      <div className="mt-3 space-y-2 border-t border-border/40 pt-3">
                        <MobileInfoRow label={translateText("端口段")}>{subscriptionPortRangeText(sub)}</MobileInfoRow>
                        <MobileInfoRow label={translateText("到期时间")}>{sub.expiresAt ? new Date(sub.expiresAt).toLocaleString(getFormatLocale()) : translateText("永久")}</MobileInfoRow>
                      </div>
                    </div>
                  ))}
                  {subscriptions.length === 0 && (
                    <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{translateText("暂无订阅记录")}</div>
                  )}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{translateText("用户")}</TableHead>
                        <TableHead>{translateText("套餐")}</TableHead>
                        <TableHead>{translateText("端口段")}</TableHead>
                        <TableHead>{translateText("来源")}</TableHead>
                        <TableHead>{translateText("到期时间")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {subscriptions.map((sub: any) => (
                        <TableRow key={sub.id}>
                          <TableCell>{formatUserDisplayLabel(sub.name || sub.username || translateText("用户 #{0}", [sub.userId]), sub.displayRemark)}</TableCell>
                          <TableCell>{sub.planName || translateText("套餐 #{0}", [sub.planId])}</TableCell>
                          <TableCell>{subscriptionPortRangeText(sub)}</TableCell>
                          <TableCell><Badge variant="outline">{sub.source === "payment" ? translateText("购买") : translateText("后台分配")}</Badge></TableCell>
                          <TableCell>{sub.expiresAt ? new Date(sub.expiresAt).toLocaleString(getFormatLocale()) : translateText("永久")}</TableCell>
                        </TableRow>
                      ))}
                      {subscriptions.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">{translateText("暂无订阅记录")}</TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
                  </>
                )}
              </CardContent>
            </Card>
            <PersistentPagination pagination={subscriptionPagination} itemName={translateText("条订阅")} />
          </TabsContent>

          <TabsContent value="balance" className="mt-4 space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><WalletCards className="h-5 w-5" />{translateText(" 余额流水")}</CardTitle>
              </CardHeader>
              <CardContent>
                {transactionsLoading ? (
                  <DataSectionLoading label={translateText("正在加载余额流水")} />
                ) : (
                  <>
                <div className="grid gap-3 md:hidden">
                  {transactions.map((tx: any) => (
                    <div key={tx.id} className="rounded-lg border border-border/50 bg-background/40 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="break-words text-sm font-medium">{formatUserDisplayLabel(tx.name || tx.username || `#${tx.userId}`, tx.displayRemark)}</p>
                          <p className="mt-1 text-xs text-muted-foreground">{dateText(tx.createdAt)}</p>
                        </div>
                        <div className={`shrink-0 text-right text-sm font-medium ${Number(tx.amountCents) >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>{money(tx.amountCents)}</div>
                      </div>
                      <div className="mt-3 space-y-2 border-t border-border/40 pt-3">
                        <MobileInfoRow label={translateText("类型")}><Badge variant="outline">{tx.typeLabel || balanceTypeText(tx.type)}</Badge></MobileInfoRow>
                        <MobileInfoRow label={translateText("余额")}>{money(tx.balanceAfterCents)}</MobileInfoRow>
                        <MobileInfoRow label={translateText("说明")}>{tx.description || "-"}</MobileInfoRow>
                      </div>
                    </div>
                  ))}
                  {transactions.length === 0 && (
                    <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{translateText("暂无余额流水")}</div>
                  )}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <Table>
                  <TableHeader><TableRow><TableHead>{translateText("用户")}</TableHead><TableHead>{translateText("类型")}</TableHead><TableHead>{translateText("金额")}</TableHead><TableHead>{translateText("余额")}</TableHead><TableHead>{translateText("说明")}</TableHead><TableHead>{translateText("时间")}</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {transactions.map((tx: any) => (
                      <TableRow key={tx.id}>
                        <TableCell>{formatUserDisplayLabel(tx.name || tx.username || `#${tx.userId}`, tx.displayRemark)}</TableCell>
                        <TableCell><Badge variant="outline">{tx.typeLabel || balanceTypeText(tx.type)}</Badge></TableCell>
                        <TableCell className={Number(tx.amountCents) >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}>{money(tx.amountCents)}</TableCell>
                        <TableCell>{money(tx.balanceAfterCents)}</TableCell>
                        <TableCell>{tx.description || "-"}</TableCell>
                        <TableCell>{dateText(tx.createdAt)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                </div>
                  </>
                )}
              </CardContent>
            </Card>
            <PersistentPagination pagination={transactionPagination} itemName={translateText("条记录")} />
          </TabsContent>

          <TabsContent value="redeem" className="mt-4 space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Gift className="h-5 w-5" />{translateText(" 生成兑换码")}</CardTitle>
                <CardDescription>{translateText("一次性兑换套餐或余额。")}</CardDescription>
              </CardHeader>
              <CardContent className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-4 [&>*]:min-w-0">
                <div className="col-span-2 space-y-2">
                  <Label>{translateText("兑换码")}</Label>
                  <div className="flex gap-2">
                    <Input value={redeemCode} onChange={(e) => setRedeemCode(normalizeCodeInput(e.target.value))} placeholder={translateText("留空自动生成")} />
                    <Button type="button" variant="outline" onClick={() => setRedeemCode(randomBillingCode("FXR"))}><Shuffle className="mr-2 h-4 w-4" />{translateText(" 随机")}</Button>
                  </div>
                  <p className="text-xs text-muted-foreground">{translateText("留空自动生成兑换码。")}</p>
                </div>
                <div className="space-y-2"><Label>{translateText("类型")}</Label><Select value={redeemType} onValueChange={(v: "plan" | "balance") => setRedeemType(v)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="plan">{translateText("套餐期限")}</SelectItem><SelectItem value="balance">{translateText("余额")}</SelectItem></SelectContent></Select></div>
                {redeemType === "plan" ? (
                  <>
                    <div className="space-y-2"><Label>{translateText("套餐")}</Label><Select value={redeemPlanId} onValueChange={setRedeemPlanId}><SelectTrigger><SelectValue placeholder={translateText("选择套餐")} /></SelectTrigger><SelectContent>{plans.map((plan: any) => <SelectItem key={plan.id} value={String(plan.id)}>{plan.name}</SelectItem>)}</SelectContent></Select></div>
                    <div className="space-y-2"><Label>{translateText("期限")}</Label><Select value={redeemDuration} onValueChange={setRedeemDuration}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="30">{translateText("1 个月")}</SelectItem><SelectItem value="90">{translateText("3 个月")}</SelectItem><SelectItem value="180">{translateText("6 个月")}</SelectItem><SelectItem value="365">{translateText("1 年")}</SelectItem></SelectContent></Select></div>
                  </>
                ) : (
                  <div className="space-y-2"><Label>{translateText("余额金额")}</Label><Input type="number" min={0.01} step="0.01" value={redeemAmount} onChange={(e) => setRedeemAmount(e.target.value)} /></div>
                )}
                <div className="space-y-2"><Label>{translateText("数量")}</Label><Input type="number" min={1} max={500} value={redeemCount} onChange={(e) => setRedeemCount(e.target.value)} /></div>
                <div className="space-y-2">
                  <Label>{translateText("生效日期")}</Label>
                  <DatePickerInput value={redeemStartsAt} onChange={setRedeemStartsAt} placeholder={translateText("立即生效")} />
                </div>
                <div className="space-y-2">
                  <Label>{translateText("失效日期")}</Label>
                  <DatePickerInput value={redeemExpiresAt} onChange={setRedeemExpiresAt} placeholder={translateText("永久有效")} />
                  <p className="text-xs text-muted-foreground">{translateText("不选择则永久有效。")}</p>
                </div>
                <div className="col-span-2 flex justify-end md:col-span-4"><Button className="w-full sm:w-auto" onClick={submitRedemption} disabled={createRedemptionCodes.isPending}><Gift className="mr-2 h-4 w-4" />{translateText(" 生成兑换码")}</Button></div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <CardTitle>{translateText("兑换码列表")}</CardTitle>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap lg:justify-end">
                  <Select value={redemptionUsageFilter} onValueChange={(value: "all" | "unused" | "used") => setRedemptionUsageFilter(value)}>
                    <SelectTrigger className="w-full sm:w-36">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{translateText("全部")}</SelectItem>
                      <SelectItem value="unused">{translateText("未使用")}</SelectItem>
                      <SelectItem value="used">{translateText("已使用")}</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button type="button" variant="outline" onClick={() => exportRedemptionCodes(filteredRedemptionCodes)} disabled={filteredRedemptionCodes.length === 0}>
                    <Download className="mr-2 h-4 w-4" />{translateText(" 导出当前")}</Button>
                  <Button type="button" variant="outline" onClick={() => exportRedemptionCodes(selectedRedemptionCodes)} disabled={selectedRedemptionCodes.length === 0}>
                    <Download className="mr-2 h-4 w-4" />{translateText(" 导出所选")}</Button>
                  <Button type="button" variant="destructive" onClick={deleteSelectedRedemptionCodes} disabled={selectedRedemptionIds.length === 0 || deleteRedemptionCodes.isPending}>
                    <Trash2 className="mr-2 h-4 w-4" />{translateText(" 删除所选")}</Button>
                </div>
              </CardHeader>
              <CardContent>
                {redemptionCodesLoading ? (
                  <DataSectionLoading label={translateText("正在加载兑换码")} />
                ) : (
                  <>
                <div className="grid gap-3 md:hidden">
                  {filteredRedemptionCodes.map((code: any) => {
                    const content = code.type === "plan" ? translateText("{0} / {1} 天", [code.planName || translateText("套餐 #{0}", [code.planId]), code.durationDays || 30]) : money(code.amountCents);
                    const usage = code.usedAt ? translateText("{0} 于 {1}", [formatUserDisplayLabel(code.usedByUsername || String(code.usedByUserId ?? ""), code.usedByDisplayRemark), dateText(code.usedAt)]) : translateText("未使用");
                    return (
                      <div key={code.id} className="rounded-lg border border-border/50 bg-background/40 p-3">
                        <div className="flex items-start gap-3">
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={selectedRedemptionSet.has(Number(code.id))}
                            onChange={(event) => toggleRedemptionCode(Number(code.id), event.target.checked)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <p className="min-w-0 break-all font-mono text-sm font-medium">{code.code}</p>
                              <Button variant="ghost" size="icon" className="-mr-2 -mt-2 shrink-0 text-destructive" onClick={() => deleteRedemptionCode.mutate({ id: code.id })}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                            <div className="mt-3 space-y-2 border-t border-border/40 pt-3">
                              <MobileInfoRow label={translateText("类型")}><Badge variant="outline">{code.type === "plan" ? translateText("套餐") : translateText("余额")}</Badge></MobileInfoRow>
                              <MobileInfoRow label={translateText("内容")}>{content}</MobileInfoRow>
                              <MobileInfoRow label={translateText("有效期")}>{dateText(code.startsAt)} - {dateText(code.expiresAt)}</MobileInfoRow>
                              <MobileInfoRow label={translateText("使用")}>{usage}</MobileInfoRow>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {filteredRedemptionCodes.length === 0 && (
                    <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{translateText("暂无兑换码")}</div>
                  )}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <Table>
                  <TableHeader><TableRow><TableHead className="w-12"><input type="checkbox" checked={allFilteredRedemptionSelected} onChange={(event) => toggleAllFilteredRedemptionCodes(event.target.checked)} disabled={filteredRedemptionCodes.length === 0} /></TableHead><TableHead>{translateText("兑换码")}</TableHead><TableHead>{translateText("类型")}</TableHead><TableHead>{translateText("内容")}</TableHead><TableHead>{translateText("有效期")}</TableHead><TableHead>{translateText("使用情况")}</TableHead><TableHead className="text-right">{translateText("操作")}</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {filteredRedemptionCodes.map((code: any) => (
                      <TableRow key={code.id}>
                        <TableCell><input type="checkbox" checked={selectedRedemptionSet.has(Number(code.id))} onChange={(event) => toggleRedemptionCode(Number(code.id), event.target.checked)} /></TableCell>
                        <TableCell className="font-mono break-all">{code.code}</TableCell>
                        <TableCell><Badge variant="outline">{code.type === "plan" ? translateText("套餐") : translateText("余额")}</Badge></TableCell>
                        <TableCell>{code.type === "plan" ? translateText("{0} / {1} 天", [code.planName || translateText("套餐 #{0}", [code.planId]), code.durationDays || 30]) : money(code.amountCents)}</TableCell>
                        <TableCell>{dateText(code.startsAt)} - {dateText(code.expiresAt)}</TableCell>
                        <TableCell>{code.usedAt ? translateText("{0} 于 {1}", [formatUserDisplayLabel(code.usedByUsername || String(code.usedByUserId ?? ""), code.usedByDisplayRemark), dateText(code.usedAt)]) : translateText("未使用")}</TableCell>
                        <TableCell className="text-right"><Button variant="ghost" size="icon" className="text-destructive" onClick={() => deleteRedemptionCode.mutate({ id: code.id })}><Trash2 className="h-4 w-4" /></Button></TableCell>
                      </TableRow>
                    ))}
                    {filteredRedemptionCodes.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">{translateText("暂无兑换码")}</TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
                </div>
                  </>
                )}
              </CardContent>
            </Card>
            <PersistentPagination pagination={redemptionPagination} itemName={translateText("个兑换码")} />
          </TabsContent>

          <TabsContent value="discount" className="mt-4 space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><TicketPercent className="h-5 w-5" />{translateText(" 新增折扣码")}</CardTitle>
                <CardDescription>{translateText("购买套餐时抵扣。")}</CardDescription>
              </CardHeader>
              <CardContent className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-4 [&>*]:min-w-0">
                <div className="col-span-2 space-y-2">
                  <Label>{translateText("折扣码")}</Label>
                  <div className="flex gap-2">
                    <Input value={discountCode} onChange={(e) => setDiscountCode(normalizeCodeInput(e.target.value))} placeholder={translateText("例如 SALE2026")} />
                    <Button type="button" variant="outline" onClick={() => setDiscountCode(randomBillingCode("FXD"))}><Shuffle className="mr-2 h-4 w-4" />{translateText(" 随机")}</Button>
                  </div>
                  <p className="text-xs text-muted-foreground">{translateText("可手动填写或随机生成。")}</p>
                </div>
                <div className="space-y-2"><Label>{translateText("类型")}</Label><Select value={discountType} onValueChange={(v: "percent" | "amount") => setDiscountType(v)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="percent">{translateText("百分比")}</SelectItem><SelectItem value="amount">{translateText("固定金额")}</SelectItem></SelectContent></Select></div>
                <div className="space-y-2"><Label>{discountType === "percent" ? translateText("折扣百分比") : translateText("抵扣金额")}</Label><Input type="number" min={1} max={discountType === "percent" ? 100 : undefined} value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} /></div>
                <div className="space-y-2"><Label>{translateText("可用次数")}</Label><Input type="number" min={0} value={discountMaxUses} onChange={(e) => setDiscountMaxUses(e.target.value)} placeholder={translateText("0=不限")} /></div>
                <div className="space-y-2">
                  <Label>{translateText("生效日期")}</Label>
                  <DatePickerInput value={discountStartsAt} onChange={setDiscountStartsAt} placeholder={translateText("立即生效")} />
                </div>
                <div className="space-y-2">
                  <Label>{translateText("失效日期")}</Label>
                  <DatePickerInput value={discountExpiresAt} onChange={setDiscountExpiresAt} placeholder={translateText("永久有效")} />
                </div>
                <div className="col-span-2 space-y-2 md:col-span-4">
                  <Label>{translateText("适用套餐")}</Label>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <button type="button" onClick={() => setDiscountPlanIds([])} className={`rounded-lg border px-3 py-2 text-left text-sm transition-colors ${discountPlanIds.length === 0 ? "border-primary bg-primary/10 text-primary" : "border-border/60 bg-background/60 hover:bg-muted/60"}`}>{translateText("全部套餐")}</button>
                    {plans.map((plan: any) => {
                      const checked = discountPlanIds.includes(Number(plan.id));
                      return (
                        <button key={plan.id} type="button" onClick={() => setDiscountPlanIds((ids) => checked ? ids.filter((id) => id !== Number(plan.id)) : [...ids, Number(plan.id)])} className={`rounded-lg border px-3 py-2 text-left text-sm transition-colors ${checked ? "border-primary bg-primary/10 text-primary" : "border-border/60 bg-background/60 hover:bg-muted/60"}`}>
                          {plan.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="col-span-2 flex justify-end md:col-span-4"><Button className="w-full sm:w-auto" onClick={submitDiscount} disabled={createDiscountCode.isPending}><TicketPercent className="mr-2 h-4 w-4" />{translateText(" 创建折扣码")}</Button></div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle>{translateText("折扣码列表")}</CardTitle></CardHeader>
              <CardContent>
                {discountCodesLoading ? (
                  <DataSectionLoading label={translateText("正在加载折扣码")} />
                ) : (
                  <>
                <div className="grid gap-3 md:hidden">
                  {discountCodes.map((code: any) => {
                    const status = discountStatus(code);
                    const planNames = code.planIds?.length ? code.planIds.map((id: number) => (plans as any[]).find((plan: any) => Number(plan.id) === Number(id))?.name || `#${id}`).join("、") : translateText("全部套餐");
                    return (
                      <div key={code.id} className="rounded-lg border border-border/50 bg-background/40 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <p className="min-w-0 break-all font-mono text-sm font-medium">{code.code}</p>
                          <Button variant="ghost" size="icon" className="-mr-2 -mt-2 shrink-0 text-destructive" onClick={() => deleteDiscountCode.mutate({ id: code.id })}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                        <div className="mt-3 space-y-2 border-t border-border/40 pt-3">
                          <MobileInfoRow label={translateText("优惠")}>{code.discountType === "percent" ? `${code.discountValue}%` : money(code.discountValue)}</MobileInfoRow>
                          <MobileInfoRow label={translateText("套餐")}>{planNames}</MobileInfoRow>
                          <MobileInfoRow label={translateText("状态")}><Badge variant={status === translateText("生效中") ? "default" : "secondary"}>{status}</Badge></MobileInfoRow>
                          <MobileInfoRow label={translateText("次数")}>{code.usedCount || 0} / {code.maxUses || translateText("不限")}</MobileInfoRow>
                          <MobileInfoRow label={translateText("有效期")}>{dateText(code.startsAt)} - {dateText(code.expiresAt)}</MobileInfoRow>
                        </div>
                      </div>
                    );
                  })}
                  {discountCodes.length === 0 && (
                    <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{translateText("暂无折扣码")}</div>
                  )}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <Table>
                  <TableHeader><TableRow><TableHead>{translateText("折扣码")}</TableHead><TableHead>{translateText("优惠")}</TableHead><TableHead>{translateText("适用套餐")}</TableHead><TableHead>{translateText("状态")}</TableHead><TableHead>{translateText("次数")}</TableHead><TableHead>{translateText("有效期")}</TableHead><TableHead className="text-right">{translateText("操作")}</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {discountCodes.map((code: any) => {
                      const status = discountStatus(code);
                      return (
                        <TableRow key={code.id}>
                          <TableCell className="font-mono break-all">{code.code}</TableCell>
                          <TableCell>{code.discountType === "percent" ? `${code.discountValue}%` : money(code.discountValue)}</TableCell>
                          <TableCell>{code.planIds?.length ? code.planIds.map((id: number) => (plans as any[]).find((plan: any) => Number(plan.id) === Number(id))?.name || `#${id}`).join("、") : translateText("全部套餐")}</TableCell>
                          <TableCell><Badge variant={status === translateText("生效中") ? "default" : "secondary"}>{status}</Badge></TableCell>
                          <TableCell>{code.usedCount || 0} / {code.maxUses || translateText("不限")}</TableCell>
                          <TableCell>{dateText(code.startsAt)} - {dateText(code.expiresAt)}</TableCell>
                          <TableCell className="text-right"><Button variant="ghost" size="icon" className="text-destructive" onClick={() => deleteDiscountCode.mutate({ id: code.id })}><Trash2 className="h-4 w-4" /></Button></TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                </div>
                  </>
                )}
              </CardContent>
            </Card>
            <PersistentPagination pagination={discountPagination} itemName={translateText("个折扣码")} />
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
}
