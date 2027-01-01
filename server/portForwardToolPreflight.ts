import { isWindowsAgentHost } from "../shared/agentPlatform";
import { type ForwardType } from "../shared/forwardTypes";
import { getAgentToolAvailability } from "./agentToolInventory";
import { hostPolicyBool } from "../shared/hostTrafficPolicy";

export class MissingPortForwardToolError extends Error {
  override name = "MissingPortForwardToolError";
}

export function portForwardToolPreflight(hosts: any[], forwardType: ForwardType) {
  return hosts.map((host) => ({
    hostId:Number(host.id),hostName:String(host.name || ""),forwardType,
    windowsAgent: isWindowsAgentHost(host.osInfo),
    ...(isWindowsAgentHost(host.osInfo) && forwardType !== "gost"
      ? {status:"missing" as const,checkedAt:null}
      : hostPolicyBool(host.isOnline) ? getAgentToolAvailability(Number(host.id), forwardType) : {status:"unknown" as const,checkedAt:null}),
  }));
}

export function missingPortForwardToolMessage(rows: ReturnType<typeof portForwardToolPreflight>, type: ForwardType) {
  const missing = rows.filter((row) => row.status === "missing");
  if (missing.some(row => row.windowsAgent)) return "Windows 主机的端口转发仅支持 GOST（内置转发）";
  return missing.length ? `所选入口缺少转发工具 ${type}：${missing.map((row) => row.hostName || `#${row.hostId}`).join("、")}` : null;
}
