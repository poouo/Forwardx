import assert from "node:assert/strict";
import test from "node:test";
import { createPaymentNotifier } from "./paymentNotifications";

const receipt = {
  kind: "receipt", provider: "paypal", orderType: "balance", outTradeNo: "FX42",
  userId: 7, amountCents: 123, currency: "usd",
} as const;
const failure = { kind: "error", stage: "查单", provider: "paypal" } as const;
const muted = { receiptNotifyEnabled: false, channelErrorNotifyEnabled: false };

test("payment switches are independent and test orders never send receipts", async () => {
  const messages: string[] = [];
  let reads = 0;
  const notify = createPaymentNotifier(async () => {
    reads++;
    return [{ id: 1 }];
  }, async (_, message) => { messages.push(message); });
  await notify(receipt, muted);
  await notify(failure, muted);
  await notify({ ...receipt, orderType: "test" }, { ...muted, receiptNotifyEnabled: true });
  await notify(failure, { ...muted, receiptNotifyEnabled: true });
  await notify(receipt, { ...muted, channelErrorNotifyEnabled: true });
  assert.equal(reads, 0);
  await notify(receipt, { ...muted, receiptNotifyEnabled: true });
  await notify({ ...receipt, orderType: "plan" }, async () => ({ ...muted, receiptNotifyEnabled: true }));
  assert.equal(messages.length, 2);
  assert.match(messages[0], /余额充值.*1\.23 USD/s);
  assert.match(messages[1], /套餐/);
});

test("channel errors are throttled by provider and stage, delivery failure is isolated", async () => {
  let now = 0;
  const messages: string[] = [];
  const notify = createPaymentNotifier(async () => [{ id: 1 }, { id: 2 }], async (user, message) => {
    if (user.id === 1) throw new Error("mock delivery failure");
    messages.push(message);
  }, () => now);
  const enabled = { ...muted, channelErrorNotifyEnabled: true };
  await notify(failure, enabled);
  await notify(failure, enabled);
  await notify({ ...failure, provider: "stripe" }, enabled);
  await notify({ ...failure, stage: "下单" }, enabled);
  assert.equal(messages.length, 3);
  now += 300_000;
  await notify(failure, enabled);
  assert.equal(messages.length, 4);
});
