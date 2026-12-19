import { dbBool } from "./dbBoolean";
import { proxyOverrideDisabledReason, proxyOverrideValue, supportsTunnelProxyProtocol } from "../shared/proxyProtocol";

export type GostProxyProtocolMetadata = {
  proxyProtocol: "1" | "2";
};

export type GostTunnelProxyProtocolPlan = {
  entryListener?: GostProxyProtocolMetadata;
  entryHandler?: GostProxyProtocolMetadata;
  exitBridgeReceive?: GostProxyProtocolMetadata;
  exitBridgeSend?: GostProxyProtocolMetadata;
};

export type GostTunnelProxyProtocolOptions = {
  entryReceive: boolean;
  entrySend: boolean;
  exitReceive: boolean;
  exitSend: boolean;
  version: unknown;
};

export type EffectiveTunnelProxyProtocolOptions = {
  entryReceive: boolean;
  entrySend: boolean;
  exitReceive: boolean;
  exitSend: boolean;
  version: 1 | 2;
};

export type ResolvedRuleProxyProtocolOptions = {
  proxyProtocolReceive: boolean;
  proxyProtocolSend: boolean;
  proxyProtocolExitReceive: boolean;
  proxyProtocolExitSend: boolean;
  proxyProtocolVersion: 1 | 2;
};

export function tunnelProxyOverride(rule: any, tunnel: any) {
  return proxyOverrideDisabledReason(tunnel, rule.protocol) ? null : proxyOverrideValue(rule.proxyProtocolOverride);
}

export function resolveRuleProxyProtocolOptions(rule: any, tunnel?: any | null): ResolvedRuleProxyProtocolOptions {
  const protocol = String(rule?.protocol || "").trim().toLowerCase();
  const tcpSupported = protocol === "tcp" || protocol === "both";
  const tunnelSupported = !tunnel || supportsTunnelProxyProtocol(tunnel.mode);
  const enabled = tcpSupported && tunnelSupported;
  // Tunnel switches are the source of truth. Rule columns are only a
  // synchronized snapshot and may be stale after upgrading older panels.
  const source = tunnel || rule || {};
  const override = tunnel && enabled ? tunnelProxyOverride(rule, tunnel) : null;
  if (override !== null) {
    // The internal header carries the real source through the tunnel. Consume
    // it at the bridge so the target sees exactly one header, or none.
    return {
      proxyProtocolReceive: dbBool(source.proxyProtocolReceive),
      proxyProtocolSend: override !== 0,
      proxyProtocolExitReceive: override !== 0,
      proxyProtocolExitSend: override !== 0,
      proxyProtocolVersion: override || (Number(source.proxyProtocolVersion) === 2 ? 2 : 1),
    };
  }
  return {
    proxyProtocolReceive: enabled && dbBool(source.proxyProtocolReceive),
    proxyProtocolSend: enabled && dbBool(source.proxyProtocolSend),
    proxyProtocolExitReceive: enabled && !!tunnel && dbBool(source.proxyProtocolExitReceive),
    proxyProtocolExitSend: enabled && !!tunnel && dbBool(source.proxyProtocolExitSend),
    proxyProtocolVersion: enabled && Number(source.proxyProtocolVersion) === 2 ? 2 : 1,
  };
}

export function gostProxyProtocolMetadata(version: unknown): GostProxyProtocolMetadata {
  // GOST v3.2.6 ignores JSON numbers here because metadata values decode as float64.
  return { proxyProtocol: Number(version) === 2 ? "2" : "1" };
}

export function effectiveTunnelProxyProtocolOptions(options: GostTunnelProxyProtocolOptions): EffectiveTunnelProxyProtocolOptions {
  const entryReceive = options.entryReceive === true;
  const entrySend = options.entrySend === true;
  const exitSend = options.exitSend === true;
  return {
    entryReceive,
    entrySend,
    // The bridge is an implementation detail. When both ends send PROXY,
    // consume the authenticated inner header so its source is not replaced by
    // the bridge's 127.0.0.1 socket address.
    exitReceive: options.exitReceive === true || (entrySend && exitSend),
    exitSend,
    version: Number(options.version) === 2 ? 2 : 1,
  };
}

export function gostTunnelProxyProtocolPlan(options: GostTunnelProxyProtocolOptions): GostTunnelProxyProtocolPlan {
  const effective = effectiveTunnelProxyProtocolOptions(options);
  return {
    entryListener: effective.entryReceive ? gostProxyProtocolMetadata(effective.version) : undefined,
    entryHandler: effective.entrySend ? gostProxyProtocolMetadata(effective.version) : undefined,
    exitBridgeReceive: effective.exitReceive ? gostProxyProtocolMetadata(effective.version) : undefined,
    exitBridgeSend: effective.exitSend ? gostProxyProtocolMetadata(effective.version) : undefined,
  };
}
