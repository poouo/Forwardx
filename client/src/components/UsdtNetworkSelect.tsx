import { GM_PAY_NETWORK_LABELS, GM_PAY_NETWORKS, type GmPayNetwork } from "@shared/paymentNetworks";
import { t as translateText } from "@/i18n";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export default function UsdtNetworkSelect({
  networks,
  value,
  onChange,
}: {
  networks?: readonly GmPayNetwork[];
  value?: string;
  onChange: (network: GmPayNetwork) => void;
}) {
  const available = GM_PAY_NETWORKS.filter((network) => networks?.includes(network));
  if (available.length === 0) return null;
  const selected = available.includes(value as GmPayNetwork) ? value as GmPayNetwork : available[0];
  return <div className="space-y-2">
    <Label>{translateText("USDT 网络")}</Label>
    <Select value={selected} onValueChange={(network) => onChange(network as GmPayNetwork)}>
      <SelectTrigger><SelectValue /></SelectTrigger>
      <SelectContent>{available.map((network) => <SelectItem key={network} value={network}>{GM_PAY_NETWORK_LABELS[network]}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}
