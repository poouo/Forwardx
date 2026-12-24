export const AGENT_REVERSE_GOST_VERSION = "2.2.216";

export const REVERSE_TUNNEL_METHODS = ["nat", "reverse"] as const;
export const TUNNEL_CONNECTION_METHODS = ["forward", ...REVERSE_TUNNEL_METHODS] as const;
export type TunnelConnectionMethod = typeof TUNNEL_CONNECTION_METHODS[number];

export const TUNNEL_CONNECTION_LABELS = {
  forward: "常规连接",
  nat: "内网穿透",
  reverse: "反向连接",
} as const satisfies Record<TunnelConnectionMethod, string>;

export function tunnelConnectionMethod(tunnel: { connectionDirection?: unknown } | null | undefined): TunnelConnectionMethod {
  const method = tunnel?.connectionDirection;
  return REVERSE_TUNNEL_METHODS.find(value => value === method) ?? "forward";
}

export function tunnelConnectionLabel(tunnel: { connectionDirection?: unknown } | null | undefined) {
  return TUNNEL_CONNECTION_LABELS[tunnelConnectionMethod(tunnel)];
}

// Both exit-initiated methods use the existing reverse transport.
export function isReverseTunnel(tunnel: { connectionDirection?: unknown } | null | undefined) {
  return tunnelConnectionMethod(tunnel) !== "forward";
}

export function supportsReverseTunnel(mode: unknown, forwardxVersion: unknown) {
  if (mode === "forwardx") return forwardxVersion === "v1" || forwardxVersion === "v2" || forwardxVersion === "v3";
  return mode === "tls" || mode === "wss" || mode === "tcp" || mode === "mtls" || mode === "mwss" || mode === "mtcp";
}

export function isReverseForwardX(mode: unknown, forwardxVersion: unknown) {
  return mode === "forwardx" && (forwardxVersion === "v1" || forwardxVersion === "v2" || forwardxVersion === "v3");
}

export function isReverseGostMode(mode: unknown) {
  return mode === "tls" || mode === "wss" || mode === "tcp" || mode === "mtls" || mode === "mwss" || mode === "mtcp";
}
