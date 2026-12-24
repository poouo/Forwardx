import type { TunnelConnectionMethod } from "@shared/tunnelDirection";

export function tunnelConnectionBadgeClass(method: TunnelConnectionMethod) {
  return method === "nat"
    ? "border-chart-1/30 bg-chart-1/10 text-chart-1"
    : method === "reverse"
      ? "border-chart-4/30 bg-chart-4/10 text-chart-4"
      : "";
}
