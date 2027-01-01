import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import DashboardLayout from "@/components/DashboardLayout";
import DataSectionLoading from "@/components/DataSectionLoading";
import BillingExportButton from "@/components/BillingExportButton";
import PaymentCheckoutDialog from "@/components/PaymentCheckoutDialog";
import PaymentFeeBreakdown from "@/components/PaymentFeeBreakdown";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { paymentRemainingSeconds, type CheckoutOrder } from "@/lib/paymentCheckout";
import { paymentStatusText } from "@/lib/paymentStatus";
import { buildPaymentChoices } from "@/lib/paymentChoices";
import { pollingInterval } from "@/lib/polling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { trpc } from "@/lib/trpc";
import { CheckCircle2, CreditCard, Gift, Package, ReceiptText, RefreshCw, WalletCards } from "lucide-react";
import { useState } from "react";
import { toast } from "@/lib/localizedToast";
import { paymentMethodSupportsCurrency, type PaymentType } from "@shared/paymentMethods";
import type { GmPayNetwork } from "@shared/paymentNetworks";

function money(cents?: number | null, currency = "CNY") {
  return new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency }).format((Number(cents) || 0) / 100);
}

function dateText(value?: string | Date | null) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString(getFormatLocale());
}

function orderTypeText(type?: string | null) {
  if (type === "plan") return translateText("套餐");
  if (type === "test") return translateText("测试");
  return translateText("余额");
}

function paymentMethodText(type?: string | null) {
  if (type === "alipay") return translateText("支付宝");
  if (type === "wxpay") return translateText("微信支付");
  if (type === "stripe") return "Stripe";
  if (type === "paypal") return "PayPal";
  if (type === "usdt" || type === "gmpay") return "USDT";
  return type || "-";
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

export default function Wallet() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const { data: wallet, isLoading: walletLoading } = trpc.billing.me.useQuery(undefined, { placeholderData: (previousData) => previousData });
  const { data: ledger = [], isLoading: ledgerLoading } = trpc.billing.ledger.useQuery({ limit: 150 }, { placeholderData: (previousData) => previousData });
  const { data: billingFeatures } = trpc.billing.featureStatus.useQuery(undefined, { placeholderData: (previousData) => previousData });
  const [pendingOnly, setPendingOnly] = useState(false);
  const paymentPageRequest = usePersistentPageRequest("forwardx.wallet.payments.page");
  const paymentPage = trpc.payment.myOrdersPage.useQuery({ page: paymentPageRequest.page, pageSize: 20, pendingOnly }, {
    refetchInterval: pollingInterval("slow"),
  });
  const paymentPagination = useServerPagination(paymentPage.data?.items || [], paymentPage.data?.totalItems || 0, paymentPageRequest, {
    pageSize: 20, isReady: !!paymentPage.data,
  });
  const { data: availablePaymentMethods = [] } = trpc.payment.availableMethods.useQuery(undefined, { placeholderData: (previousData) => previousData });
  const paymentMethods = availablePaymentMethods.filter(method => paymentMethodSupportsCurrency(method, "CNY"));
  const paymentChoices = buildPaymentChoices(paymentMethods as Array<{ value: string; label: string; networks?: GmPayNetwork[] }>);
  const [rechargeOpen, setRechargeOpen] = useState(false);
  const [checkoutOrder, setCheckoutOrder] = useState<CheckoutOrder | null>(null);
  const [amount, setAmount] = useState("50");
  const [preferredPaymentType, setPaymentType] = useState<PaymentType>("stripe");
  const paymentType = paymentMethods.find(method => method.value === preferredPaymentType)?.value ?? paymentMethods[0]?.value ?? preferredPaymentType;
  const usdtNetworks = (paymentMethods.find(method => method.value === "usdt") as any)?.networks as GmPayNetwork[] | undefined;
  const [usdtNetwork, setUsdtNetwork] = useState<GmPayNetwork | undefined>();
  const selectedUsdtNetwork = usdtNetwork && usdtNetworks?.includes(usdtNetwork) ? usdtNetwork : usdtNetworks?.[0];
  const selectedPaymentChoiceId = paymentType === "usdt" && selectedUsdtNetwork ? `usdt:${selectedUsdtNetwork}` : paymentType;
  const [redeemCode, setRedeemCode] = useState("");

  const createOrder = trpc.payment.createOrder.useMutation({
    onSuccess: (order) => {
      toast.success(translateText("充值订单已创建"));
      setRechargeOpen(false);
      utils.payment.myOrders.invalidate();
      utils.payment.myOrdersPage.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
      setCheckoutOrder(order || null);
    },
    onError: (error) => toast.error(error.message || translateText("创建订单失败")),
  });
  const resumeOrder = trpc.payment.resumeOrder.useMutation({
    onSuccess: setCheckoutOrder,
    onError: error => {
      toast.error(translateText(error.message));
      void utils.payment.myOrdersPage.invalidate();
    },
  });

  const redeem = trpc.billing.redeem.useMutation({
    onSuccess: () => {
      toast.success(translateText("兑换成功"));
      setRedeemCode("");
      utils.billing.me.invalidate();
      utils.billing.ledger.invalidate();
      utils.billing.ledgerPage.invalidate();
      utils.billing.listTransactionsPage.invalidate();
      utils.plans.mySubscriptions.invalidate();
    },
    onError: (error) => toast.error(error.message || translateText("兑换失败")),
  });

  const openRecharge = () => {
    const first = paymentMethods[0]?.value;
    if (first) setPaymentType(first);
    const firstUsdtNetwork = (paymentMethods.find(method => method.value === "usdt") as any)?.networks?.[0];
    if (firstUsdtNetwork) setUsdtNetwork(firstUsdtNetwork);
    setRechargeOpen(true);
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">{translateText("账单中心")}</h1>
          </div>
          <Button onClick={openRecharge}>
            <CreditCard className="mr-2 h-4 w-4" />{translateText("自助充值")}</Button>
        </div>

        <div className={`grid gap-4 ${billingFeatures?.redemptionEnabled ? "md:grid-cols-2" : ""}`}>
          <Card hoverable>
            <CardHeader>
              <CardDescription>{translateText("当前余额")}</CardDescription>
              <AnimatedStatValue
                as={CardTitle}
                value={money(wallet?.balanceCents)}
                loading={walletLoading}
                cacheKey={`wallet.balance.${user?.id || "current"}`}
                fallbackValue={money(0)}
                className="text-4xl"
              />
            </CardHeader>
          </Card>

          {billingFeatures?.redemptionEnabled && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Gift className="h-5 w-5" />{translateText("兑换码")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 sm:flex-row">
                <Input
                  value={redeemCode}
                  onChange={(event) => setRedeemCode(event.target.value.toUpperCase())}
                  placeholder={translateText("输入兑换码")}
                />
                <Button onClick={() => redeem.mutate({ code: redeemCode.trim() })} disabled={!redeemCode.trim() || redeem.isPending}>
                  {redeem.isPending ? <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-2 h-4 w-4" />}{translateText("兑换")}</Button>
              </CardContent>
            </Card>
          )}
        </div>

        <Card>
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <ReceiptText className="h-5 w-5" />{translateText("账单流水")}</CardTitle>
            <BillingExportButton />
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {ledgerLoading ? (
              <DataSectionLoading label={translateText("正在加载账单流水")} />
            ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{translateText("项目")}</TableHead>
                  <TableHead>{translateText("类型")}</TableHead>
                  <TableHead>{translateText("金额")}</TableHead>
                  <TableHead>{translateText("状态")}</TableHead>
                  <TableHead>{translateText("关联信息")}</TableHead>
                  <TableHead>{translateText("时间")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ledger.map((item: any) => {
                  const Icon = ledgerIcon(item);
                  return (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex min-w-56 items-start gap-3">
                          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-muted/30">
                            <Icon className="h-4 w-4 text-muted-foreground" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{item.title}</p>
                            <p className="truncate text-xs text-muted-foreground">{item.description || "-"}</p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell><Badge variant="outline">{item.category}</Badge></TableCell>
                      <TableCell className={ledgerTone(item)}>
                        {item.kind === "subscription" && Number(item.amountCents || 0) === 0 ? "-" : money(item.amountCents, item.currency || "CNY")}
                      </TableCell>
                      <TableCell>
                        <Badge variant={item.status === "completed" || item.status === "paid" || item.status === "active" ? "default" : "secondary"}>
                          {item.statusLabel ? translateText(item.statusLabel) : paymentStatusText(item.status)}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {item.paymentOrderNo || item.tradeNo || (item.planId ? `plan#${item.planId}` : "-")}
                      </TableCell>
                      <TableCell>{dateText(item.createdAt)}</TableCell>
                    </TableRow>
                  );
                })}
                {ledger.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{translateText("暂无账单流水")}</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <WalletCards className="h-5 w-5" />{translateText("余额流水")}</CardTitle>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {walletLoading ? (
              <DataSectionLoading label={translateText("正在加载余额流水")} />
            ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{translateText("类型")}</TableHead>
                  <TableHead>{translateText("金额")}</TableHead>
                  <TableHead>{translateText("余额")}</TableHead>
                  <TableHead>{translateText("说明")}</TableHead>
                  <TableHead>{translateText("时间")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(wallet?.transactions || []).map((tx: any) => (
                  <TableRow key={tx.id}>
                    <TableCell>
                      <Badge variant="outline">{tx.typeLabel || balanceTypeText(tx.type)}</Badge>
                    </TableCell>
                    <TableCell className={Number(tx.amountCents) >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}>
                      {money(tx.amountCents)}
                    </TableCell>
                    <TableCell>{money(tx.balanceAfterCents)}</TableCell>
                    <TableCell>{tx.description || "-"}</TableCell>
                    <TableCell>{dateText(tx.createdAt)}</TableCell>
                  </TableRow>
                ))}
                {(!wallet?.transactions || wallet.transactions.length === 0) && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">{translateText("暂无余额流水")}</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <CreditCard className="h-5 w-5" />{translateText("支付流水")}</CardTitle>
            <Select value={pendingOnly ? "pending" : "all"} onValueChange={value => {
              setPendingOnly(value === "pending");
              paymentPageRequest.setPage(1);
            }}>
              <SelectTrigger className="w-auto min-w-28" aria-label={translateText("订单状态")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{translateText("全部订单")}</SelectItem>
                <SelectItem value="pending">{translateText("待支付")}</SelectItem>
              </SelectContent>
            </Select>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {paymentPage.isPending ? (
              <DataSectionLoading label={translateText("正在加载支付流水")} />
            ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{translateText("订单号")}</TableHead>
                  <TableHead>{translateText("类型")}</TableHead>
                  <TableHead>{translateText("支付方式")}</TableHead>
                  <TableHead>{translateText("金额")}</TableHead>
                  <TableHead>{translateText("状态")}</TableHead>
                  <TableHead>{translateText("时间")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paymentPagination.items.map(order => (
                  <TableRow key={order.id}>
                    <TableCell className="font-mono text-xs">{order.outTradeNo}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{orderTypeText(order.orderType)}</Badge>
                    </TableCell>
                    <TableCell>{paymentMethodText(order.paymentType || order.provider)}</TableCell>
                    <TableCell>{money(order.amountCents, order.currency || "CNY")}</TableCell>
                    <TableCell>
                      <Badge variant={order.status === "completed" || order.status === "paid" ? "default" : "secondary"}>
                        {paymentStatusText(order.status)}
                      </Badge>
                      {order.status === "pending" && (order.payUrl || order.qrCode) && paymentRemainingSeconds(order.expiresAt) !== 0 && (
                        <Button size="sm" variant="link" disabled={resumeOrder.isPending}
                          onClick={() => resumeOrder.mutate({ outTradeNo: order.outTradeNo })}>{translateText("继续支付")}</Button>
                      )}
                    </TableCell>
                    <TableCell>{dateText(order.createdAt)}</TableCell>
                  </TableRow>
                ))}
                {paymentPagination.items.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{translateText(pendingOnly ? "暂无待支付订单" : "暂无支付流水")}</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            )}
            <PersistentPagination pagination={paymentPagination} itemName={translateText("条记录")} />
          </CardContent>
        </Card>

        <PaymentCheckoutDialog order={checkoutOrder} onClose={() => setCheckoutOrder(null)} />
        <Dialog open={rechargeOpen} onOpenChange={setRechargeOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{translateText("自助充值")}</DialogTitle>
              <DialogDescription>{translateText("充值成功后自动入账。")}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>{translateText("充值金额")}</Label>
                <Input type="number" min={0.01} step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label>{translateText("支付方式")}</Label>
                <Select value={selectedPaymentChoiceId} onValueChange={(value) => {
                  const choice = paymentChoices.find((item) => item.id === value);
                  if (!choice) return;
                  setPaymentType(choice.paymentType as PaymentType);
                  if (choice.network) setUsdtNetwork(choice.network);
                }}>
                  <SelectTrigger>
                    <SelectValue placeholder={translateText("选择支付方式")} />
                  </SelectTrigger>
                  <SelectContent>
                    {paymentChoices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <PaymentFeeBreakdown amountCents={Math.max(0, Math.round(Number(amount) * 100) || 0)} paymentType={paymentType} enabled={paymentMethods.length > 0 && Number(amount) > 0} />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setRechargeOpen(false)}>{translateText("取消")}</Button>
              <Button
                onClick={() => createOrder.mutate({ amount: Number(amount), paymentType, ...(paymentType === "usdt" && selectedUsdtNetwork ? { usdtNetwork: selectedUsdtNetwork } : {}), returnPath: "/wallet" })}
                disabled={!amount || paymentMethods.length === 0 || createOrder.isPending}
              >
                {createOrder.isPending ? <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> : <CreditCard className="mr-2 h-4 w-4" />}{translateText("去支付")}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </DashboardLayout>
  );
}
