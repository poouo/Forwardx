export type CheckoutOrder = {
  outTradeNo: string;
  subject?: string | null;
  payUrl?: string | null;
  qrCode?: string | null;
  amountCents?: number | null;
  baseAmountCents?: number | null;
  feeAmountCents?: number | null;
  currency?: string | null;
  expiresAt?: Date | string | null;
};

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

export function paymentQrContent(order: CheckoutOrder) {
  return order.qrCode || (order.payUrl && !paymentPageUrl(order.payUrl) ? order.payUrl : null);
}

export function paymentCheckoutState(status?: string) {
  if (status === "completed") return "completed";
  if (status === "paid" || status === "processing") return "processing";
  if (["expired", "failed", "cancelled"].includes(status || "")) return "closed";
  return "pending";
}
