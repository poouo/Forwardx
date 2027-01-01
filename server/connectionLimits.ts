import { accessLimitSpecs, type AccessLimitSpec } from "./ruleAccessLimits";

export type ConnectionLimitSpec = AccessLimitSpec<"maxConnections">;

export function connectionLimitSpecs(rules: any[], limitsForUser: (id: number) => { maxConnections?: number }): ConnectionLimitSpec[] {
  return accessLimitSpecs(rules, limitsForUser, "maxConnections");
}

export function connectionLimitAction(specs: ConnectionLimitSpec[], supported: boolean) {
  if (!supported && !specs.length) return null;
  return {
    statusType: "runtime", op: "apply", forwardType: "connection-limit-sync",
    sourcePort: 0, targetIp: "", targetPort: 0, protocol: "both", reportStatus: true,
    connectionLimits: specs, knownRunning: supported,
    commands: supported ? [] : ["echo '连接数限制未生效：请升级 ForwardX Agent，节点需要 nftables 和 CAP_NET_ADMIN。' >&2; exit 1"],
  };
}
