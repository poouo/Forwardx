import { accessLimitSpecs, type AccessLimitSpec } from "./ruleAccessLimits";

export type IPAccessLimitSpec = AccessLimitSpec<"maxIPs">;

export function ipAccessLimitSpecs(rules: any[], limitsForUser: (id: number) => { maxIPs?: number }): IPAccessLimitSpec[] {
  return accessLimitSpecs(rules, limitsForUser, "maxIPs");
}

export function ipAccessLimitAction(specs: IPAccessLimitSpec[], supported: boolean) {
  if (!supported && !specs.length) return null;
  return {
    statusType: "runtime", op: "apply", forwardType: "ip-access-limit-sync",
    sourcePort: 0, targetIp: "", targetPort: 0, protocol: "both", reportStatus: true,
    ipAccessLimits: specs, knownRunning: supported,
    commands: supported ? [] : ["echo 'IP限制未生效：请升级 ForwardX Agent，以支持同时在线 IP 数限制；不会套用旧的单 IP 连接数限制。' >&2; exit 1"],
  };
}
