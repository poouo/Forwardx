import { killByPatternCmd, removeManagedServiceCmd, shQuote } from "./agentActionCommands";
import { normalizeForwardRuleProtocol } from "@shared/forwardTypes";

export const REALM_CONFIG_DIR = "/etc/forwardx/realm";

export function realmTomlString(value: unknown) {
  return JSON.stringify(String(value ?? ""));
}

function serviceProtocolSuffix(protocol: unknown) {
  return normalizeForwardRuleProtocol(protocol, "both");
}

export function realmServiceNameForPort(port: unknown, protocol: unknown) {
  return `forwardx-realm-${serviceProtocolSuffix(protocol)}-${Number(port) || 0}`;
}

function legacyRealmServiceNameForPort(port: unknown) {
  return `forwardx-realm-${Number(port) || 0}`;
}

export function realmConfigPathForPort(port: unknown, protocol: unknown) {
  return `${REALM_CONFIG_DIR}/${realmServiceNameForPort(port, protocol)}.toml`;
}

function legacyRealmConfigPathForPort(port: unknown) {
  return `${REALM_CONFIG_DIR}/${legacyRealmServiceNameForPort(port)}.toml`;
}

export function legacyRealmCleanupCmds(port: unknown, protocol: unknown) {
  const normalized = normalizeForwardRuleProtocol(protocol, "both");
  if (normalized === "udp") return [];
  const serviceName = legacyRealmServiceNameForPort(port);
  const configPath = legacyRealmConfigPathForPort(port);
  return [
    removeManagedServiceCmd(serviceName),
    killByPatternCmd(`[r]ealm .*${configPath}`),
    `rm -f ${shQuote(configPath)} ${shQuote(`${configPath}.sha256`)} 2>/dev/null || true`,
  ];
}

export function socatServiceNameForPort(port: unknown, protocol: unknown) {
  return `forwardx-socat-${serviceProtocolSuffix(protocol)}-${Number(port) || 0}`;
}

function legacySocatServiceNameForPort(port: unknown) {
  return `forwardx-socat-${Number(port) || 0}`;
}

export function legacySocatCleanupCmds(port: unknown, protocol: unknown) {
  const normalized = normalizeForwardRuleProtocol(protocol, "both");
  if (normalized === "udp") return [];
  return [removeManagedServiceCmd(legacySocatServiceNameForPort(port))];
}

export function socatKillByProtocolCmd(port: unknown, protocol: unknown) {
  const normalized = normalizeForwardRuleProtocol(protocol, "both");
  if (normalized === "both") return killByPatternCmd(`[s]ocat.*LISTEN:${Number(port) || 0}`);
  const protoUpper = normalized === "udp" ? "UDP" : "TCP";
  return killByPatternCmd(`[s]ocat.*${protoUpper}[46]?-LISTEN:${Number(port) || 0}`);
}

export function realmGuardConfigPathForPort(port: unknown) {
  return `${REALM_CONFIG_DIR}/forwardx-realm-guard-${Number(port) || 0}.toml`;
}
