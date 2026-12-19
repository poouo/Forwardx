import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { toast } from "@/lib/localizedToast";
import { formatUsdtAmount, paymentCheckoutState, paymentPageUrl, paymentQrContent, paymentRemainingSeconds, type CheckoutOrder } from "@/lib/paymentCheckout";
import { GM_PAY_NETWORK_LABELS, type GmPayNetwork } from "@shared/paymentNetworks";
import { copyTextToClipboard } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Copy, WalletCards } from "lucide-react";

function money(amountCents?: number | null, currency = "CNY") {
  return `${(Number(amountCents || 0) / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

function formatCountdown(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, "0")).join(":");
}

const usdtNetworkWarnings: Record<GmPayNetwork, string> = {
  tron: "仅可转入 TRON（TRC20）网络的 USDT。请勿使用 ERC20、BEP20、Polygon 或其他网络，跨链转账可能无法入账。",
  ethereum: "仅可转入 Ethereum（ERC20）网络的 USDT。请勿使用 TRC20、BEP20、Polygon 或其他网络，跨链转账可能无法入账。",
  bsc: "仅可转入 BNB Smart Chain（BEP20）网络的 USDT。请勿使用 ERC20、TRC20、Polygon 或其他网络，跨链转账可能无法入账。",
  polygon: "仅可转入 Polygon 网络的 USDT。请勿使用 ERC20、TRC20、BEP20 或其他网络，跨链转账可能无法入账。",
  solana: "仅可转入 Solana（SPL）网络的 USDT。请勿使用 EVM 网络或其他网络，跨链转账可能无法入账。",
  aptos: "仅可转入 Aptos 网络的 USDT。请勿使用其他网络，跨链转账可能无法入账。",
  plasma: "仅可转入 Plasma 网络的 USDT。请勿使用其他网络，跨链转账可能无法入账。",
};

export default function PaymentCheckoutDialog({ order, onClose }: { order: CheckoutOrder | null; onClose: () => void }) {
  const utils = trpc.useUtils();
  const handled = useRef<string | null>(null);
  const [qr, setQr] = useState<{ content: string; data?: string; failed?: boolean } | null>(null);
  const [now, setNow] = useState(Date.now);
  const content = order ? paymentQrContent(order) : null;
  const pageUrl = paymentPageUrl(order?.payUrl);
  const usdtNetwork = order?.paymentNetwork as GmPayNetwork | undefined;
  const isUsdt = order?.paymentType === "usdt" || !!usdtNetwork || !!order?.paymentAddress;
  const copyValue = async (value: string) => {
    if (await copyTextToClipboard(value)) toast.success(t("已复制"));
    else toast.error(t("复制失败"));
  };
  const { data, isError } = trpc.payment.queryOrder.useQuery({ outTradeNo: order?.outTradeNo || "" }, {
    enabled: !!order,
    refetchInterval: query => paymentCheckoutState(query.state.data?.status) === "completed" || paymentCheckoutState(query.state.data?.status) === "closed" ? false : 3000,
    refetchIntervalInBackground: false,
    retry: false,
    // A previously cached order status must not be mistaken for a new result.
    staleTime: 0,
  });
  const confirmedState = paymentCheckoutState(data?.status);
  const remaining = paymentRemainingSeconds(order?.expiresAt, now);
  const state = confirmedState === "pending" && remaining === 0 ? "closed" : confirmedState;

  useEffect(() => {
    if (!order?.expiresAt || state !== "pending") return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [order, state]);

  useEffect(() => {
    if (confirmedState === "closed") {
      void utils.payment.myOrders.invalidate();
      void utils.payment.myOrdersPage.invalidate();
      void utils.plans.storeList.invalidate();
    }
  }, [confirmedState, utils]);

  useEffect(() => {
    let active = true;
    setQr(null);
    if (content) QRCode.toDataURL(content, { width: 240, margin: 1 }).then(
      data => { if (active) setQr({ content, data }); },
      () => { if (active) setQr({ content, failed: true }); },
    );
    return () => { active = false; };
  }, [content]);

  useEffect(() => {
    if (!order || state !== "completed" || handled.current === order.outTradeNo) return;
    handled.current = order.outTradeNo;
    toast.success(t("支付成功！"));
    void utils.payment.myOrders.invalidate();
    void utils.payment.myOrdersPage.invalidate();
    void utils.payment.stats.invalidate();
    void utils.billing.me.invalidate();
    void utils.billing.ledger.invalidate();
    void utils.billing.ledgerPage.invalidate();
    void utils.billing.listTransactionsPage.invalidate();
    void utils.plans.mySubscriptions.invalidate();
    void utils.plans.storeList.invalidate();
    onClose();
  }, [order, state, onClose, utils]);

  return <Dialog open={!!order} onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle>{isUsdt && usdtNetwork ? `${t("请使用 USDT 支付")} · ${GM_PAY_NETWORK_LABELS[usdtNetwork]}` : content ? t("扫码支付") : t("去支付")}</DialogTitle>
        <DialogDescription>{order?.subject || t("请使用支付宝或微信扫码完成支付")}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col items-center gap-3 py-2">
        {order && order.amountCents != null && (
          <div className="w-full space-y-1 rounded-md border bg-muted/20 p-3 text-sm">
            {order.feeAmountCents ? <>
              <div className="flex items-center justify-between text-muted-foreground"><span>{t("商品金额")}</span><span>{money(order.baseAmountCents ?? Number(order.amountCents) - Number(order.feeAmountCents), order.currency || "CNY")}</span></div>
              <div className="flex items-center justify-between text-muted-foreground"><span>{t("支付通道费用")}</span><span>{money(order.feeAmountCents, order.currency || "CNY")}</span></div>
            </> : null}
            <div className="flex items-center justify-between font-medium"><span>{t("实付金额")}</span><span>{money(order.amountCents, order.currency || "CNY")}</span></div>
            {isUsdt && order.paymentTokenAmount && <div className="flex items-center justify-between gap-2 font-semibold text-primary"><span>{t("应转 USDT")}</span><span className="flex items-center gap-2"><span>{formatUsdtAmount(order.paymentTokenAmount)} USDT</span><Button type="button" size="sm" variant="ghost" className="h-7 px-2" onClick={() => void copyValue(formatUsdtAmount(order.paymentTokenAmount || ""))}>{t("复制金额")}</Button></span></div>}
          </div>
        )}
        {state === "pending" && order && (remaining !== null || order.expiresAt === null) && (
          <div className="flex w-full items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-sm">
            <span className="text-muted-foreground">{t("剩余支付时间")}</span>
            <span className="font-medium tabular-nums">{remaining === null ? t("无支付时限") : formatCountdown(remaining)}</span>
          </div>
        )}
        {content && state === "pending" && (qr?.content === content && qr.data
          ? <div className="rounded-lg border bg-white p-3"><img src={qr.data} alt={isUsdt ? t("USDT 收款地址二维码") : t("支付二维码")} width={240} height={240} /></div>
          : <p className="text-sm text-muted-foreground">{qr?.content === content && qr.failed ? t("支付二维码生成失败，请重新下单或联系管理员") : t("正在生成支付二维码")}</p>)}
        {isUsdt && order?.paymentAddress && state === "pending" && <div className="w-full space-y-3 rounded-lg border bg-muted/20 p-3">
          <div className="flex items-center gap-2 text-sm font-medium"><WalletCards className="h-4 w-4 text-primary" />{t("USDT 收款地址")}</div>
          <div className="flex items-start gap-2 rounded-md border bg-background p-2">
            <code className="min-w-0 flex-1 break-all text-xs leading-5">{order.paymentAddress}</code>
            <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0" aria-label={t("复制收款地址")} onClick={() => void copyValue(order.paymentAddress || "")}><Copy className="h-4 w-4" /></Button>
          </div>
          {order.paymentTokenAmount && <p className="mt-2 text-xs font-medium text-destructive">{t("请按显示的 USDT 数量精确转账，不要四舍五入或凑整，否则可能无法自动到账。")}</p>}
          {usdtNetwork && <div className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"><p className="font-semibold">{t("转账前请确认网络")}</p><p>{usdtNetworkWarnings[usdtNetwork]}</p><p className="mt-1 font-medium">{t("请确认钱包中选择的网络与上方网络完全一致。")}</p></div>}
        </div>}
        {pageUrl && state === "pending" && <Button asChild><a href={pageUrl} target="_blank" rel="noopener noreferrer">{t("打开支付页")}</a></Button>}
        {!content && !pageUrl && <p className="text-sm text-destructive">{t("支付渠道未返回可用的支付链接，请联系管理员")}</p>}
        <p role="status" className="text-center text-sm text-muted-foreground">
          {state === "processing" ? t("已付款，正在入账，请稍候") : state === "closed" ? t("订单已失效，请重新下单") : isError || data?.reconciliationFailed ? t("支付状态查询失败，正在重试，请勿重复付款") : t("正在等待支付结果……")}
        </p>
        <p className="break-all text-xs text-muted-foreground">{order?.outTradeNo}</p>
      </div>
      <DialogFooter><Button variant="outline" onClick={onClose}>{t("关闭")}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
