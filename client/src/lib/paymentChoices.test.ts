import assert from "node:assert/strict";
import test from "node:test";
import { buildPaymentChoices } from "./paymentChoices";

test("each configured USDT network becomes an independent payment choice", () => {
  assert.deepEqual(buildPaymentChoices([
    { value: "alipay", label: "支付宝" },
    { value: "usdt", label: "USDT", networks: ["tron", "polygon"] as const },
  ]), [
    { id: "alipay", label: "支付宝", paymentType: "alipay" },
    { id: "usdt:tron", label: "USDT (TRON)", paymentType: "usdt", network: "tron" },
    { id: "usdt:polygon", label: "USDT (Polygon)", paymentType: "usdt", network: "polygon" },
  ]);
});
