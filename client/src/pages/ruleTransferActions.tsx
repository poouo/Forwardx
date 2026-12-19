import { proxyOverrideValue } from "@shared/proxyProtocol";
import { t as translateText } from "@/i18n";
import { chunkBatchItems } from "@/lib/batchOperations";
import { RULE_TRANSFER_FILE_KIND, RULE_TRANSFER_FILE_VERSION, RULE_TRANSFER_MAX_IMPORT_COUNT, exportRulePolicy, serializeRuleTransferText, type RuleTransferFileRule } from "@/lib/ruleTransfer";
import { FORWARD_TYPES, type ForwardType } from "@shared/forwardTypes";
import { isForwardChainGroup } from "@/lib/ruleDisplay";

export type RuleProtocol = "tcp" | "udp" | "both";

export type ProxyProtocolVersion = 1 | 2;

export type FailoverStrategy = "fallback" | "round_robin" | "random" | "ip_hash";
export const normalizeFailoverStrategy = (value: unknown): FailoverStrategy => {
  return value === "round_robin" || value === "random" || value === "ip_hash" || value === "fallback"
    ? value
    : "fallback";
};

export function isValidPort(port: number, allowZero = false) {
  return Number.isInteger(port) && port >= (allowZero ? 0 : 1) && port <= 65535;
}

export function isValidTargetHost(value: string) {
  return /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(value.trim());
}

export function normalizeRuleProtocol(value: unknown): RuleProtocol {
  return value === "tcp" || value === "udp" || value === "both" ? value : "both";
}

export function normalizeRuleForwardType(value: unknown): ForwardType {
  return FORWARD_TYPES.includes(value as ForwardType) ? (value as ForwardType) : "iptables";
}

export function getForwardGroupRuleForwardType(group: any | null | undefined, fallback: ForwardType | undefined = "iptables"): ForwardType {
  if (!group) return fallback || "iptables";
  if (!isForwardChainGroup(group) && String(group?.groupType || "") === "tunnel") return "gost";
  return normalizeRuleForwardType(group?.forwardType || fallback);
}

export function normalizePositiveRuleNumber(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeRuleTransferSeconds(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(3600, Math.max(10, Math.round(parsed))) : fallback;
}

export function sanitizeRuleTransferFilePart(value: string) {
  return value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "rules";
}

function splitFailoverTargetLine(line: string) {
  const value = line.trim();
  if (!value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 1 && value[end + 1] === ":") {
      return { targetIp: value.slice(1, end).trim(), targetPort: Number(value.slice(end + 2).trim()) };
    }
    return { error: translateText("IPv6 地址请使用 [地址]:端口 格式") };
  }
  const index = value.lastIndexOf(":");
  if (index <= 0 || index === value.length - 1) return { error: translateText("请按 地址:端口 格式填写") };
  return { targetIp: value.slice(0, index).trim(), targetPort: Number(value.slice(index + 1).trim()) };
}

export function parseRuleFailoverTargets(raw: unknown) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((target: any) => ({
        targetIp: String(target?.targetIp || "").trim(),
        targetPort: Number(target?.targetPort || 0),
      }))
      .filter((target) => target.targetIp && isValidPort(target.targetPort))
      .slice(0, 10);
  } catch {
    return [];
  }
}

export function normalizeProxyProtocolVersion(value: unknown): ProxyProtocolVersion {
  return Number(value) === 2 ? 2 : 1;
}

export function formatFailoverTargetsText(raw: unknown) {
  return parseRuleFailoverTargets(raw)
    .map((target) => `${target.targetIp.includes(":") ? `[${target.targetIp}]` : target.targetIp}:${target.targetPort}`)
    .join("\n");
}

function exportRuleForTransfer(rule: any): RuleTransferFileRule {
  return {
    ...exportRulePolicy(rule),
    name: String(rule?.name || "导入规则"),
    forwardType: normalizeRuleForwardType(rule?.forwardType),
    protocol: normalizeRuleProtocol(rule?.protocol),
    sourcePort: Number(rule?.sourcePort || 0),
    targetIp: String(rule?.targetIp || ""),
    targetPort: Number(rule?.targetPort || 0),
    isEnabled: rule?.isEnabled !== false,
    telegramErrorNotifyEnabled: Boolean(rule?.telegramErrorNotifyEnabled),
    proxyProtocolOverride: proxyOverrideValue(rule?.proxyProtocolOverride),
    proxyProtocolReceive: Boolean(rule?.proxyProtocolReceive),
    proxyProtocolSend: Boolean(rule?.proxyProtocolSend),
    proxyProtocolExitReceive: Boolean(rule?.proxyProtocolExitReceive),
    proxyProtocolExitSend: Boolean(rule?.proxyProtocolExitSend),
    proxyProtocolVersion: normalizeProxyProtocolVersion(rule?.proxyProtocolVersion),
    tcpFastOpen: Boolean(rule?.tcpFastOpen),
    udpOverTcp: Boolean(rule?.udpOverTcp),
    udpOverTcpPort: Number(rule?.udpOverTcpPort || 0),
    failoverEnabled: Boolean(rule?.failoverEnabled),
    failoverStrategy: normalizeFailoverStrategy(rule?.failoverStrategy),
    failoverTargets: parseRuleFailoverTargets(rule?.failoverTargets),
    failoverSeconds: normalizeRuleTransferSeconds(rule?.failoverSeconds, 60),
    recoverSeconds: normalizeRuleTransferSeconds(rule?.recoverSeconds, 120),
    autoFailback: rule?.autoFailback !== false,
  };
}

export function downloadRuleTransferFiles(
  rules: readonly any[],
  scope: Record<string, unknown>,
  fileNameBase: string,
  format: "json" | "text" = "json",
) {
  const chunks = chunkBatchItems(rules, RULE_TRANSFER_MAX_IMPORT_COUNT);
  chunks.forEach((chunk, index) => {
    const payload = {
      kind: RULE_TRANSFER_FILE_KIND,
      version: RULE_TRANSFER_FILE_VERSION,
      exportedAt: new Date().toISOString(),
      scope,
      rules: chunk.map(exportRuleForTransfer),
    };
    const content = format === "text" ? serializeRuleTransferText(payload.rules) : JSON.stringify(payload, null, 2);
    const blob = new Blob([content], { type: format === "text" ? "text/plain;charset=utf-8" : "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const partSuffix = chunks.length > 1 ? `-part-${index + 1}-of-${chunks.length}` : "";
    anchor.href = url;
    anchor.download = `${fileNameBase}${partSuffix}.${format === "text" ? "txt" : "json"}`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 0);
  });
  return chunks.length;
}

export function normalizeFailoverTargetsForSubmit(text: string) {
  const targets: Array<{ targetIp: string; targetPort: number }> = [];
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 10) return { error: translateText("备用出站最多支持 10 个") };
  for (let index = 0; index < lines.length; index += 1) {
    const parsed = splitFailoverTargetLine(lines[index]);
    if (!parsed) continue;
    if ("error" in parsed) return { error: translateText("第 {0} 行：{1}", [index + 1, parsed.error]) };
    const targetIp = parsed.targetIp;
    const targetPort = parsed.targetPort;
    if (!isValidTargetHost(targetIp)) {
      return { error: translateText("第 {0} 行：地址格式不正确", [index + 1]) };
    }
    if (!isValidPort(targetPort)) {
      return { error: translateText("第 {0} 行：端口必须在 1-65535 之间", [index + 1]) };
    }
    targets.push({ targetIp, targetPort });
  }
  return { targets };
}
