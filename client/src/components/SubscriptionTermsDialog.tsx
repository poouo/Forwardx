import { useState } from "react";
import { billingCycleLabel } from "@/components/PlanBillingCycleSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { t } from "@/i18n";
import { MAX_PLAN_PURCHASE_AMOUNT_CENTS, planBillingCycles, type RenewalPrice } from "@shared/planPurchase";

type TermsChanges = { id: number; trafficLimit?: number; portCount?: number; renewalPrices?: RenewalPrice[] };

export type EditableSubscription = {
  id: number;
  planName: string;
  trafficLimit: number;
  portCount: number;
  priceCents: number;
  durationDays: number;
  currency?: string | null;
  cyclePrices?: string | null;
  renewalPrices?: RenewalPrice[];
};

const bytesPerGB = 1024 ** 3;

export default function SubscriptionTermsDialog({ subscription, pending, onClose, onSave }: {
  subscription: EditableSubscription;
  pending: boolean;
  onClose: () => void;
  onSave: (changes: TermsChanges) => void;
}) {
  const initialTraffic = String(Number(subscription.trafficLimit) / bytesPerGB);
  const initialPortCount = String(subscription.portCount);
  const [traffic, setTraffic] = useState(initialTraffic);
  const [ports, setPorts] = useState(initialPortCount);
  const [prices, setPrices] = useState<Record<number, string>>(() => Object.fromEntries(
    (subscription.renewalPrices ?? []).map(({ durationDays, priceCents }) => [durationDays, (priceCents / 100).toFixed(2)]),
  ));
  const cycles = planBillingCycles({ ...subscription, renewalPrices: undefined });
  const renewalPrices: RenewalPrice[] = [];
  let pricesValid = true;
  for (const { durationDays } of cycles) {
    const value = prices[durationDays]?.trim();
    if (!value) continue;
    const priceCents = Math.round(Number(value) * 100);
    if (!/^\d+(\.\d{1,2})?$/.test(value) || priceCents > MAX_PLAN_PURCHASE_AMOUNT_CENTS) {
      pricesValid = false;
    } else renewalPrices.push({ durationDays, priceCents });
  }
  const originalPrices = new Map((subscription.renewalPrices ?? []).map(price => [price.durationDays, price.priceCents]));
  const pricesChanged = cycles.some(({ durationDays }) => originalPrices.get(durationDays) !== renewalPrices.find(price => price.durationDays === durationDays)?.priceCents);
  const trafficBytes = Math.round(Number(traffic) * bytesPerGB);
  const trafficChanged = traffic !== initialTraffic;
  const parsedPorts = Number(ports);
  const portsChanged = ports !== initialPortCount;
  const trafficValid = !trafficChanged || (traffic.trim() !== "" && Number(traffic) >= 0 && Number.isSafeInteger(trafficBytes) && (Number(traffic) === 0 || trafficBytes > 0));
  const portsValid = /^\d+$/.test(ports.trim()) && parsedPorts <= 65535;
  const canSave = !pending && trafficValid && portsValid && pricesValid && (trafficChanged || portsChanged || pricesChanged);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("编辑订阅")}</DialogTitle>
          <DialogDescription>{subscription.planName} · #{subscription.id}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (!canSave) return;
          onSave({
            id: subscription.id,
            ...(trafficChanged && { trafficLimit: trafficBytes }),
            ...(portsChanged && { portCount: parsedPorts }),
            ...(pricesChanged && { renewalPrices }),
          });
        }}>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label htmlFor="subscription-traffic">{t("流量额度")} (GB)</Label>
              <Input id="subscription-traffic" type="number" min="0" step="any" value={traffic} onChange={(event) => setTraffic(event.target.value)} disabled={pending} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="subscription-ports">{t("端口数")}</Label>
              <Input id="subscription-ports" type="number" min="0" max="65535" step="1" value={ports} onChange={(event) => setPorts(event.target.value)} disabled={pending} />
            </div>
            <p className="col-span-2 text-xs text-muted-foreground">{t("流量额度和端口数填 0 表示不限。")}</p>
          </div>
          <fieldset className="space-y-2" disabled={pending}>
            <legend className="text-sm font-medium">{t("续费价格")} ({subscription.currency || "CNY"})</legend>
            <p className="text-xs text-muted-foreground">{t("留空沿用套餐价格，填 0 表示免费续费。")}</p>
            {cycles.map(({ durationDays, priceCents }) => (
              <div key={durationDays} className="grid grid-cols-[minmax(0,1fr)_minmax(0,9rem)] items-center gap-3">
                <Label htmlFor={`subscription-price-${durationDays}`}>{billingCycleLabel(durationDays)}</Label>
                <Input id={`subscription-price-${durationDays}`} type="number" min="0" max={MAX_PLAN_PURCHASE_AMOUNT_CENTS / 100} step="0.01"
                  value={prices[durationDays] ?? ""} placeholder={(priceCents / 100).toFixed(2)}
                  onChange={(event) => setPrices({ ...prices, [durationDays]: event.target.value })} />
              </div>
            ))}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>{t("取消")}</Button>
            <Button type="submit" disabled={!canSave}>{t(pending ? "保存中..." : "保存")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
