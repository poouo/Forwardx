// NULL follows the resource, 0 explicitly disables sending.
export type ProxyProtocolOverride = 0 | 1 | 2 | null;

export function proxyOverrideValue(value: unknown): ProxyProtocolOverride {
  if (value === "0" || value === "1" || value === "2") return Number(value) as 0 | 1 | 2;
  return value === 0 || value === 1 || value === 2 ? value : null;
}

const tunnelModes = new Set(["forwardx", "tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);

export function supportsTunnelProxyProtocol(mode: unknown) {
  return tunnelModes.has(String(mode || "").trim().toLowerCase());
}

function enabled(value: unknown) {
  return value === true || value === 1 || value === "1" || value === "true";
}

type Resource = {
  mode?: unknown;
  groupMode?: unknown;
  groupType?: unknown;
  forwardType?: unknown;
  protocol?: unknown;
  proxyProtocolSend?: unknown;
  proxyProtocolExitSend?: unknown;
  proxyProtocolExitReceive?: unknown;
  proxyProtocolVersion?: unknown;
  allowProxyProtocolOverride?: unknown;
};

export function inheritedProxyVersion(resource: Resource | null | undefined, protocol: string): ProxyProtocolOverride {
  if (!resource || protocol === "udp" || resource.groupType === "tunnel") return null;
  const send = enabled(resource.proxyProtocolSend);
  const exitSend = enabled(resource.proxyProtocolExitSend);
  // ForwardX carries source metadata separately. GOST may pass the original
  // header through to the target when its exit bridge does not consume it.
  const sendsToTarget = resource.mode === "forwardx"
    ? send && exitSend
    : resource.mode != null
      ? exitSend || (send && !enabled(resource.proxyProtocolExitReceive))
      : send;
  return sendsToTarget ? (Number(resource.proxyProtocolVersion) === 2 ? 2 : 1) : 0;
}

export function proxyOverrideDisabledReason(resource: Resource | null | undefined, protocol: string) {
  if (protocol !== "tcp" && protocol !== "both") return "纯 UDP 不支持 PROXY Protocol";
  if (!resource) return "请选择支持 PROXY Protocol 的转发资源";
  if (resource.mode != null) {
    if (!supportsTunnelProxyProtocol(resource.mode)) return "当前隧道模式不支持 PROXY Protocol";
  } else {
    if (resource.groupMode === "chain" || resource.groupType === "tunnel") return "当前转发组不支持按规则覆盖";
    if (resource.forwardType !== "gost" && resource.forwardType !== "realm") return "仅 GOST 和 Realm 支持发送 PROXY Protocol";
    if (resource.protocol === "udp") return "纯 UDP 不支持 PROXY Protocol";
  }
  if (!enabled(resource.allowProxyProtocolOverride)) {
    return "管理员未允许覆盖，沿用资源配置";
  }
  return null;
}
