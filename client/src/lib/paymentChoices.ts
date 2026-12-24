import { GM_PAY_NETWORK_LABELS, type GmPayNetwork } from "@shared/paymentNetworks";

export type PaymentChoice<T extends { value: string; label: string; networks?: readonly GmPayNetwork[] }> = {
  id: string;
  label: string;
  paymentType: T["value"];
  network?: GmPayNetwork;
};

/** Present each configured USDT chain as its own payment entry. */
export function buildPaymentChoices<T extends { value: string; label: string; networks?: readonly GmPayNetwork[] }>(methods: readonly T[]): PaymentChoice<T>[] {
  return methods.flatMap((method) => method.value === "usdt" && method.networks?.length
    ? method.networks.map((network) => ({
      id: `usdt:${network}`,
      label: `USDT (${network === "tron" ? "TRON" : GM_PAY_NETWORK_LABELS[network]})`,
      paymentType: method.value,
      network,
    }))
    : [{ id: method.value, label: method.label, paymentType: method.value }]);
}
