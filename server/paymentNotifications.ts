import { getNotificationAdminRecipients, sendUserNotification } from "./notifications";
import type { PaymentConfig } from "./paymentCore";
import type { PaymentProvider } from "./paymentUrls";

const names: Record<PaymentProvider, string> = {
  easypay: "易支付", alipay: "支付宝", wxpay: "微信支付",
  stripe: "Stripe", paypal: "PayPal", gmpay: "GM Pay (USDT)",
};
type Settings = Pick<PaymentConfig, "channelErrorNotifyEnabled" | "receiptNotifyEnabled">;
type Notice =
  | { kind: "error"; provider: string; stage: "配置" | "下单" | "查单" | "付款校验" | "入账"; outTradeNo?: string }
  | { kind: "receipt"; provider: string; orderType: string; outTradeNo: string; userId: number; amountCents: number; currency: string };

export function createPaymentNotifier(
  recipients: () => Promise<{ id: number }[]> = getNotificationAdminRecipients,
  send = sendUserNotification,
  now = Date.now,
) {
  const lastAlert = new Map<string, number>();
  return async (event: Notice, settings: Settings | (() => Promise<Settings>)) => {
    try {
      if (event.kind === "receipt" && !["balance", "plan"].includes(event.orderType)) return;
      const config = typeof settings === "function" ? await settings() : settings;
      if (!(event.kind === "receipt" ? config.receiptNotifyEnabled : config.channelErrorNotifyEnabled)) return;
      const channel = Object.hasOwn(names, event.provider) ? names[event.provider as PaymentProvider] : "未知渠道";
      // Never forward gateway responses, callback payloads or credentials to a bot.
      const order = event.outTradeNo?.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      const lines = [event.kind === "receipt" ? "收款通知" : "支付渠道异常", `渠道：${channel}`];
      if (order) lines.push(`订单号：${order}`);
      if (event.kind === "error") {
        // Bound repeated failures from scheduled reconciliation without delaying payments.
        const key = channel + event.stage;
        const time = now();
        if (time - (lastAlert.get(key) ?? -Infinity) < 300_000) return;
        lastAlert.set(key, time);
        lines.push(`异常环节：${event.stage}，请查看面板支付日志。`);
      } else {
        const currency = event.currency.toUpperCase().replace(/[^A-Z]/g, "");
        lines.push(`用户 ID：${event.userId}`, `订单类型：${event.orderType === "plan" ? "套餐" : "余额充值"}`,
          `订单实收：${(event.amountCents / 100).toFixed(2)} ${currency}`);
      }
      const message = lines.join("\n");
      await Promise.all((await recipients()).map(async user => send(user, message)));
    } catch {
      console.warn("[Payment] 管理员通知发送失败，请检查通知渠道配置");
    }
  };
}

export const notifyPayment = createPaymentNotifier();
