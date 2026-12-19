import { Globe, LayoutGrid, List, MapPinned, Rows3 } from "lucide-react";
import PanelViewSwitch from "@/components/PanelViewSwitch";

const views = [
  { value: "compact-card", label: "精简卡片", icon: Rows3 },
  { value: "card", label: "标准卡片", icon: LayoutGrid },
  { value: "table", label: "列表视图", icon: List },
  { value: "map", label: "3D 地球视图", icon: Globe, className: "hidden md:inline-flex" },
  { value: "flat-map", label: "平面地图视图", icon: MapPinned, className: "hidden md:inline-flex" },
] as const;

type HostViewMode = typeof views[number]["value"];

export default function HostViewSelect({ value, onChange }: {
  value: HostViewMode;
  onChange: (value: HostViewMode) => void;
}) {
  return <PanelViewSwitch value={value} options={views} onChange={onChange} className="shrink-0" />;
}
