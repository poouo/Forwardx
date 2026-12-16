import crypto from "crypto";
import { hashConfig } from "./configAudit";

const AGENT_STATE_SECTION_NAMES = [
  "runningRules",
  "ruleLatencyProbes",
  "tunnelProbes",
  "forwardGroupProbes",
  "hostProbeServices",
  "guardRules",
  "dnsWatch",
] as const;
const AGENT_STATE_SIGNATURE_SCHEMA = "v2";
type AgentStateSectionName = typeof AGENT_STATE_SECTION_NAMES[number];
type AgentStateSignatures = Partial<Record<AgentStateSectionName, string>>;

export function stableActionSignature(actions: any[]) {
  return JSON.stringify(actions.map((action: any) => ({
    op: action?.op || "",
    statusType: action?.statusType || "",
    ruleId: Number(action?.ruleId || 0),
    tunnelId: Number(action?.tunnelId || 0),
    pluginId: String(action?.pluginId || ""),
    forwardType: action?.forwardType || "",
    sourcePort: Number(action?.sourcePort || 0),
    targetIp: String(action?.targetIp || ""),
    targetPort: Number(action?.targetPort || 0),
    protocol: action?.protocol || "",
    commands: action?.commands || [],
    removalCommands: action?.removalCommands || [],
    removalToken: action?.removalToken || "",
    managedConfigs: action?.managedConfigs || [],
    portAccessLimits: action?.portAccessLimits || [],
    ipAccessLimits: action?.ipAccessLimits || [],
    connectionLimits: action?.connectionLimits || [],
    rollbackCommands: action?.rollbackCommands || [],
    preCommands: action?.preCommands || [],
    postCommands: action?.postCommands || [],
    serviceName: action?.serviceName || action?.svcName || "",
    serviceNameExtra: action?.serviceNameExtra || "",
    unit: action?.unit || "",
    unitExtra: action?.unitExtra || "",
    fxp: action?.fxp || null,
    wireGuard: action?.wireGuard || null,
    failover: action?.failover || null,
    forceRuntimeSync: action?.forceRuntimeSync === true,
    requiresMimicEnvironment: action?.requiresMimicEnvironment === true,
  })));
}

function canonicalizeStateSection(value: any): any {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const canonicalValue = canonicalizeStateSection(item);
        return { canonicalValue, sortKey: JSON.stringify(canonicalValue) };
      })
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
      .map(({ canonicalValue }) => canonicalValue);
  }
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc: Record<string, any>, key) => {
        const item = value[key];
        if (typeof item !== "undefined") acc[key] = canonicalizeStateSection(item);
        return acc;
      }, {});
  }
  return value;
}

export function stableStateSignature(value: any) {
  return crypto
    .createHash("sha256")
    .update(`${AGENT_STATE_SIGNATURE_SCHEMA}\n${JSON.stringify(canonicalizeStateSection(value))}`)
    .digest("hex");
}

export function stableDesiredStateHash(actions: any[]) {
  return hashConfig(actions.map((action: any) => {
    const { issuedAt: _issuedAt, configHash: _configHash, ...stableAction } = action || {};
    return stableAction;
  }));
}

export function normalizeAgentStateSignatures(input: any): AgentStateSignatures {
  if (!input || typeof input !== "object") return {};
  const output: AgentStateSignatures = {};
  for (const name of AGENT_STATE_SECTION_NAMES) {
    const value = String(input[name] || "").trim();
    if (/^[a-f0-9]{64}$/i.test(value)) output[name] = value.toLowerCase();
  }
  return output;
}

export function normalizeRuntimeStateSignature(input: any) {
  const value = String(input || "").trim();
  return /^[a-f0-9]{1,128}$/i.test(value) ? value.toLowerCase() : "";
}

export function buildAgentStateResponseSections(sections: Record<AgentStateSectionName, any[]>, clientSignatures: AgentStateSignatures) {
  const signatures: Record<AgentStateSectionName, string> = {} as Record<AgentStateSectionName, string>;
  const payload: Partial<Record<AgentStateSectionName, any[]>> = {};
  for (const name of AGENT_STATE_SECTION_NAMES) {
    const signature = stableStateSignature(sections[name] || []);
    signatures[name] = signature;
    if (clientSignatures[name] !== signature) {
      payload[name] = sections[name] || [];
    }
  }
  return { payload, signatures };
}
