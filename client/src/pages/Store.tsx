import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import DashboardLayout from "@/components/DashboardLayout";
import PaymentCheckoutDialog from "@/components/PaymentCheckoutDialog";
import PaymentFeeBreakdown from "@/components/PaymentFeeBreakdown";
import { PlanPurchaseQuantity, planPurchaseQuote, discountQuoteKey } from "@/components/PlanPurchaseQuantity";
import { billingCycleLabel, PlanBillingCycleSelect } from "@/components/PlanBillingCycleSelect";
import { PlanCheckoutBenefits } from "@/components/PlanCheckoutBenefits";
import { planBillingCycles } from "@shared/planPurchase";
import type { CheckoutOrder } from "@/lib/paymentCheckout";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { useUrlTab } from "@/hooks/useUrlTab";
import { planDescription, planResourceText, planPortCountText, planRateLimitText, planTrafficQuotaText } from "@/lib/planDisplay";
import { buildPaymentChoices } from "@/lib/paymentChoices";
import { PlanDetails } from "@/components/PlanDetails";
import { PlanTrafficModeBadge, PlanTrafficResetBadge } from "@/components/PlanTrafficMode";
import { MeteredRuleLimitBadge, ProductStockBadge } from "@/components/ProductStock";
import { productStock } from "@shared/productStock";
import { trpc } from "@/lib/trpc";
import { formatTrafficMultiplier } from "@shared/trafficMultiplier";
import { CheckCircle2, Coins, CreditCard, Lock, Package, RefreshCw, Route, Server, ShoppingBag, TicketPercent, WalletCards } from "lucide-react";
import { useState } from "react";
import { toast } from "@/lib/localizedToast";
import { paymentMethodSupportsCurrency, type PaymentType } from "@shared/paymentMethods";
import type { GmPayNetwork } from "@shared/paymentNetworks";

function money(cents?: number, currency = "CNY") {
  return new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency }).format((cents || 0) / 100);
}

const MILLI_CENTS_PER_CENT = 1000;
const MILLI_CENTS_PER_YUAN = 100000;

function pricePerGbMilliCents(config: any) {
  const milliCents = Math.round(Number(config?.pricePerGbMilliCents || 0));
  if (milliCents > 0) return milliCents;
  return Math.round(Number(config?.pricePerGbCents || 0)) * MILLI_CENTS_PER_CENT;
}

function moneyFromMilliCents(milliCents?: number, currency = "CNY") {
  const yuan = Number(milliCents || 0) / MILLI_CENTS_PER_YUAN;
  return new Intl.NumberFormat(getFormatLocale(), {
    style: "currency",
    currency,
    minimumFractionDigits: yuan > 0 && yuan < 0.01 ? 3 : 2,
    maximumFractionDigits: 3,
  }).format(yuan);
}

const durationOptions = [
  { value: 30, label: translateText("一个月") },
  { value: 90, label: translateText("三个月") },
  { value: 180, label: translateText("半年") },
  { value: 365, label: translateText("一年") },
  { value: 730, label: translateText("两年") },
];

type StoreTab = "plans" | "billing";
const STORE_TABS = ["plans", "billing"] as const;
const STORE_TAB_STORAGE_KEY = "forwardx.store.tab";

function durationLabel(days?: number | null) {
  return durationOptions.find((item) => item.value === Number(days))?.label || translateText("{0} 天", [days || 30]);
}

function billingDescription(config: any) {
  return String(config?.description || "").trim();
}

function effectiveBillingPriceMilliCents(config: any) {
  return Math.round(pricePerGbMilliCents(config) * Number(config.multiplier || 100) / 100);
}

function planBenefitItems(plan: any) {
  const items = [
    Number(plan.portCount) === 0 ? translateText("端口不限") : translateText("连续端口 {0} 个", [plan.portCount || 0]),
    translateText("套餐流量 {0}", [planTrafficQuotaText(plan.trafficLimit)]),
    translateText("限速 {0}", [planRateLimitText(plan.rateLimitMbps)]),
    translateText("规则 {0} · 连接 {1} · IP {2}", [plan.maxRules || translateText("不限"), plan.maxConnections || translateText("不限"), plan.maxIPs || translateText("不限")]),
    translateText("连接数按主机或隧道聚合；IP 数按用户、入口主机共享"),
    translateText("可用资源 {0}", [planResourceText(plan)]),
  ];
  if (planBillingCycles(plan).some(cycle => cycle.durationDays > 30) && Number(plan.trafficLimit || 0) > 0) {
    items.splice(2, 0, plan.trafficResetMode === "one_time"
      ? translateText("有效期内累计使用套餐流量，到期后清零")
      : translateText("购买日起按月重置套餐流量"));
  }
  return items;
}

export function StorePlanCard({
  plan,
  purchasing,
  onBuy,
}: {
  plan: any;
  purchasing?: boolean;
  onBuy: () => void;
}) {
  const description = planDescription(plan);
  const benefits = planBenefitItems(plan);
  const soldOut = productStock(plan).soldOut && !plan.renewalSubscriptionId;
  const cycles = planBillingCycles(plan);
  const periodLabel = cycles.length > 1 ? translateText("多种付款周期") : durationLabel(plan.durationDays);

  return (
    <div className="pearl-hover-card pearl-store-plan flex min-h-[29rem] flex-col overflow-hidden rounded-lg border border-border/40 shadow-sm">
      <div className="h-1.5 bg-gradient-to-r from-primary/45 via-primary/20 to-emerald-500/25" />

      <div className="flex flex-1 flex-col gap-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-md border border-primary/15 bg-primary/10 text-primary">
              <Package className="h-5 w-5" />
            </div>
            <h3 className="line-clamp-1 text-base font-semibold text-foreground">{plan.name}</h3>
            {!description && <p className="mt-2 text-sm leading-6 text-muted-foreground">
              {translateText("订阅后自动开通端口段和可用资源。")}
            </p>}
          </div>
          <Badge variant="outline" className="shrink-0 border-primary/25 bg-primary/5 text-primary">
            {periodLabel}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2"><ProductStockBadge product={plan} /><PlanTrafficModeBadge mode={plan.trafficMode} /><PlanTrafficResetBadge mode={plan.trafficResetMode} /></div>
        {description ? (
          <div className="pearl-store-plan-details flex-1 rounded-md border border-border/40 p-4">
            <PlanDetails description={description} />
          </div>
        ) : (<>
        <div className="grid grid-cols-2 gap-2 rounded-md border border-border/50 bg-muted/25 p-1">
          <div className="rounded-[6px] bg-background/80 px-3 py-2 shadow-sm">
            <div className="text-[11px] font-medium text-muted-foreground">{translateText("周期")}</div>
            <div className="mt-1 truncate text-sm font-semibold text-foreground">{periodLabel}</div>
          </div>
          <div className="rounded-[6px] px-3 py-2">
            <div className="text-[11px] font-medium text-muted-foreground">{translateText("端口")}</div>
            <div className="mt-1 truncate text-sm font-semibold text-foreground">{planPortCountText(plan.portCount)}</div>
          </div>
        </div>

        <div className="pearl-store-plan-details flex-1 rounded-md border border-border/40 p-4">
          <p className="text-sm font-semibold text-foreground">{translateText("套餐权益")}</p>
          <ul className="mt-3 space-y-2.5">
            {benefits.map((item) => (
              <li key={item} className="grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-2 text-xs leading-5 text-muted-foreground">
                <span className="mt-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <CheckCircle2 className="h-3 w-3" />
                </span>
                <span className="break-words">{item}</span>
              </li>
            ))}
          </ul>
        </div>
        </>)}

        <div className="flex flex-col gap-3 border-t border-border/40 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="break-words text-2xl font-semibold tracking-tight text-foreground">
              {money(cycles[0].priceCents, plan.currency)}
            </div>
            <div className="mt-0.5 text-[11px] font-medium text-muted-foreground">
              / {durationLabel(plan.durationDays)}
            </div>
          </div>
          <Button
            className="h-9 shrink-0 px-4"
            onClick={onBuy}
            disabled={purchasing || soldOut}
          >
            <ShoppingBag className="mr-2 h-4 w-4" />{soldOut ? translateText("已售罄") : plan.renewalSubscriptionId ? translateText("续费套餐") : translateText("购买套餐")}</Button>
        </div>
      </div>
    </div>
  );
}

export default function Store() {
  const utils = trpc.useUtils();
  const { data: storeStatus, isLoading: storeStatusLoading } = trpc.plans.storeStatus.useQuery();
  const { data: plans = [], isLoading } = trpc.plans.storeList.useQuery(undefined, { placeholderData: (previousData) => previousData, refetchInterval: 10_000, refetchIntervalInBackground: false });
  const { data: trafficBillingStore, isLoading: trafficBillingLoading } = trpc.trafficBilling.storeResources.useQuery(undefined, {
    enabled: !!storeStatus?.enabled,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    placeholderData: (previousData) => previousData,
  });
  const { data: wallet, isLoading: walletLoading } = trpc.billing.me.useQuery(undefined, { placeholderData: (previousData) => previousData });
  const { data: billingFeatures } = trpc.billing.featureStatus.useQuery();
  const { data: availablePaymentMethods = [] } = trpc.payment.availableMethods.useQuery(undefined, {
    enabled: !!storeStatus?.enabled,
    placeholderData: (previousData) => previousData,
  });
  const [selectedPlan, setSelectedPlan] = useState<any | null>(null);
  const paymentMethods = availablePaymentMethods.filter(method => paymentMethodSupportsCurrency(method, selectedPlan?.currency || "CNY"));
  const paymentChoices = buildPaymentChoices(paymentMethods as Array<{ value: string; label: string; networks?: GmPayNetwork[] }>);
  const [planQuantity, setPlanQuantity] = useState("1");
  const [billingCycleDays, setBillingCycleDays] = useState<number | undefined>();
  const [preferredPaymentType, setPaymentType] = useState<PaymentType>("stripe");
  const paymentType = paymentMethods.find(method => method.value === preferredPaymentType)?.value ?? paymentMethods[0]?.value ?? preferredPaymentType;
  const usdtNetworks = (paymentMethods.find(method => method.value === "usdt") as any)?.networks as GmPayNetwork[] | undefined;
  const [usdtNetwork, setUsdtNetwork] = useState<GmPayNetwork | undefined>();
  const selectedUsdtNetwork = usdtNetwork && usdtNetworks?.includes(usdtNetwork) ? usdtNetwork : usdtNetworks?.[0];
  const selectedPaymentChoiceId = paymentType === "usdt" && selectedUsdtNetwork ? `usdt:${selectedUsdtNetwork}` : paymentType;
  const [payMode, setPayMode] = useState<"gateway" | "balance">("gateway");
  const [discountCode, setDiscountCode] = useState("");
  const [discountPreview, setDiscountPreview] = useState<any | null>(null);
  const [activeTab, setActiveTab] = useUrlTab<StoreTab>({
    values: STORE_TABS,
    defaultValue: "plans",
    storageKey: STORE_TAB_STORAGE_KEY,
  });

  const [checkoutOrder, setCheckoutOrder] = useState<CheckoutOrder | null>(null);

  const createOrder = trpc.payment.createOrder.useMutation({
    onSettled: () => { void utils.plans.storeList.invalidate(); },
    onSuccess: (order) => {
      toast.success(translateText("订单已创建"));
      setSelectedPlan(null);
      utils.payment.myOrdersPage.invalidate();
      utils.plans.mySubscriptions.invalidate();
      utils.billing.me.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
      setCheckoutOrder(order || null);
    },
    onError: (error) => toast.error(error.message || translateText("创建订单失败")),
  });

  const buyWithBalance = trpc.billing.purchasePlanWithBalance.useMutation({
    onSettled: () => { void utils.plans.storeList.invalidate(); },
    onSuccess: (result) => {
      toast.success(translateText(result.extended ? "套餐已续费" : "套餐已购买"));
      setSelectedPlan(null);
      setDiscountCode("");
      setDiscountPreview(null);
      utils.plans.mySubscriptions.invalidate();
      utils.billing.me.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("购买失败")),
  });

  const previewDiscount = trpc.billing.previewDiscount.useMutation({
    onSuccess: (data, variables) => {
      setDiscountPreview({ ...data, quoteKey: discountQuoteKey(variables.planId, variables.amountCents, variables.code) });
      toast.success(translateText("折扣码已应用"));
    },
    onError: (error) => {
      setDiscountPreview(null);
      toast.error(error.message || translateText("折扣码不可用"));
    },
  });

  const buy = (plan: any) => {
    const firstMethod = availablePaymentMethods.find(method => paymentMethodSupportsCurrency(method, plan.currency || "CNY"))?.value;
    if (firstMethod) setPaymentType(firstMethod);
    const firstUsdtNetwork = (availablePaymentMethods.find(method => method.value === "usdt") as any)?.networks?.[0];
    if (firstUsdtNetwork) setUsdtNetwork(firstUsdtNetwork);
    setPayMode(firstMethod || (plan.currency || "CNY").toUpperCase() !== "CNY" ? "gateway" : "balance");
    setDiscountCode("");
    setDiscountPreview(null);
    setPlanQuantity("1");
    setBillingCycleDays(undefined);
    setSelectedPlan(plan);
  };

  const confirmBuy = () => {
    if (!selectedPlan || !purchaseTotals) return;
    const current = plans.find((plan) => plan.id === selectedPlan.id);
    if (!current || (productStock(current).soldOut && !current.renewalSubscriptionId)) return toast.error(translateText("套餐库存不足或已售罄"));
    if (payMode === "balance" || freePurchase) {
      buyWithBalance.mutate({ planId: selectedPlan.id, subscriptionId: selectedPlan.renewalSubscriptionId ?? undefined, quantity: purchaseTotals.quantity, billingCycleDays: selectedCycleDays, discountCode: billingFeatures?.discountEnabled ? discountCode.trim() || undefined : undefined });
      return;
    }
    createOrder.mutate({
      amount: Math.max(0.01, purchaseTotals.priceCents / 100),
      quantity: purchaseTotals.quantity,
      billingCycleDays: selectedCycleDays,
      paymentType,
      ...(paymentType === "usdt" && selectedUsdtNetwork ? { usdtNetwork: selectedUsdtNetwork } : {}),
      planId: selectedPlan.id,
      subscriptionId: selectedPlan.renewalSubscriptionId ?? undefined,
      discountCode: billingFeatures?.discountEnabled ? discountCode.trim() || undefined : undefined,
      returnPath: "/store",
    });
  };

  const selectedCycleDays = billingCycleDays ?? Number(selectedPlan?.durationDays || 0);
  const purchaseCycles = selectedPlan ? planBillingCycles(selectedPlan) : [];
  const permitsMultiple = purchaseCycles.length > 1;
  const purchaseTotals = planPurchaseQuote(selectedPlan, permitsMultiple ? planQuantity : "1", selectedCycleDays);
  const appliedDiscount = billingFeatures?.discountEnabled && discountPreview?.quoteKey === discountQuoteKey(selectedPlan?.id, purchaseTotals?.priceCents, discountCode) ? discountPreview : null;
  const finalAmountCents = appliedDiscount?.finalAmountCents ?? purchaseTotals?.priceCents ?? 0;
  const freePurchase = !!purchaseTotals && finalAmountCents === 0;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="pearl-page-header block">
          <h1 className="text-2xl font-bold tracking-tight">{translateText("商店")}</h1>
        </div>

        {storeStatusLoading && (
          <DataSectionLoading label={translateText("正在加载商店状态")} />
        )}

        {!storeStatusLoading && !storeStatus?.enabled && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Lock className="h-5 w-5" />{translateText(" 商店暂未开启")}</CardTitle>
              <CardDescription>{translateText("请联系管理员开通。")}</CardDescription>
            </CardHeader>
          </Card>
        )}

        {!storeStatusLoading && storeStatus?.enabled && (
          <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as StoreTab)} className="space-y-4">
            <TabsList className="grid h-auto w-full grid-cols-2 sm:w-auto">
              <TabsTrigger value="plans" className="gap-2">
                <Package className="h-4 w-4" />{translateText(" 订阅套餐")}</TabsTrigger>
              <TabsTrigger value="billing" className="gap-2">
                <Coins className="h-4 w-4" />{translateText(" 按量计费")}</TabsTrigger>
            </TabsList>

            <TabsContent value="plans" className="mt-0">
              {isLoading ? (
                <DataSectionLoading label={translateText("正在加载商店套餐")} />
              ) : (
                <AutoAnimateContainer className="standard-card-grid gap-4">
                  {plans.map((plan: any) => (
                    <StorePlanCard
                      key={plan.id}
                      plan={plan}
                      purchasing={createOrder.isPending || buyWithBalance.isPending}
                      onBuy={() => buy(plan)}
                    />
                  ))}
                  {!isLoading && plans.length === 0 && (
                    <Card className="col-span-full">
                      <CardHeader>
                        <CardTitle>{translateText("暂无可购买套餐")}</CardTitle>
                        <CardDescription>{translateText("暂无可用套餐。")}</CardDescription>
                      </CardHeader>
                    </Card>
                  )}
                </AutoAnimateContainer>
              )}
            </TabsContent>

            <TabsContent value="billing" className="mt-0">
              {trafficBillingLoading ? (
                <DataSectionLoading label={translateText("正在加载按量计费资源")} />
              ) : (
                <AutoAnimateContainer className="standard-card-grid gap-4">
                  {(trafficBillingStore?.configs || []).map((config: any) => (
                    <Card key={`${config.resourceType}-${config.resourceId}`} hoverable className="flex flex-col">
                      <CardHeader>
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <CardTitle className="flex min-w-0 items-start gap-2">
                              {config.resourceType === "host" ? <Server className="mt-0.5 h-5 w-5 shrink-0" /> : <Route className="mt-0.5 h-5 w-5 shrink-0" />}
                              <span className="min-w-0 break-words">{config.name || config.resourceName}</span>
                            </CardTitle>
                            {config.name && <p className="mt-1 truncate text-xs text-muted-foreground" title={config.resourceName}>{config.resourceName}</p>}
                            <CardDescription className="mt-2">{translateText("余额可用时可直接在转发规则中使用。")}</CardDescription>
                          </div>
                          <Badge variant="outline">{config.resourceKind || (config.resourceType === "host" ? translateText("历史主机") : config.resourceType === "tunnel" ? translateText("隧道转发") : translateText("转发资源"))}</Badge>
                        </div>
                      </CardHeader>
                      <CardContent className="flex-1 space-y-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <ProductStockBadge product={config} />
                          <MeteredRuleLimitBadge config={config} />
                          {config.currentUserRuleCount > 0 ? <Badge variant="secondary">{translateText("已占用库存")}</Badge> : productStock(config).soldOut && <Badge variant="destructive">{translateText("已售罄")}</Badge>}
                        </div>
                        <div className="text-3xl font-semibold">{moneyFromMilliCents(effectiveBillingPriceMilliCents(config))}<span className="ml-1 text-sm font-normal text-muted-foreground">{translateText("/ 计费 GB")}</span></div>
                        <PlanDetails description={billingDescription(config)}>
                          <div className="grid gap-2 text-sm text-muted-foreground">
                            <div>{translateText("基础单价：")}{moneyFromMilliCents(pricePerGbMilliCents(config))} / GB</div>
                            <div>{translateText("倍率：")}{config.multiplierText || formatTrafficMultiplier(config.multiplier || 100)}</div>
                            <div>{translateText("资源编号：#")}{config.resourceId}</div>
                            <div>{translateText("创建规则时选择该资源，按实际计费流量从余额扣费。")}</div>
                          </div>
                          <div className="rounded-lg border border-border/60 bg-muted/20 p-3 text-sm text-muted-foreground">{translateText("该资源无需购买套餐；账户有余额即可使用。")}</div>
                        </PlanDetails>
                      </CardContent>
                    </Card>
                  ))}
                  {(trafficBillingStore?.configs || []).length === 0 && (
                    <Card className="col-span-full">
                      <CardHeader>
                        <CardTitle>{translateText("暂无公开按量计费资源")}</CardTitle>
                        <CardDescription>{translateText("管理员公开资源后会在这里展示倍率和单价。")}</CardDescription>
                      </CardHeader>
                    </Card>
                  )}
                </AutoAnimateContainer>
              )}
            </TabsContent>
          </Tabs>
        )}

        <PaymentCheckoutDialog order={checkoutOrder} onClose={() => setCheckoutOrder(null)} />

        <Dialog open={!!selectedPlan} onOpenChange={(open) => !open && setSelectedPlan(null)}>
          <DialogContent className="grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-md sm:p-0">
            <DialogHeader className="px-4 pb-3 pt-4 pr-12 sm:px-6 sm:pr-12">
              <DialogTitle className="flex items-center gap-2">
                <CreditCard className="h-5 w-5" />{translateText("选择支付方式")}</DialogTitle>
              <DialogDescription>{translateText("购买 ")}{selectedPlan?.name || translateText("套餐")}{translateText("，金额 ")}{selectedPlan ? money(finalAmountCents, selectedPlan.currency) : "-"}
              </DialogDescription>
            </DialogHeader>
            <div className="dialog-scroll-area grid min-h-0 min-w-0 touch-pan-y auto-rows-max content-start gap-4 overflow-y-auto overscroll-contain px-4 py-2 sm:px-6">
              {selectedPlan && <PlanBillingCycleSelect options={purchaseCycles} value={selectedCycleDays} currency={selectedPlan.currency}
                onChange={(days) => { setBillingCycleDays(days); setDiscountPreview(null); }} disabled={createOrder.isPending || buyWithBalance.isPending} />}
              {permitsMultiple && <PlanPurchaseQuantity value={planQuantity} onChange={(value) => { setPlanQuantity(value); setDiscountPreview(null); }}
                durationDays={selectedCycleDays} valid={!!purchaseTotals} disabled={createOrder.isPending || buyWithBalance.isPending} showTotalDuration={false} />}
              {selectedPlan && <PlanCheckoutBenefits plan={selectedPlan} durationDays={purchaseTotals?.durationDays} quantity={purchaseTotals?.quantity} />}
              {selectedPlan?.renewalSubscriptionId && (
                <p className="text-sm text-muted-foreground">{translateText("已购买同款套餐，本次购买将延长原订阅的有效期。")}</p>
              )}
              <div className="rounded-lg border bg-muted/20 p-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">{translateText("套餐金额")}</span>
                  <span>{purchaseTotals ? money(purchaseTotals.priceCents, selectedPlan?.currency) : "-"}</span>
                </div>
                {appliedDiscount && (
                  <div className="mt-1 flex items-center justify-between text-emerald-600">
                    <span>{translateText("优惠")}</span>
                    <span>-{money(appliedDiscount.discountAmountCents, selectedPlan?.currency)}</span>
                  </div>
                )}
                <div className="mt-2 flex items-center justify-between font-medium">
                  <span>{payMode === "gateway" ? translateText("商品应付") : translateText("应付")}</span>
                  <span>{money(finalAmountCents, selectedPlan?.currency)}</span>
                </div>
                {payMode === "gateway" && <PaymentFeeBreakdown amountCents={finalAmountCents} paymentType={paymentType} currency={selectedPlan?.currency || "CNY"} enabled={paymentMethods.length > 0 && !freePurchase} />}
              </div>
              {billingFeatures?.discountEnabled && (
              <div className="flex gap-2">
                <Input value={discountCode} onChange={(e) => { setDiscountCode(e.target.value.toUpperCase()); setDiscountPreview(null); }} placeholder={translateText("折扣码（可选）")} />
                <Button
                  variant="outline"
                  onClick={() => selectedPlan && purchaseTotals && previewDiscount.mutate({ code: discountCode, amountCents: purchaseTotals.priceCents, planId: selectedPlan.id })}
                  disabled={!purchaseTotals || !discountCode.trim() || previewDiscount.isPending}
                >
                  <TicketPercent className="mr-2 h-4 w-4" />{translateText(" 应用")}</Button>
              </div>
              )}
              {!freePurchase && <div className="grid gap-2">
                {(selectedPlan?.currency || "CNY").toUpperCase() === "CNY" ? <button
                  type="button"
                  onClick={() => setPayMode("balance")}
                  disabled={walletLoading}
                  className={`flex items-center justify-between rounded-lg border px-4 py-3 text-left transition-colors ${
                    payMode === "balance" ? "border-primary bg-primary/10 text-primary" : "border-border/60 bg-background/60 hover:bg-muted/60"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <span className="flex items-center gap-2 font-medium">
                    <WalletCards className="h-4 w-4" />{translateText("余额支付（")}<AnimatedStatValue
                      value={money(wallet?.balanceCents)}
                      loading={walletLoading}
                      cacheKey="store.wallet.balance.inline"
                      fallbackValue={money(0)}
                      className="inline-block align-middle"
                    />
                    ）
                  </span>
                  {payMode === "balance" && <CheckCircle2 className="h-4 w-4" />}
                </button> : null}
                {paymentChoices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    onClick={() => { setPayMode("gateway"); setPaymentType(choice.paymentType as PaymentType); if (choice.network) setUsdtNetwork(choice.network); }}
                    className={`flex items-center justify-between rounded-lg border px-4 py-3 text-left transition-colors ${
                      payMode === "gateway" && selectedPaymentChoiceId === choice.id
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border/60 bg-background/60 hover:bg-muted/60"
                    }`}
                  >
                    <span className="font-medium">{choice.label}</span>
                    {payMode === "gateway" && selectedPaymentChoiceId === choice.id && <CheckCircle2 className="h-4 w-4" />}
                  </button>
                ))}
                {paymentMethods.length === 0 && (
                  <div className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{(selectedPlan?.currency || "CNY").toUpperCase() === "CNY" ? translateText("暂无在线支付方式。") : translateText("当前币种暂无可用支付方式")}</div>
                )}
              </div>}
            </div>
            <DialogFooter className="gap-2 border-t border-border/60 px-4 py-3 sm:px-6">
              <Button variant="outline" onClick={() => setSelectedPlan(null)}>{translateText("取消")}</Button>
              <Button onClick={confirmBuy} disabled={!purchaseTotals || !plans.some((plan) => plan.id === selectedPlan?.id && (!productStock(plan).soldOut || plan.renewalSubscriptionId)) || createOrder.isPending || buyWithBalance.isPending || previewDiscount.isPending || (!freePurchase && (payMode === "gateway" ? paymentMethods.length === 0 : walletLoading))}>
                {(createOrder.isPending || buyWithBalance.isPending) ? <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> : <ShoppingBag className="mr-2 h-4 w-4" />}
                {freePurchase ? translateText("确认购买") : payMode === "balance" ? (walletLoading ? translateText("余额加载中") : translateText("余额购买")) : translateText("去支付")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </DashboardLayout>
  );
}
