import { runtimeBool } from "./agentRuntimePolicy";
import { isReverseTunnel } from "../shared/tunnelDirection";

export function windowsTunnelError(tunnel: any, multiHop = false, version = 3) {
  if (runtimeBool(tunnel.udpOverTcp)) return "Windows Agent 不支持 Mimic，请关闭 UDP 混淆";
  const grouped = multiHop || tunnel.entryGroupId || tunnel.exitGroupId || runtimeBool(tunnel.loadBalanceEnabled);
  if (isReverseTunnel(tunnel) && grouped) return "反向隧道仅支持单入口和单出口";
  if (version < 3 && (isReverseTunnel(tunnel) || grouped)) {
    return "请更新 Windows Agent 以使用反向、多跳或多出口隧道";
  }
  if (!["tcp", "tls", "wss", "mtls", "mwss", "mtcp", "forwardx"].includes(String(tunnel.mode))) {
    return "Windows Agent 仅支持 GOST 或 ForwardX 隧道";
  }
  if (runtimeBool(tunnel.tcpFastOpen)) return "Windows Agent 不支持 TCP Fast Open";
  return "";
}

export function windowsRuleError(rule: Record<string, unknown>, chain = false) {
  if (chain || rule.forwardType !== "gost" || (!rule.tunnelId && (rule.gostMode === "reverse" || rule.gostRelayHost))) {
    return "Windows Agent 支持 GOST 直连、GOST 隧道和 ForwardX 隧道";
  }
  if (runtimeBool(rule.failoverEnabled) || runtimeBool(rule.tcpFastOpen) || runtimeBool(rule.udpOverTcp)) {
    return "Windows Agent 暂不支持出站策略、TCP Fast Open 和 UDP over TCP";
  }
  return "";
}
