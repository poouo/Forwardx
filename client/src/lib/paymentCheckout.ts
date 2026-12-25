export type CheckoutOrder = {
  outTradeNo: string;
  subject?: string | null;
  payUrl?: string | null;
  qrCode?: string | null;
  paymentType?: string | null;
  paymentNetwork?: string | null;
  paymentAddress?: string | null;
  paymentTokenAmount?: string | null;
  amountCents?: number | null;
  baseAmountCents?: number | null;
  feeAmountCents?: number | null;
  currency?: string | null;
  expiresAt?: Date | string | null;
};

/** Keep the gateway-matched amount intact while always showing at least cents. */
export function formatUsdtAmount(value: number | string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return "0.00";
  const [integer, fraction = ""] = number.toFixed(6).replace(/0+$/, "").split(".");
  return `${integer}.${fraction.padEnd(2, "0")}`;
}

export function paymentRemainingSeconds(expiresAt: CheckoutOrder["expiresAt"], now = Date.now()) {
  if (expiresAt == null) return null;
  const deadline = new Date(expiresAt).getTime();
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : null;
}

export function paymentPageUrl(value?: string | null) {
  try {
    const url = new URL(value || "");
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function isUsdtCheckout(order?: CheckoutOrder | null) {
  return order?.paymentType === "usdt" || !!order?.paymentNetwork || !!order?.paymentAddress;
}

export function checkoutPageUrl(order?: CheckoutOrder | null) {
  return isUsdtCheckout(order) ? null : paymentPageUrl(order?.payUrl);
}

export function paymentQrContent(order: CheckoutOrder) {
  if (isUsdtCheckout(order)) return order.paymentAddress || null;
  return order.qrCode || (order.payUrl && !paymentPageUrl(order.payUrl) ? order.payUrl : null);
}

export function paymentCheckoutState(status?: string) {
  if (status === "completed") return "completed";
  if (status === "paid" || status === "processing") return "processing";
  if (["expired", "failed", "cancelled"].includes(status || "")) return "closed";
  return "pending";
}
