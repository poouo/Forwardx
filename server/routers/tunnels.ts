import { windowsTunnelError } from "../windowsAgent";
import { isWindowsAgentHost } from "../../shared/agentPlatform";
import { supportsTunnelProxyProtocol } from "../../shared/proxyProtocol";
import { dbBool } from "../dbBoolean";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import crypto from "crypto";
import * as db from "../db";
import { afterDatabaseCommit } from "../dbRuntime";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { pushTunnelEndpointRefresh, requireHostAccess } from "./helpers";
import { requireTunnelProtocolEnabled } from "../forwardProtocolSettings";
import * as hopRepo from "../repositories/tunnelRepository";
import { planManualTunnelProbes, queueManualTunnelProbeBatch } from "../tunnelManualProbe";
import { clearTunnelRuntimeStatus } from "../tunnelRuntimeStatus";
import { createQueryCache } from "../queryCache";
import { displayQueries } from "../displayQueryCache";
import { hostGeoForDisplay } from "../hostGeoDisplay";
import { latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyChartBucketSeconds } from "../../shared/latencyHistory";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";
import { isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { isValidHostOrIp } from "../networkAddress";
import { normalizeTrafficMultiplier } from "../../shared/trafficMultiplier";
import {
  releaseHostPortReservations,
  reserveSpecificHostPort,
  type HostPortReservation,
} from "../portReservations";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { normalizeForwardXVersion, normalizeWireGuardVariant, WIREGUARD_VARIANTS, type WireGuardVariant } from "../../shared/forwardTypes";
import { AGENT_REVERSE_GOST_VERSION, isReverseTunnel, supportsReverseTunnel, TUNNEL_CONNECTION_METHODS, tunnelConnectionMethod } from "../../shared/tunnelDirection";
import { reverseGostCertificate } from "../reverseGostTunnel";
import { clearReverseTunnelConnection, getReverseTunnelConnectionStatus } from "../reverseTunnelStatus";
import { isForwardXWireGuardV2, requiredForwardXWireGuardAgentVersion } from "../forwardXWireGuard";
import { normalizeForwardXV3Transport } from "../forwardXTransport";
import { isAgentVersionAtLeast } from "../agentRouteUtils";
import {
  AGENT_FORWARDX_RELAY_FAILOVER_VERSION,
  normalizeTunnelRelayMode,
  tunnelRelayFailoverSupported,
} from "../../shared/tunnelRelay";
import { normalizeExitGroupStrategy } from "../../shared/exitStrategy";
import { assertMimicEnvironment } from "../mimicEnvironment";
import {
  defaultTunnelHostAddress,
  selectTunnelDialAddress,
} from "../tunnelAddressSelection";
import { planManualTunnelTestRefresh } from "../tunnelRuntimePlan";
import {
  filterTunnelFieldsForUser,
  getLinkAccessScope,
  visibleForwardGroupMemberIds,
  type LinkAccessScope,
} from "../linkAccessView";
import {
  buildLinkAvailabilitySummaryIndex,
  publicLinkAvailabilitySummary,
  type LinkAvailabilitySummaryIndex,
} from "../linkAvailabilitySummary";

const tunnelNetworkTypeSchema = z.enum(["public", "private"]);
const tunnelModeSchema = z.enum(["forwardx", "tls", "wss", "tcp", "mtls", "mwss", "mtcp", "nginx_stream"]);
const forwardXVersionSchema = z.enum(["v1", "v2", "v3"]);
const tunnelDirectionInputFields = {
  connectionDirection: z.enum(TUNNEL_CONNECTION_METHODS).optional(),
  reverseConnectHost: z.string().trim().max(253).nullable().optional(),
  reverseListenPort: z.number().int().min(0).max(65535).optional(),
};

async function configureReverseTunnel(options: {
  current?: any;
  next: any;
  entry: any;
  exit: any;
  rules?: any[];
  reservations: HostPortReservation[];
}) {
  const { current, next, entry, exit, rules = [], reservations } = options;
  if (!isReverseTunnel(next)) {
    return { connectionDirection: "forward", reverseConnectHost: null, reverseListenPort: 0, reverseCertPem: null, reverseKeyPem: null };
  }
  if (!supportsReverseTunnel(next.mode, next.forwardxVersion)) {
    throw new Error("当前隧道模式暂不支持反向连接");
  }
  if (next.entryGroupId || next.exitGroupId || next.hopHostIds?.length >= 3 || dbBool(next.loadBalanceEnabled)) {
    throw new Error("反向隧道仅支持单入口和单出口");
  }
  const peerChanged = current && (Number(current.entryHostId) !== Number(entry.id) || Number(current.exitHostId) !== Number(exit.id));
  if (next.mode !== "forwardx" && next.mode !== "tcp" && (!isReverseTunnel(current) || current.mode !== next.mode || peerChanged || next.isEnabled !== false)
    && [entry, exit].some((host) => !isAgentVersionAtLeast(host.agentVersion, AGENT_REVERSE_GOST_VERSION))) {
    throw new Error(`GOST TLS 反向隧道需要将入口和出口 Agent 升级到 ${AGENT_REVERSE_GOST_VERSION} 或更高版本`);
  }
  if (!isReverseTunnel(current)) {
    if (current && await hopRepo.tunnelBelongsToForwardGroup(Number(current.id))) {
      throw new Error("请先从转发组移除此隧道，再切换到反向模式");
    }
    const userIds = [...new Set(rules.filter((rule) => !dbBool(rule.pendingDelete)).map((rule) => Number(rule.userId)))];
    const owners = await Promise.all(userIds.map((userId) => db.getUserById(userId)));
    if (owners.some((user) => user?.role !== "admin")) {
      throw new Error("请先迁移此隧道上的普通用户规则，再切换到反向模式");
    }
  }
  const address = String(next.reverseConnectHost || "").trim().replace(/^\[|\]$/g, "");
  if (!isValidHostOrIp(address || defaultTunnelHostAddress(entry))) throw new Error("入口连接地址无效");
  const hostId = Number(entry.id);
  const port = Number(next.reverseListenPort || 0);
  const previousPort = isReverseTunnel(current) && Number(current.entryHostId) === hostId
    ? Number(current.reverseListenPort || 0) : 0;
  const movingPorts = Number(current?.entryHostId) !== hostId
    ? rules.filter((rule) => dbBool(rule.isEnabled) && !dbBool(rule.pendingDelete)).map((rule) => Number(rule.sourcePort))
    : [];
  const policy = portPolicyFrom(entry);
  let reservation: HostPortReservation | null;
  if (port > 0) {
    if (!isPortAllowedByPolicy(port, policy)) throw new Error(portPolicyErrorMessage(policy, "入口隧道端口"));
    reservation = await reserveSpecificHostPort({
      hostId, port, protocol: "both",
      isUsed: (candidate) => movingPorts.includes(candidate) ? Promise.resolve(true)
        : db.isPortUsedOnHost(hostId, candidate, undefined, "both", candidate === previousPort ? current.id : undefined),
    });
  } else {
    reservation = await hopRepo.reserveTunnelExitPort({ hostId, protocol: "both", reservedPorts: movingPorts });
  }
  if (!reservation) throw new Error(port ? `入口 Agent 端口 ${port} 已被占用或正在分配` : "入口 Agent 已无可用隧道端口");
  reservations.push(reservation);
  const certificate = next.mode !== "forwardx" && next.mode !== "tcp"
    ? await reverseGostCertificate(peerChanged ? undefined : current)
    : { reverseCertPem: null, reverseKeyPem: null };
  return {
    connectionDirection: tunnelConnectionMethod(next),
    reverseConnectHost: address || null,
    reverseListenPort: reservation.port,
    ...(current && (!isReverseTunnel(current) || !current.secret || peerChanged)
      ? { secret: crypto.randomBytes(32).toString("hex") } : {}),
    ...certificate,
  };
}
const forwardXV3TransportSchema = z.enum(["http", "ws", "tls"]);
const FORWARDX_V3_OPTION_KEYS = ["v3Transport", "v3Host", "v3Path", "v3UserAgent", "v3ServerName", "v3Multiplex"] as const;
const forwardXV3InputFields = {
  v3Transport: forwardXV3TransportSchema.nullable().optional(),
  v3Host: z.string().max(4096).nullable().optional(),
  v3Path: z.string().max(4096).nullable().optional(),
  v3UserAgent: z.string().max(512).nullable().optional(),
  v3ServerName: z.string().max(253).nullable().optional(),
  v3Multiplex: z.boolean().nullable().optional(),
};
const proxyProtocolVersionSchema = z.union([z.literal(1), z.literal(2)]);
const tunnelLoadBalanceStrategySchema = z.enum(["none", "round_robin", "random", "least_conn", "ip_hash", "fallback", "latency"]);
const tunnelRelayModeSchema = z.enum(["chain", "failover"]);
const MAX_TUNNEL_HOPS = 10;
const MAX_EXTRA_TUNNEL_EXITS = 4;
const MAX_NGINX_CERT_BYTES = 64 * 1024;
const tunnelQueryCache = createQueryCache(300);

function normalizeTunnelMode(mode: unknown) {
  return String(mode || "").trim().toLowerCase();
}

// Database adapters do not all return booleans in the same representation
// (SQLite commonly yields 0/1 while MySQL may yield strings). Keep runtime
// selection consistent across create/update/reconciliation paths.

export function isExplicitListenPortRequest(
  provided: boolean,
  requestedPort: number,
  currentPort: number,
  explicitHint?: boolean,
) {
  return provided
    && requestedPort > 0
    && (explicitHint === true || (explicitHint === undefined && requestedPort !== currentPort));
}

async function requireForwardXWireGuardAgentVersions(hostIds: number[], variant: WireGuardVariant) {
  const minimumVersion = requiredForwardXWireGuardAgentVersion(variant);
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const hosts = await Promise.all(ids.map(async (id) => ({ id, host: await db.getHostById(id) as any })));
  const unsupported = hosts.filter(({ host }) => (
    !host || !isAgentVersionAtLeast(String(host.agentVersion || ""), minimumVersion)
  ));
  if (unsupported.length === 0) return;
  const labels = unsupported.map(({ id, host }) => host?.name || host?.ip || `主机 ${id}`).slice(0, 5);
  const protocol = variant === "forwardxwg"
    ? "ForwardxWG"
    : variant === "forwardxudp" ? "ForwardX UDP 混淆优化" : "ForwardX V2";
  throw new Error(`${protocol} 需要链路内所有 Agent 升级到 v${minimumVersion} 或更高版本：${labels.join("、")}`);
}

async function requireMimicEnvironmentForHosts(hostIds: number[]) {
  const ids = Array.from(new Set(hostIds
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const hosts = await Promise.all(ids.map((id) => db.getHostById(id)));
  assertMimicEnvironment(hosts.map((host, index) => host || { id: ids[index], isOnline: false }));
}

async function requireForwardXRelayFailoverAgentVersions(hostIds: number[]) {
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const hosts = await Promise.all(ids.map(async (id) => ({ id, host: await db.getHostById(id) as any })));
  const unsupported = hosts.filter(({ host }) => (
    !host || !isAgentVersionAtLeast(String(host.agentVersion || ""), AGENT_FORWARDX_RELAY_FAILOVER_VERSION)
  ));
  if (unsupported.length === 0) return;
  const labels = unsupported.map(({ id, host }) => host?.name || host?.ip || `主机 ${id}`).slice(0, 5);
  throw new Error(`ForwardX 中转故障转移需要入口 Agent 升级到 v${AGENT_FORWARDX_RELAY_FAILOVER_VERSION} 或更高版本：${labels.join("、")}`);
}

function isTunnelForwardXMode(mode: unknown) {
  return normalizeTunnelMode(mode) === "forwardx";
}

function normalizeTunnelRuntimeOptions(input: any, mode: unknown) {
  const proxySupported = supportsTunnelProxyProtocol(mode);
  const forwardxMode = isTunnelForwardXMode(mode);
  const proxyAny = proxySupported && (
    dbBool(input.proxyProtocolReceive) ||
    dbBool(input.proxyProtocolSend) ||
    dbBool(input.proxyProtocolExitReceive) ||
    dbBool(input.proxyProtocolExitSend)
  );
  return {
    allowProxyProtocolOverride: proxySupported && dbBool(input.allowProxyProtocolOverride),
    proxyProtocolReceive: proxySupported && dbBool(input.proxyProtocolReceive),
    proxyProtocolSend: proxySupported && dbBool(input.proxyProtocolSend),
    proxyProtocolExitReceive: proxySupported && dbBool(input.proxyProtocolExitReceive),
    proxyProtocolExitSend: proxySupported && dbBool(input.proxyProtocolExitSend),
    proxyProtocolVersion: proxyAny && Number(input.proxyProtocolVersion) === 2 ? 2 : 1,
    tcpFastOpen: forwardxMode && dbBool(input.tcpFastOpen),
    udpOverTcp: forwardxMode && dbBool(input.udpOverTcp),
  };
}

function forwardXV3OptionsProvided(input: any) {
  return FORWARDX_V3_OPTION_KEYS.some((key) => {
    const value = input?.[key];
    return value !== undefined && value !== null && value !== "";
  });
}

function normalizeForwardXV3HttpText(value: unknown, maxLength: number, label: string) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (text.length > maxLength) throw new Error(`${label} 过长`);
  // The FXP runtime rejects whitespace and control characters in the HTTP-style
  // Host and path of a V3 tunnel, so reject them before persisting.
  if (/[\s\0]/.test(text)) throw new Error(`${label} 不能包含空白字符`);
  return text;
}

function normalizeForwardXV3UserAgent(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (text.length > 512) throw new Error("User-Agent 过长");
  if (/[\r\n\0]/.test(text)) throw new Error("User-Agent 不能包含控制字符");
  return text;
}

function normalizeForwardXV3ServerName(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (text.length > 253) throw new Error("TLS SNI 服务器名称过长");
  if (/[\0\r\n\t /\\]/.test(text)) throw new Error("TLS SNI 服务器名称包含非法字符");
  return text;
}

// V3 transports carry extra outer-transport options. Every entry rule of one
// tunnel reads the same tunnel row, so all entries of one entry-group emit an
// identical V3 options signature as required by the FXP runtime. V3 options
// are only accepted for a v3 ForwardX tunnel; any other mode or version clears
// the columns instead of silently keeping stale values.
function normalizeForwardXV3Options(
  input: any,
  mode: unknown,
  version: unknown,
  provided = forwardXV3OptionsProvided(input),
) {
  const cleared = {
    v3Transport: null,
    v3Host: null,
    v3Path: null,
    v3UserAgent: null,
    v3ServerName: null,
    v3Multiplex: null,
  };
  const v3Tunnel = isTunnelForwardXMode(mode) && normalizeForwardXVersion(version) === "v3";
  if (!v3Tunnel) {
    if (provided) throw new Error("V3 传输选项需要 ForwardX 隧道并选择 V3 版本");
    return cleared;
  }
  const v3Transport = normalizeForwardXV3Transport(input?.v3Transport);
  if (!v3Transport) throw new Error("V3 隧道必须选择 http、ws 或 tls 传输方式");
  const v3ServerName = normalizeForwardXV3ServerName(input?.v3ServerName);
  if (v3ServerName && v3Transport !== "tls") throw new Error("仅 TLS 传输支持 SNI 服务器名称");
  return {
    v3Transport,
    v3Host: normalizeForwardXV3HttpText(input?.v3Host, 4096, "Host"),
    v3Path: normalizeForwardXV3HttpText(input?.v3Path, 4096, "路径"),
    v3UserAgent: normalizeForwardXV3UserAgent(input?.v3UserAgent),
    v3ServerName,
    v3Multiplex: typeof input?.v3Multiplex === "boolean" ? input.v3Multiplex : null,
  };
}

async function validateMimicUdpPort(input: {
  port: unknown;
  exitHostId: number;
  exitHost: any;
  listenPort: number;
  tunnelId?: number;
}) {
  const port = Math.floor(Number(input.port || 0));
  if (!Number.isFinite(port) || port <= 0) return 0;
  if (port > 65535) throw new Error("mimic UDP 端口必须在 1-65535 范围内");
  if (port === input.listenPort) throw new Error("mimic UDP 端口不能与出口监听端口相同");
  const policy = portPolicyFrom(input.exitHost);
  if (!isPortAllowedByPolicy(port, policy)) {
    throw new Error(portPolicyErrorMessage(policy, "mimic UDP 端口"));
  }
  const used = await db.isPortUsedOnHost(input.exitHostId, port, undefined, "udp", input.tunnelId);
  if (used) throw new Error(`mimic UDP 端口 ${port} 已被占用`);
  const tunnelUsed = await hopRepo.isTunnelListenPortUsed(input.exitHostId, port, input.tunnelId);
  if (tunnelUsed) throw new Error(`mimic UDP 端口 ${port} 已被其他隧道占用`);
  return port;
}

async function ensureConfiguredMimicPorts(tunnelId: number) {
  const tunnel = await db.getTunnelById(tunnelId) as any;
  if (!tunnel || !isTunnelForwardXMode(tunnel.mode) || (!dbBool(tunnel.udpOverTcp) && !isForwardXWireGuardV2(tunnel))) return null;
  const [hops, exitNodes] = await Promise.all([
    hopRepo.getTunnelHops(tunnelId),
    hopRepo.getTunnelExitNodes(tunnelId),
  ]);
  return hopRepo.ensureForwardXMimicPorts(tunnel, hops || [], exitNodes || []);
}

function normalizeCertDomain(value: unknown) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (text.length > 253 || /[\s'"<>]/.test(text)) throw new Error("证书域名格式无效");
  return text;
}

function normalizePem(value: unknown, label: string) {
  const text = String(value || "").replace(/\r\n/g, "\n").trim();
  if (!text) return null;
  if (Buffer.byteLength(text, "utf8") > MAX_NGINX_CERT_BYTES) {
    throw new Error(`${label}不能超过 64KB`);
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

function normalizeNginxCertInput(input: { certPem?: unknown; certKeyPem?: unknown }, enabled: boolean) {
  if (!enabled) return { certPem: null, certKeyPem: null };
  const certPem = normalizePem(input.certPem, "Nginx 证书");
  const certKeyPem = normalizePem(input.certKeyPem, "Nginx 私钥");
  if ((certPem && !certKeyPem) || (!certPem && certKeyPem)) {
    throw new Error("Nginx 自定义证书和私钥需要同时填写");
  }
  return { certPem, certKeyPem };
}

async function refreshTunnelRuntimeHosts(tunnelId: number, hostIds: number[], reason: string, options?: { urgent?: boolean }) {
  clearTunnelRuntimeStatus(tunnelId);
  clearReverseTunnelConnection(tunnelId);
  const uniqueHostIds = Array.from(new Set(hostIds.map((hostId) => Number(hostId)).filter((hostId) => Number.isFinite(hostId) && hostId > 0)));
  for (const hostId of uniqueHostIds) {
    pushAgentRefresh(hostId, reason, { urgent: options?.urgent === true });
  }
  appendPanelLog("info", `[Tunnel] refresh runtime tunnel=${tunnelId} reason=${reason} urgent=${options?.urgent === true} hosts=${uniqueHostIds.join(",") || "-"}`);
}

const normalizeTunnelConnect = (connectHost?: string | null) => {
  const host = String(connectHost || "").trim();
  if (!host) return null;
  if (!isValidHostOrIp(host)) throw new Error("指定出口地址无效，请输入有效的 IP 或域名");
  return host;
};

function normalizeTunnelConnectForEndpoint(connectHost: string | null | undefined, networkType: "public" | "private" | undefined, host: any) {
  if (networkType === "private") {
    const privateAddr = getHostPrivateAddress(host);
    if (!privateAddr) throw new Error("出口 Agent 未配置内网IP，无法使用内网 IP 连接");
    return privateAddr;
  }
  const normalized = normalizeTunnelConnect(connectHost);
  if (!normalized) return null;
  // Public mode is the explicit opt-out from the private address selector.
  // Do not retain a stale private/public host string, especially when both
  // configured addresses happen to be identical.
  const privateAddr = getHostPrivateAddress(host);
  const publicAddr = getHostPublicAddress(host);
  if ((privateAddr && normalized === privateAddr) || (publicAddr && normalized === publicAddr)) return null;
  return normalized;
}

const normalizeHopConnectHostsForCompare = (hops: Array<any>) =>
  hops.map((hop, idx) => {
    if (idx === 0) return null;
    const value = typeof hop === "string" || hop === null
      ? hop
      : (hop as any)?.connectHost;
    const text = String(value || "").trim();
    return text || null;
  });

const getTunnelDialHost = (tunnel: any, exit: any) => selectTunnelDialAddress(tunnel, exit);

const getHostPublicAddress = (host: any) => defaultTunnelHostAddress(host);

const getHostIpv6Address = (host: any) =>
  String((host as any)?.ipv6 || "").trim();

function getHostPrivateAddress(host: any) {
  return String((host as any)?.tunnelEntryIp || "").trim();
}

const tunnelLoadBalanceExitSchema = z.object({
  hostId: z.number(),
  connectHost: z.string().max(128).nullable().optional(),
});

function normalizeTunnelLoadBalanceStrategy(value: unknown) {
  const parsed = tunnelLoadBalanceStrategySchema.safeParse(value);
  return parsed.success ? parsed.data : "round_robin";
}

function inheritedExitGroupStrategy(group: any, requested: unknown) {
  if (group && String(group.groupMode || "") === "exit") {
    return normalizeExitGroupStrategy(group.exitStrategy);
  }
  return normalizeTunnelLoadBalanceStrategy(requested);
}

function validateTunnelExitStrategyRuntime(mode: string, strategy: unknown) {
  if (normalizeExitGroupStrategy(strategy) === "latency" && normalizeTunnelMode(mode) !== "forwardx") {
    throw new Error("低延迟优先策略仅支持 ForwardX Runtime，请切换隧道类型或改用其他出口策略");
  }
}

async function validateWindowsTopology(tunnel: any, hopIds: number[], extra: any[], entryGroup: any, exitGroup: any) {
  const ids = new Set<number>([tunnel.entryHostId, tunnel.exitHostId, ...hopIds]);
  for (const member of [...extra, ...(entryGroup?.members || []), ...(exitGroup?.members || [])]) {
    if (dbBool(member.isEnabled, true) && Number(member.hostId) > 0) ids.add(Number(member.hostId));
  }
  if (!(await db.getHostsByIds([...ids])).some(host => isWindowsAgentHost(host.osInfo))) return;
  const error = windowsTunnelError(tunnel, hopIds.length >= 3);
  if (error) throw new Error(error);
}

async function requireEntryGroupAccess(ctx: any, entryGroupId: number | null | undefined, requireEnabled = false) {
  const id = Number(entryGroupId || 0);
  if (!id) return null;
  const group = await db.getForwardGroupById(id) as any;
  if (!group || String(group.groupMode || "failover") !== "entry") throw new Error("入口组不存在或类型不正确");
  if (ctx.user.role !== "admin" && Number(group.userId) !== Number(ctx.user.id)) throw new Error("无权使用此入口组");
  if (requireEnabled && !dbBool(group.isEnabled)) throw new Error("入口组未启用");
  return group;
}

async function requireExitGroupAccess(ctx: any, exitGroupId: number | null | undefined, requireEnabled = false) {
  const id = Number(exitGroupId || 0);
  if (!id) return null;
  const group = await db.getForwardGroupById(id) as any;
  if (!group || String(group.groupMode || "failover") !== "exit") throw new Error("出口组不存在或类型不正确");
  if (ctx.user.role !== "admin" && Number(group.userId) !== Number(ctx.user.id)) throw new Error("无权使用此出口组");
  if (requireEnabled && !dbBool(group.isEnabled)) throw new Error("出口组未启用");
  return group;
}

async function getTunnelEntryTestHostIds(tunnel: any) {
  const ids: number[] = [];
  const pushId = (value: unknown) => {
    const id = Number(value || 0);
    if (!Number.isFinite(id) || id <= 0 || ids.includes(id)) return;
    ids.push(id);
  };
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const group = await db.getForwardGroupById(entryGroupId) as any;
    if (group && dbBool(group.isEnabled) && String(group.groupMode || "") === "entry") {
      const members = [...(group.members || [])]
        .filter((member: any) => member && dbBool(member.isEnabled, true) && member.memberType === "host")
        .sort((a: any, b: any) => Number(a?.priority || 0) - Number(b?.priority || 0));
      for (const member of members) pushId(member.hostId);
    }
  }
  if (ids.length === 0) pushId(tunnel?.entryHostId);
  return ids;
}
function normalizeHopConnectForHost(rawConnectHost: string | null | undefined, host: any) {
  const raw = String(rawConnectHost || "").trim();
  if (!raw) return null;
  const publicAddr = getHostPublicAddress(host);
  const privateAddr = getHostPrivateAddress(host);
  const ipv6Addr = getHostIpv6Address(host);
  const normalized = normalizeTunnelConnect(raw);
  if (privateAddr && normalized === privateAddr) return privateAddr;
  if (ipv6Addr && normalized === ipv6Addr) return ipv6Addr;
  if (publicAddr && normalized === publicAddr) return null;
  if (!privateAddr && !ipv6Addr) return null;
  throw new Error(`主机 ${host?.name || host?.id || ""} 的连接地址只能使用入口地址、已配置的内网IP或IPv6地址`);
}

function normalizeOptionalConnectForHost(rawConnectHost: string | null | undefined, host: any) {
  const raw = String(rawConnectHost || "").trim();
  if (!raw) return null;
  const publicAddr = getHostPublicAddress(host);
  const privateAddr = getHostPrivateAddress(host);
  const ipv6Addr = getHostIpv6Address(host);
  const normalized = normalizeTunnelConnect(raw);
  if (privateAddr && normalized === privateAddr) return privateAddr;
  if (ipv6Addr && normalized === ipv6Addr) return ipv6Addr;
  if (publicAddr && normalized === publicAddr) return null;
  throw new Error(`主机 ${host?.name || host?.id || ""} 的连接地址只能使用入口地址、已配置的内网IP或IPv6地址`);
}

function isHostPrivateConnectHost(connectHost: string | null | undefined, host: any) {
  const privateAddr = getHostPrivateAddress(host);
  return !!privateAddr && String(connectHost || "").trim() === privateAddr;
}

async function normalizeHopConnectHostsForHosts(hopHostIds: number[], hopConnectHosts: Array<string | null>) {
  const next: Array<string | null> = [];
  for (let i = 0; i < hopHostIds.length; i++) {
    if (i === 0) {
      next.push(null);
      continue;
    }
    const hopHost = await db.getHostById(hopHostIds[i]) as any;
    next.push(normalizeHopConnectForHost(hopConnectHosts[i] ?? null, hopHost));
  }
  return next;
}

async function buildExtraExitNodes(ctx: any, options: {
  tunnelId?: number;
  primaryHostId: number;
  blockedHostIds?: number[];
  enabled: boolean;
  mode: string;
  exits?: Array<{ hostId: number; connectHost?: string | null }> | null;
  existingNodes?: any[];
  excludeRuleIds?: number[];
  reservations: HostPortReservation[];
}) {
  if (!options.enabled) return [];
  const raw = Array.isArray(options.exits) ? options.exits : [];
  if (raw.length === 0) throw new Error("开启多出口负载后至少需要添加 1 个额外出口");
  if (raw.length > MAX_EXTRA_TUNNEL_EXITS) throw new Error(`多出口负载最多可额外添加 ${MAX_EXTRA_TUNNEL_EXITS} 个出口`);
  const seen = new Set<number>([
    Number(options.primaryHostId),
    ...(options.blockedHostIds || []).map((id) => Number(id || 0)),
  ].filter((id) => Number.isFinite(id) && id > 0));
  const existingByHost = new Map<number, any>();
  for (const node of options.existingNodes || []) {
    existingByHost.set(Number((node as any).hostId), node);
  }
  const nodes: { seq: number; hostId: number; listenPort: number; connectHost?: string | null; isEnabled: boolean }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const hostId = Number(raw[i]?.hostId || 0);
    if (!Number.isFinite(hostId) || hostId <= 0) throw new Error("请选择有效的额外出口 Agent");
    if (seen.has(hostId)) throw new Error("多出口负载中的出口 Agent 不能重复");
    seen.add(hostId);
    const host = await requireHostAccess(ctx, hostId);
    const connectHost = normalizeOptionalConnectForHost(raw[i]?.connectHost ?? null, host);
    // Each exit Agent owns an independent listener. Never copy the primary
    // Agent's explicit port here: different NAT ranges are expected, and a
    // primary port may be invalid on this host. Existing per-host values are
    // retained only as preferences and revalidated against that host policy.
    const existingNode = existingByHost.get(hostId);
    let listenPort = Number(existingNode?.listenPort || 0);
    const existingResourceId = Number(existingNode?.id || 0);
    const sameTunnelResource = options.tunnelId && existingResourceId > 0 && listenPort > 0
      ? {
        tunnelId: Number(options.tunnelId),
        port: listenPort,
        kind: "extra" as const,
        resourceId: existingResourceId,
      }
      : undefined;
    if (listenPort > 0) {
      // A previously saved extra-exit listener may no longer satisfy the
      // destination Agent's NAT range. Treat it as a preference and repair it
      // transparently.
      const reservation = await hopRepo.reserveTunnelExitPort({
        hostId,
        preferredStart: (host as any)?.portRangeStart,
        preferredEnd: (host as any)?.portRangeEnd,
        currentPort: listenPort,
        excludeRuleIds: options.excludeRuleIds,
        sameTunnelResource,
        excludeTunnelId: options.tunnelId,
        protocol: "both",
      });
      if (!reservation) throw new Error(`出口 Agent ${host?.name || hostId} 已无可用隧道端口`);
      options.reservations.push(reservation);
      listenPort = reservation.port;
    } else {
      const reservation = await hopRepo.reserveTunnelExitPort({
        hostId,
        preferredStart: (host as any)?.portRangeStart,
        preferredEnd: (host as any)?.portRangeEnd,
        currentPort: 0,
        excludeRuleIds: options.excludeRuleIds,
        sameTunnelResource,
        excludeTunnelId: options.tunnelId,
        protocol: "both",
      });
      if (!reservation) throw new Error(`出口 Agent ${host?.name || hostId} 已无可用隧道端口`);
      options.reservations.push(reservation);
      listenPort = reservation.port;
    }
    nodes.push({
      seq: i + 1,
      hostId,
      listenPort,
      connectHost,
      isEnabled: true,
    });
  }
  return nodes;
}

export async function attachTunnelEndpointHosts(tunnels: any[], options: { includeLatencySeries?: boolean } = {}) {
  const hostMap = new Map<number, any>();
  const endpointGroupById = new Map<number, any>();
  const hopHostIdsByTunnel = new Map<number, number[]>();
  const hopConnectHostsByTunnel = new Map<number, Array<string | null>>();
  const extraExitNodesByTunnel = new Map<number, any[]>();
  const hostIds = new Set<number>();
  const endpointGroupIds = new Set<number>();
  for (const tunnel of tunnels) {
    const entryHostId = Number(tunnel.entryHostId || 0);
    const exitHostId = Number(tunnel.exitHostId || 0);
    if (entryHostId > 0) hostIds.add(entryHostId);
    if (exitHostId > 0) hostIds.add(exitHostId);
    const entryGroupId = Number(tunnel.entryGroupId || 0);
    const exitGroupId = Number(tunnel.exitGroupId || 0);
    if (entryGroupId > 0) endpointGroupIds.add(entryGroupId);
    if (exitGroupId > 0) endpointGroupIds.add(exitGroupId);
  }
  await Promise.all(tunnels.map(async (tunnel) => {
    const hops = await hopRepo.getTunnelHops(Number(tunnel.id));
    const hopIds = (hops || []).map((hop: any) => Number(hop.hostId)).filter((id: number) => Number.isFinite(id) && id > 0);
    if (hopIds.length >= 2) {
      hopHostIdsByTunnel.set(Number(tunnel.id), hopIds);
      for (const hostId of hopIds) hostIds.add(hostId);
    }
    const hopConnectHosts = (hops || []).map((hop: any) => {
      const value = String((hop as any).connectHost || "").trim();
      return value ? value : null;
    });
    if (hopConnectHosts.length >= 2) hopConnectHostsByTunnel.set(Number(tunnel.id), hopConnectHosts);
    const extraExitNodes = await hopRepo.getTunnelExitNodes(Number(tunnel.id));
    const normalizedExtraExitNodes = (extraExitNodes || [])
      .map((node: any) => ({
        id: Number(node.id),
        seq: Number(node.seq),
        hostId: Number(node.hostId),
        listenPort: Number(node.listenPort),
        connectHost: String(node.connectHost || "").trim() || null,
        isEnabled: dbBool(node.isEnabled, true),
      }))
      .filter((node: any) => node.hostId > 0);
    if (normalizedExtraExitNodes.length > 0) {
      extraExitNodesByTunnel.set(Number(tunnel.id), normalizedExtraExitNodes);
      for (const node of normalizedExtraExitNodes) hostIds.add(Number(node.hostId));
    }
  }));
  if (endpointGroupIds.size > 0) {
    const endpointGroups = await db.getForwardGroups(undefined, {
      includeRuntime: false,
      ids: Array.from(endpointGroupIds),
    });
    for (const group of endpointGroups as any[]) {
      endpointGroupById.set(Number(group.id), group);
      for (const member of group.members || []) {
        const hostId = Number(member?.hostId || 0);
        if (hostId > 0) hostIds.add(hostId);
      }
    }
  }
  const latestLatencyByTunnel = await db.getLatestTunnelLatencies(tunnels.map((tunnel) => Number(tunnel.id)));
  const latestLatencySeriesByTunnel: Map<number, any[]> = options.includeLatencySeries === false
    ? new Map()
    : await db.getLatestTunnelLatencySeries(tunnels.map((tunnel) => Number(tunnel.id)));
  await Promise.all(Array.from(hostIds).map(async (hostId) => {
    const host = await db.getHostById(hostId);
    if (host) hostMap.set(hostId, hostGeoForDisplay(host));
  }));
  const hostSummary = (host: any) => host ? {
    id: host.id,
    name: host.name,
    ip: host.ip,
    ipv4: (host as any).ipv4,
    ipv6: (host as any).ipv6,
    entryIp: (host as any).entryIp,
    tunnelEntryIp: (host as any).tunnelEntryIp,
    ddnsEnabled: (host as any).ddnsEnabled,
    ddnsDomain: (host as any).ddnsDomain,
    lastDdnsValue: (host as any).lastDdnsValue,
    geoCountryCode: host.geoCountryCode ?? null,
    geoCountryName: host.geoCountryName ?? null,
    geoRegion: host.geoRegion ?? null,
    geoEmoji: host.geoEmoji ?? null,
    isOnline: !!(host as any).isOnline,
    lastHeartbeat: (host as any).lastHeartbeat ?? null,
    portRangeStart: (host as any).portRangeStart,
    portRangeEnd: (host as any).portRangeEnd,
    portAllowlist: (host as any).portAllowlist,
  } : null;
  const groupSummary = (group: any) => group ? {
    id: Number(group.id),
    name: String(group.name || ""),
    groupMode: String(group.groupMode || ""),
    exitStrategy: normalizeExitGroupStrategy(group.exitStrategy),
    domain: group.domain ?? null,
    recordType: group.recordType ?? "A",
    isEnabled: dbBool(group.isEnabled, true),
    lastStatus: group.lastStatus ?? null,
    lastMessage: group.lastMessage ?? null,
    chinaHealthCheckEnabled: dbBool(group.chinaHealthCheckEnabled),
    members: (group.members || []).map((member: any) => ({
      id: Number(member.id),
      groupId: Number(member.groupId),
      memberType: member.memberType,
      hostId: member.hostId ?? null,
      tunnelId: member.tunnelId ?? null,
      priority: Number(member.priority || 0),
      isEnabled: dbBool(member.isEnabled, true),
      chinaHealthStatus: member.chinaHealthStatus ?? null,
      host: hostSummary(hostMap.get(Number(member.hostId || 0))),
    })),
  } : null;
  return tunnels.map((tunnel) => {
    const latestLatency = latestLatencyByTunnel.get(Number(tunnel.id));
    const latestLatencySeries = latestLatencySeriesByTunnel.get(Number(tunnel.id)) || [];
    const fallbackLatency = typeof (tunnel as any).lastLatencyMs === "number" && Number.isFinite((tunnel as any).lastLatencyMs)
      ? Number((tunnel as any).lastLatencyMs)
      : null;
    const fallbackTimeout = !latestLatency && (tunnel as any).lastTestStatus === "failed" && fallbackLatency === null;
    return {
      ...tunnel,
      latestLatencyMs: latestLatency
        ? (latestLatency.isTimeout ? null : latestLatency.latencyMs)
        : fallbackLatency,
      latestLatencyIsTimeout: latestLatency ? latestLatency.isTimeout : fallbackTimeout,
      latestLatencyAt: latestLatency?.recordedAt ?? (tunnel as any).lastTestAt ?? null,
      latestLatencySeries,
      hopHostIds: hopHostIdsByTunnel.get(Number(tunnel.id)) || [],
      hopConnectHosts: hopConnectHostsByTunnel.get(Number(tunnel.id)) || [],
      hopHosts: (hopHostIdsByTunnel.get(Number(tunnel.id)) || [])
        .map((hostId) => hostSummary(hostMap.get(Number(hostId))))
        .filter(Boolean),
      loadBalanceExits: (extraExitNodesByTunnel.get(Number(tunnel.id)) || [])
        .map((node) => ({
          ...node,
          host: hostSummary(hostMap.get(Number(node.hostId))),
        })),
      entryHost: hostSummary(hostMap.get(Number(tunnel.entryHostId || 0))),
      exitHost: hostSummary(hostMap.get(Number(tunnel.exitHostId || 0))),
      entryGroup: groupSummary(endpointGroupById.get(Number(tunnel.entryGroupId || 0))),
      exitGroup: groupSummary(endpointGroupById.get(Number(tunnel.exitGroupId || 0))),
    };
  });
}

async function getTunnelDeleteImpact(tunnelId: number) {
  const rules = ((await db.getForwardRulesByTunnel(tunnelId)) as any[])
    .filter((rule) => !dbBool(rule?.pendingDelete));
  return {
    forwardRuleCount: rules.length,
    forwardRules: rules.slice(0, 8).map((rule) => ({
      id: Number(rule.id),
      name: String(rule.name || `规则 #${rule.id}`),
      sourcePort: Number(rule.sourcePort || 0),
      targetIp: String(rule.targetIp || ""),
      targetPort: Number(rule.targetPort || 0),
    })),
  };
}

function visibleTunnelQueryScope(
  user: { id: number; role: string },
  accessScope: LinkAccessScope | null,
  forUse = false,
) {
  if (user.role === "admin") return {} as { ownerUserId?: number; allowedTunnelIds?: number[] };
  return {
    ownerUserId: user.id,
    allowedTunnelIds: Array.from(
      (forUse ? accessScope?.useTunnelIds : null) || accessScope?.tunnelIds || [],
    ),
  };
}

export async function canAccessTunnelRecord(tunnel: any, user: { id: number; role: string }) {
  if (user.role === "admin") return true;
  if (isReverseTunnel(tunnel)) return false;
  if (Number(tunnel?.userId) === Number(user.id)) return true;
  const accessScope = await getLinkAccessScope(user);
  return !!accessScope?.tunnelIds.has(Number(tunnel?.id));
}
function compactTunnelForUse(tunnel: any) {
  const { certPem, certKeyPem, secret, ...rest } = tunnel || {};
  return rest;
}

function attachTunnelAvailability(tunnels: any[], availabilityIndex: LinkAvailabilitySummaryIndex) {
  return tunnels.map(({ reverseCertPem, reverseKeyPem, ...tunnel }) => ({
    ...tunnel,
    reverseConnectionStatus: getReverseTunnelConnectionStatus(tunnel),
    availability: publicLinkAvailabilitySummary(
      availabilityIndex.tunnelAvailabilityById.get(Number(tunnel.id)),
    ),
  }));
}

function availabilityIndexForHydratedTunnels(tunnels: any[]) {
  const groups = Array.from(new Map(tunnels.flatMap((tunnel) => [tunnel.entryGroup, tunnel.exitGroup])
    .filter(Boolean)
    .map((group) => [Number(group.id), group])).values());
  return buildLinkAvailabilitySummaryIndex({ tunnels, groups });
}

function tunnelForUser(tunnel: any, accessScope: LinkAccessScope | null, compact = false) {
  if (accessScope) return filterTunnelFieldsForUser(tunnel, accessScope);
  return compact ? compactTunnelForUse(tunnel) : tunnel;
}

function relatedGroupsForUser(
  groups: any[],
  accessScope: LinkAccessScope | null,
  availabilityIndex: LinkAvailabilitySummaryIndex,
) {
  const visible = accessScope
    ? groups.filter((group) => accessScope.groupIds.has(Number(group.id)))
    : groups;
  const withAvailability = visible.map((group) => ({
    ...group,
    availability: publicLinkAvailabilitySummary(
      availabilityIndex.groupAvailabilityById.get(Number(group.id)),
      visibleForwardGroupMemberIds(group, accessScope),
    ),
  }));
  return accessScope
    ? db.filterForwardGroupFieldsForUse(withAvailability, accessScope)
    : withAvailability;
}

export const tunnelsRouter = router({
  sectionCounts: protectedProcedure
    .input(z.object({ search: z.string().trim().max(200).optional().default("") }))
    .query(async ({ input, ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const scope = visibleTunnelQueryScope(ctx.user, accessScope);
      const [tunnelCount, groups] = await Promise.all([
        db.getTunnelListCount({ ...scope, search: input.search }),
        db.getForwardGroupModeCounts({
          allowedGroupIds: accessScope ? Array.from(accessScope.groupIds) : undefined,
          search: input.search,
        }),
      ]);
      return { tunnels: tunnelCount, ports: groups.port, chains: groups.chain,
        groups: groups.failover, entries: groups.entry, exits: groups.exit };
    }),
  list: protectedProcedure.query(async ({ ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const scope = visibleTunnelQueryScope(ctx.user, accessScope);
      const tunnels = await db.getTunnelOptionRows(scope.ownerUserId, scope.allowedTunnelIds);
      const hydrated = await attachTunnelEndpointHosts(tunnels as any[]);
      const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
      return attachTunnelAvailability(hydrated, availabilityIndex)
        .map((tunnel) => tunnelForUser(tunnel, accessScope));
    }),
    options: protectedProcedure.query(async ({ ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const scope = visibleTunnelQueryScope(ctx.user, accessScope, true);
      const tunnelRows = await db.getTunnelOptionRows(scope.ownerUserId, scope.allowedTunnelIds);
      const usableTunnelIds = accessScope?.useTunnelIds || accessScope?.tunnelIds;
      const tunnels = usableTunnelIds
        ? (tunnelRows as any[]).filter((tunnel) => usableTunnelIds.has(Number(tunnel.id)))
        : tunnelRows;
      const hydrated = await attachTunnelEndpointHosts(tunnels as any[], { includeLatencySeries: false });
      const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
      return attachTunnelAvailability(hydrated, availabilityIndex)
        .map((tunnel) => tunnelForUser(tunnel, accessScope, true));
    }),
    listPage: protectedProcedure
      .input(z.object({
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().min(1).max(100).default(12),
        search: z.string().trim().max(200).optional().default(""),
      }))
      .query(async ({ input, ctx }) => {
        const accessScope = await getLinkAccessScope(ctx.user);
        const scope = visibleTunnelQueryScope(ctx.user, accessScope);
        const pageData = await db.getTunnelsPage({ ...input, ...scope });
        const hydratedItems = await attachTunnelEndpointHosts(pageData.items as any[]);
        const availabilityIndex = availabilityIndexForHydratedTunnels(hydratedItems);
        const visibleItems = attachTunnelAvailability(hydratedItems, availabilityIndex)
          .map((tunnel) => tunnelForUser(tunnel, accessScope));
        const visibleIds = visibleItems.map((tunnel: any) => Number(tunnel.id)).sort((a, b) => a - b);
        const trafficByTunnelId = await displayQueries.get(ctx.user, "tunnels.traffic",
          [visibleIds, Math.floor((Date.now() + 8 * 3600000) / 86400000)],
          () => db.getTunnelTrafficSummaries(visibleIds, ctx.user.role === "admin" ? undefined : ctx.user.id));
        const items = visibleItems.map((tunnel: any) => ({
          ...tunnel,
          trafficSummary: trafficByTunnelId.get(Number(tunnel.id)),
        }));
        const relatedGroupIds = Array.from(new Set(items.flatMap((tunnel: any) => [
          Number(tunnel.entryGroupId || 0),
          Number(tunnel.exitGroupId || 0),
        ]).filter((id: number) => id > 0)));
        const relatedRows = relatedGroupIds.length > 0
          ? await db.getForwardGroups(undefined, { includeRuntime: false, ids: relatedGroupIds })
          : [];
        const relatedGroups = relatedGroupsForUser(relatedRows as any[], accessScope, availabilityIndex);
        return {
          ...pageData,
          items,
          relatedGroups,
        };
      }),
    mapItems: protectedProcedure
      .input(z.object({
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(20).max(250).default(100),
        search: z.string().trim().max(200).optional().default(""),
      }))
      .query(async ({ input, ctx }) => {
        const cursor = Math.max(0, Number(input.cursor || 0));
        const accessScope = await getLinkAccessScope(ctx.user);
        const scope = visibleTunnelQueryScope(ctx.user, accessScope);
        const pageData = await db.getTunnelsPage({
          ...scope,
          search: input.search,
          page: Math.floor(cursor / input.limit) + 1,
          pageSize: input.limit,
        });
        const hydratedItems = await attachTunnelEndpointHosts(pageData.items as any[]);
        const availabilityIndex = availabilityIndexForHydratedTunnels(hydratedItems);
        const items = attachTunnelAvailability(hydratedItems, availabilityIndex)
          .map((tunnel) => tunnelForUser(tunnel, accessScope, true));
        const relatedGroupIds = Array.from(new Set(items.flatMap((tunnel: any) => [
          Number(tunnel.entryGroupId || 0),
          Number(tunnel.exitGroupId || 0),
        ]).filter((id: number) => id > 0)));
        const relatedRows = relatedGroupIds.length > 0
          ? await db.getForwardGroups(undefined, { includeRuntime: false, ids: relatedGroupIds })
          : [];
        const relatedGroups = relatedGroupsForUser(relatedRows as any[], accessScope, availabilityIndex);
        return {
          items,
          nextCursor: cursor + items.length < pageData.totalItems ? cursor + items.length : undefined,
          totalItems: pageData.totalItems,
          availableItems: pageData.availableItems,
          relatedGroups,
        };
      }),
    getById: protectedProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .query(async ({ input, ctx }) => {
        const tunnel = await db.getTunnelById(input.id);
        if (!tunnel || !(await canAccessTunnelRecord(tunnel, ctx.user))) return null;
        const [hydratedRows, accessScope] = await Promise.all([
          attachTunnelEndpointHosts([tunnel]),
          getLinkAccessScope(ctx.user),
        ]);
        const availabilityIndex = availabilityIndexForHydratedTunnels(hydratedRows);
        const hydrated = attachTunnelAvailability(hydratedRows, availabilityIndex)[0] || null;
        return hydrated ? tunnelForUser(hydrated, accessScope) : null;
      }),
    listAll: adminProcedure.query(async () => {
      const hydrated = await attachTunnelEndpointHosts(await db.getTunnels() as any[]);
      const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
      return attachTunnelAvailability(hydrated, availabilityIndex);
    }),
    reorder: adminProcedure
      .input(z.object({
        ids: z.array(z.number().int().positive()).min(1),
        startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
      }))
      .mutation(async ({ input }) => {
        await db.reorderTunnels(input.ids, input.startIndex);
        return { success: true };
      }),
    probeStatistics: protectedProcedure
      .input(z.object({ tunnelId: z.number().int().positive(), ...latencyHistoryWindowInput }))
      .query(async ({ input, ctx }) => {
        const tunnel = await db.getTunnelById(input.tunnelId);
        if (!tunnel) throw new Error("Tunnel not found");
        if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) throw new Error("No permission to view this tunnel");
        const window = resolveLatencyHistoryWindow(input);
        return (window.longHistory ? latencyHistoryQueryCache : tunnelQueryCache).get(`tunnelProbeStatistics:${ctx.user.id}:${input.tunnelId}:${window.cacheKey}`,
          window.cacheOptions,
          () => db.getProbeCounterStatistics("tunnel", input.tunnelId, window.since, window.until));
      }),
    latencySeries: protectedProcedure
    .input(z.object({
      tunnelId: z.number(),
      ...latencyHistoryWindowInput,
    }))
      .query(async ({ input, ctx }) => {
        const tunnel = await db.getTunnelById(input.tunnelId);
        if (!tunnel) throw new Error("Tunnel not found");
        if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) {
          throw new Error("No permission to view this tunnel");
        }
        const window = resolveLatencyHistoryWindow(input);
        return (window.longHistory ? latencyHistoryQueryCache : tunnelQueryCache).get(
          `tunnelLatencySeries:${ctx.user.id}:${input.tunnelId}:${window.cacheKey}`,
          window.cacheOptions,
          () => db.getTunnelLatencySeries(input.tunnelId, { ...window, bucketSeconds: latencyChartBucketSeconds(window.hours) }),
        );
      }),
    create: adminProcedure
      .input(z.object({
        name: z.string().min(1).max(128),
        entryGroupId: z.number().nullable().optional(),
        exitGroupId: z.number().nullable().optional(),
        entryHostId: z.number(),
        exitHostId: z.number(),
        mode: tunnelModeSchema.default("forwardx"),
        relayMode: tunnelRelayModeSchema.optional().default("chain"),
        forwardxVersion: forwardXVersionSchema.optional().default("v1"),
        wireguardVariant: z.enum(WIREGUARD_VARIANTS).optional(),
        ...tunnelDirectionInputFields,
        ...forwardXV3InputFields,
        listenPort: z.number().int().min(0).max(65535).optional().default(0),
        mimicPort: z.number().int().min(0).max(65535).optional().default(0),
        rateLimitMbps: z.number().int().min(0).max(1_000_000).optional().default(0),
        trafficMultiplier: z.number().int().min(1).max(5000).optional().default(100),
        portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
        portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
        certDomain: z.string().max(253).nullable().optional(),
        certPem: z.string().max(MAX_NGINX_CERT_BYTES).nullable().optional(),
        certKeyPem: z.string().max(MAX_NGINX_CERT_BYTES).nullable().optional(),
        networkType: tunnelNetworkTypeSchema.optional().default("public"),
        connectHost: z.string().max(128).nullable().optional(),
        allowProxyProtocolOverride: z.boolean().optional(),
        proxyProtocolReceive: z.boolean().optional().default(false),
        proxyProtocolSend: z.boolean().optional().default(false),
        proxyProtocolExitReceive: z.boolean().optional().default(false),
        proxyProtocolExitSend: z.boolean().optional().default(false),
        proxyProtocolVersion: proxyProtocolVersionSchema.optional().default(1),
        tcpFastOpen: z.boolean().optional().default(false),
        udpOverTcp: z.boolean().optional().default(false),
        blockHttp: z.boolean().optional().default(false),
        blockSocks: z.boolean().optional().default(false),
        blockTls: z.boolean().optional().default(false),
        loadBalanceEnabled: z.boolean().optional().default(false),
        loadBalanceStrategy: tunnelLoadBalanceStrategySchema.optional().default("round_robin"),
        loadBalanceExits: z.array(tunnelLoadBalanceExitSchema).max(MAX_EXTRA_TUNNEL_EXITS).optional(),
        hopHostIds: z.array(z.number()).optional(),
        hopConnectHosts: z.array(z.string().max(128).nullable()).optional(),
      }))
      .mutation(async ({ input, ctx }) => db.withDatabaseTransaction(async () => {
        const heldReservations: HostPortReservation[] = [];
        try {
        const normalizedMode = normalizeTunnelMode(input.mode);
        const forwardxVersion = normalizedMode === "forwardx" ? normalizeForwardXVersion(input.forwardxVersion) : "v1";
        const wireguardVariant = normalizeWireGuardVariant(forwardxVersion === "v2" ? input.wireguardVariant : undefined);
        const forwardXV3Options = normalizeForwardXV3Options(input, normalizedMode, forwardxVersion);
        const certDomain = normalizedMode === "nginx_stream" ? normalizeCertDomain((input as any).certDomain) : null;
        const nginxCert = normalizeNginxCertInput(input as any, normalizedMode === "nginx_stream");
        const hopHostIds = (input.hopHostIds && input.hopHostIds.length >= 3) ? input.hopHostIds : null;
        const hopConnectHosts = Array.isArray((input as any).hopConnectHosts) ? (input as any).hopConnectHosts as Array<string | null> : [];
        const relayMode = normalizeTunnelRelayMode(input.relayMode);
        if (hopHostIds) {
          // Multi-hop tunnel: validate hosts
          if (hopHostIds.length > MAX_TUNNEL_HOPS) throw new Error(`多级隧道最多支持 ${MAX_TUNNEL_HOPS} 级`);
          if (new Set(hopHostIds).size !== hopHostIds.length) throw new Error("多级隧道中的主机不能重复");
          for (const hostId of hopHostIds) await requireHostAccess(ctx, hostId);
          if (input.listenPort !== 0) throw new Error("多级隧道端口由系统自动分配");
        } else {
          if (input.portRangeStart != null && input.portRangeEnd != null && input.portRangeStart > input.portRangeEnd) {
            throw new Error("隧道可用端口范围起始值不能大于结束值");
          }
          if (input.entryHostId === input.exitHostId) throw new Error("入口 Agent 和出口 Agent 不能相同");
          const entry = await requireHostAccess(ctx, input.entryHostId);
          const exit = await requireHostAccess(ctx, input.exitHostId);
          if (!entry || !exit) throw new Error("主机不存在");

        }
        if (relayMode === "failover") {
          if (!hopHostIds || hopHostIds.length < 4) throw new Error("故障转移至少需要配置两个中转主机");
          if (!tunnelRelayFailoverSupported(normalizedMode)) throw new Error("当前隧道工具不支持中转故障转移");
        }
        await requireTunnelProtocolEnabled({ ...input, mode: normalizedMode });
        const entryGroup = await requireEntryGroupAccess(ctx, input.entryGroupId, true);
        const exitGroup = await requireExitGroupAccess(ctx, input.exitGroupId, true);

        // Determine entry/exit host IDs
        const entryHostId = hopHostIds ? hopHostIds[0] : input.entryHostId;
        const exitHostId = hopHostIds ? hopHostIds[hopHostIds.length - 1] : input.exitHostId;
        const reverseOptions = await configureReverseTunnel({
          next: { ...input, mode: normalizedMode, forwardxVersion },
          entry: await db.getHostById(entryHostId),
          exit: await db.getHostById(exitHostId),
          reservations: heldReservations,
        });

        const requestedListenPort = Number(input.listenPort) || 0;
        let listenPort = requestedListenPort;
        if (isReverseTunnel(reverseOptions)) {
          listenPort = 0;
          if (forwardxVersion === "v2" && wireguardVariant !== "forwardxudp") {
            const reservation = await hopRepo.reserveLocalTunnelExitPort(exitHostId);
            if (!reservation) throw new Error("出口 Agent 已无可用本地端口");
            heldReservations.push(reservation);
            listenPort = reservation.port;
          }
        } else {
          const exit = await db.getHostById(exitHostId) as any;
          if (listenPort > 0) {
            const policy = portPolicyFrom(exit);
            if (!isPortAllowedByPolicy(listenPort, policy)) {
              throw new Error(portPolicyErrorMessage(policy, "出口监听端口"));
            }
            const reservation = await reserveSpecificHostPort({
              hostId: exitHostId,
              port: listenPort,
              protocol: "both",
              isUsed: (port) => db.isPortUsedOnHost(exitHostId, port, undefined, "both"),
            });
            if (!reservation) throw new Error(`出口 Agent 端口 ${listenPort} 已被占用或正在分配`);
            heldReservations.push(reservation);
          } else {
            const reservation = await hopRepo.reserveTunnelExitPort({
              hostId: exitHostId,
              preferredStart: exit?.portRangeStart,
              preferredEnd: exit?.portRangeEnd,
              currentPort: 0,
              protocol: "both",
            });
            if (!reservation) throw new Error("出口 Agent 已无可用隧道端口");
            heldReservations.push(reservation);
            listenPort = reservation.port;
          }
        }
        const secret = crypto.randomBytes(32).toString("hex");
        const exitHostForConnect = await db.getHostById(exitHostId) as any;
        const connectHost = hopHostIds
          ? normalizeTunnelConnect(input.connectHost)
          : normalizeTunnelConnectForEndpoint(input.connectHost, input.networkType, exitHostForConnect);
        const loadBalanceEnabled = dbBool(input.loadBalanceEnabled);
        const loadBalanceStrategy = loadBalanceEnabled
          ? inheritedExitGroupStrategy(exitGroup, input.loadBalanceStrategy)
          : "round_robin";
        validateTunnelExitStrategyRuntime(normalizedMode, loadBalanceStrategy);
        const extraExitNodes = await buildExtraExitNodes(ctx, {
          primaryHostId: exitHostId,
          blockedHostIds: hopHostIds || [entryHostId, exitHostId],
          enabled: loadBalanceEnabled,
          mode: normalizedMode,
          exits: input.loadBalanceExits || [],
          reservations: heldReservations,
        });
        if (forwardxVersion === "v2") {
          const entryHostIds = await getTunnelEntryTestHostIds({
            entryGroupId: input.entryGroupId ?? null,
            entryHostId,
          });
          await requireForwardXWireGuardAgentVersions([
            ...entryHostIds,
            ...(hopHostIds || []),
            exitHostId,
            ...extraExitNodes.map((node) => node.hostId),
          ], wireguardVariant);
        }
        if (relayMode === "failover" && normalizedMode === "forwardx") {
          const entryHostIds = await getTunnelEntryTestHostIds({
            entryGroupId: input.entryGroupId ?? null,
            entryHostId,
          });
          await requireForwardXRelayFailoverAgentVersions(entryHostIds);
        }
        const runtimeOptions = normalizeTunnelRuntimeOptions(input, normalizedMode);
        await validateWindowsTopology({ ...input, ...runtimeOptions, entryHostId, exitHostId, mode: normalizedMode },
          hopHostIds || [], extraExitNodes, entryGroup, exitGroup);
        if (runtimeOptions.udpOverTcp) {
          const entryHostIds = await getTunnelEntryTestHostIds({
            entryGroupId: input.entryGroupId ?? null,
            entryHostId,
          });
          await requireMimicEnvironmentForHosts([
            ...entryHostIds,
            ...(hopHostIds || []),
            exitHostId,
            ...extraExitNodes.map((node) => node.hostId),
          ]);
        }
        const dedicatedExitUdpPort = !isReverseTunnel(reverseOptions) && (runtimeOptions.udpOverTcp || (forwardxVersion === "v2" && wireguardVariant !== "forwardxudp"));
        const mimicPort = dedicatedExitUdpPort
          ? await validateMimicUdpPort({
            port: input.mimicPort,
            exitHostId,
            exitHost: exitHostForConnect,
            listenPort,
          })
          : 0;
        const {
          hopHostIds: _ignoredHopHostIds,
          hopConnectHosts: _ignoredHopConnectHosts,
          loadBalanceExits: _ignoredLoadBalanceExits,
          blockHttp: _ignoredBlockHttp,
          blockSocks: _ignoredBlockSocks,
          blockTls: _ignoredBlockTls,
          ...tunnelInput
        } = input as any;
        const id = await db.createTunnel({
          ...tunnelInput,
          entryGroupId: input.entryGroupId ?? null,
          exitGroupId: input.exitGroupId ?? null,
          entryHostId,
          exitHostId,
          mode: normalizedMode,
          relayMode,
          forwardxVersion,
          wireguardVariant,
          ...reverseOptions,
          certDomain,
          certPem: nginxCert.certPem,
          certKeyPem: nginxCert.certKeyPem,
          portRangeStart: input.portRangeStart ?? null,
          portRangeEnd: input.portRangeEnd ?? null,
          networkType: isHostPrivateConnectHost(connectHost, exitHostForConnect) ? "private" : "public",
          connectHost,
          blockHttp: false,
          blockSocks: false,
          blockTls: false,
          ...runtimeOptions,
          ...forwardXV3Options,
          loadBalanceEnabled: loadBalanceEnabled && extraExitNodes.length > 0,
          loadBalanceStrategy: loadBalanceEnabled && extraExitNodes.length > 0 ? loadBalanceStrategy : "round_robin",
          listenPort,
          mimicPort,
          trafficMultiplier: normalizeTrafficMultiplier(input.trafficMultiplier),
          secret,
          userId: ctx.user.id,
        } as any);
        if (loadBalanceEnabled && extraExitNodes.length > 0) {
          await hopRepo.replaceTunnelExitNodes(id, extraExitNodes);
        }
        // Create hops for multi-hop tunnels
        if (hopHostIds) {
          const hops: { hostId: number; listenPort: number; connectHost?: string | null }[] = [];
          for (let i = 0; i < hopHostIds.length; i++) {
            let port = 0;
            if (i === hopHostIds.length - 1) {
              port = listenPort; // Last hop = exit listen port (auto-assigned above)
            } else {
              const host = await db.getHostById(hopHostIds[i]) as any;
              const reservation = await hopRepo.reserveTunnelExitPort({
                hostId: hopHostIds[i],
                preferredStart: host?.portRangeStart,
                preferredEnd: host?.portRangeEnd,
                currentPort: 0,
                protocol: "both",
              });
              if (!reservation) throw new Error(`主机 ${host?.name || hopHostIds[i]} 已无可用端口`);
              heldReservations.push(reservation);
              port = reservation.port;
            }
            const rawConnectHost = i > 0 ? (hopConnectHosts[i] ?? null) : null;
            const hopHost = await db.getHostById(hopHostIds[i]) as any;
            const normalizedHopConnectHost = i > 0 ? normalizeHopConnectForHost(rawConnectHost, hopHost) : null;
            hops.push({ hostId: hopHostIds[i], listenPort: port, connectHost: normalizedHopConnectHost });
          }
          await hopRepo.createTunnelHops(id, hops);
        }
        const ensuredMimic = dedicatedExitUdpPort ? await ensureConfiguredMimicPorts(id) : null;
        const createdTunnel = await db.getTunnelById(id);
        await pushTunnelEndpointRefresh(createdTunnel || {
          id,
          name: input.name,
          entryGroupId: input.entryGroupId ?? null,
          exitGroupId: input.exitGroupId ?? null,
          entryHostId,
          exitHostId,
          loadBalanceEnabled: loadBalanceEnabled && extraExitNodes.length > 0,
        }, "tunnel-created", { urgent: true });
        return { id, listenPort, reverseListenPort: reverseOptions.reverseListenPort, mimicPort: Number(ensuredMimic?.tunnel?.mimicPort || mimicPort || 0) };
        } finally {
          releaseHostPortReservations(heldReservations);
        }
      })),
    update: adminProcedure
      .input(z.object({
        id: z.number(),
        name: z.string().min(1).max(128).optional(),
        entryGroupId: z.number().nullable().optional(),
        exitGroupId: z.number().nullable().optional(),
        entryHostId: z.number().optional(),
        exitHostId: z.number().optional(),
        mode: tunnelModeSchema.optional(),
        relayMode: tunnelRelayModeSchema.optional(),
        forwardxVersion: forwardXVersionSchema.optional(),
        wireguardVariant: z.enum(WIREGUARD_VARIANTS).optional(),
        ...forwardXV3InputFields,
        listenPort: z.number().int().min(0).max(65535).optional(),
        ...tunnelDirectionInputFields,
        // Non-persistent client hint: false means the value is merely the
        // form's persisted value and may be repaired after a route change.
        // When omitted, retain the legacy changed-value heuristic.
        listenPortExplicit: z.boolean().optional(),
        mimicPort: z.number().int().min(0).max(65535).optional(),
        rateLimitMbps: z.number().int().min(0).max(1_000_000).optional(),
        trafficMultiplier: z.number().int().min(1).max(5000).optional(),
        portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
        portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
        certDomain: z.string().max(253).nullable().optional(),
        certPem: z.string().max(MAX_NGINX_CERT_BYTES).nullable().optional(),
        certKeyPem: z.string().max(MAX_NGINX_CERT_BYTES).nullable().optional(),
        networkType: tunnelNetworkTypeSchema.optional(),
        connectHost: z.string().max(128).nullable().optional(),
        allowProxyProtocolOverride: z.boolean().optional(),
        proxyProtocolReceive: z.boolean().optional(),
        proxyProtocolSend: z.boolean().optional(),
        proxyProtocolExitReceive: z.boolean().optional(),
        proxyProtocolExitSend: z.boolean().optional(),
        proxyProtocolVersion: proxyProtocolVersionSchema.optional(),
        tcpFastOpen: z.boolean().optional(),
        udpOverTcp: z.boolean().optional(),
        blockHttp: z.boolean().optional(),
        blockSocks: z.boolean().optional(),
        blockTls: z.boolean().optional(),
        loadBalanceEnabled: z.boolean().optional(),
        loadBalanceStrategy: tunnelLoadBalanceStrategySchema.optional(),
        loadBalanceExits: z.array(tunnelLoadBalanceExitSchema).max(MAX_EXTRA_TUNNEL_EXITS).optional(),
        isEnabled: z.boolean().optional(),
        hopHostIds: z.array(z.number()).optional(),
        hopConnectHosts: z.array(z.string().max(128).nullable()).optional(),
      }))
      .mutation(async ({ input, ctx }) => withKeyedTaskLock(`tunnel:${input.id}`, async () => db.withDatabaseTransaction(async () => {
        const heldReservations: HostPortReservation[] = [];
        try {
        const tunnel = await db.getTunnelById(input.id);
        if (!tunnel) throw new Error("隧道不存在");
        if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) throw new Error("无权操作此隧道");
        const existingHops = await hopRepo.getTunnelHops(input.id);
        const existingExtraExitNodes = await hopRepo.getTunnelExitNodes(input.id);
        const existingHopHostIds = (existingHops || []).map((hop: any) => Number(hop.hostId)).filter((id: number) => Number.isFinite(id) && id > 0);
        const existingHopConnectHosts = normalizeHopConnectHostsForCompare(existingHops || []);
        const nextModeForRuntime = normalizeTunnelMode(input.mode ?? (tunnel as any).mode);
        const nextForwardXVersion = nextModeForRuntime === "forwardx"
          ? normalizeForwardXVersion((input as any).forwardxVersion ?? (tunnel as any).forwardxVersion)
          : "v1";
        const wireguardVariant = normalizeWireGuardVariant(nextForwardXVersion === "v2"
          ? input.wireguardVariant ?? tunnel.wireguardVariant
          : undefined);
        const referencedRules = await db.getForwardRulesByTunnel(input.id);
        const activeReferencedRuleCount = (referencedRules as any[]).filter((rule) => !dbBool(rule?.pendingDelete)).length;
        const primaryManagedTunnelRuleId = (referencedRules as any[])
          .filter((rule: any) => (
            rule
            && !dbBool(rule.pendingDelete)
            && dbBool(rule.isEnabled)
            && String(rule.forwardType || "").trim().toLowerCase() === "gost"
          ))
          .map((rule: any) => Number(rule.id || 0))
          .filter((ruleId: number) => ruleId > 0)
          .sort((a: number, b: number) => a - b)[0] || 0;
        await requireTunnelProtocolEnabled({ ...tunnel, mode: nextModeForRuntime });
        if ((input as any).entryGroupId !== undefined) await requireEntryGroupAccess(ctx, (input as any).entryGroupId);
        if ((input as any).exitGroupId !== undefined) await requireExitGroupAccess(ctx, (input as any).exitGroupId);
        const requestedHopHostIds = Array.isArray((input as any).hopHostIds)
          ? ((input as any).hopHostIds as number[]).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
          : undefined;
        const hopConnectHostsProvided = Array.isArray((input as any).hopConnectHosts);
        const rawHopConnectHosts = hopConnectHostsProvided
          ? ((input as any).hopConnectHosts as Array<string | null>)
          : [];
        const hopHostIds = requestedHopHostIds && requestedHopHostIds.length >= 3 ? requestedHopHostIds : null;
        const switchToRegular = requestedHopHostIds !== undefined && requestedHopHostIds.length <= 2;
        if (hopHostIds) {
          if (hopHostIds.length > MAX_TUNNEL_HOPS) throw new Error(`多级隧道最多支持 ${MAX_TUNNEL_HOPS} 级`);
          if (new Set(hopHostIds).size !== hopHostIds.length) throw new Error("多级隧道中的主机不能重复");
          for (const hostId of hopHostIds) await requireHostAccess(ctx, hostId);
        }
        const hopIdsForConnect = hopHostIds || (!switchToRegular && existingHopHostIds.length >= 3 ? existingHopHostIds : null);
        const hopConnectHosts = hopIdsForConnect
          ? hopIdsForConnect.map((_: number, index: number) => (
            hopConnectHostsProvided && rawHopConnectHosts[index] !== undefined
              ? rawHopConnectHosts[index]
              : hopHostIds
                ? null
                : existingHopConnectHosts[index] ?? null
          ))
          : rawHopConnectHosts;
        const normalizedRequestedHopConnectHosts = hopIdsForConnect
          ? await normalizeHopConnectHostsForHosts(hopIdsForConnect, hopConnectHosts)
          : normalizeHopConnectHostsForCompare(hopConnectHosts);
        const requestedRelayMode = switchToRegular
          ? "chain"
          : normalizeTunnelRelayMode((input as any).relayMode ?? (tunnel as any).relayMode);
        if (requestedRelayMode === "failover") {
          if (!hopIdsForConnect || hopIdsForConnect.length < 4) throw new Error("故障转移至少需要配置两个中转主机");
          if (!tunnelRelayFailoverSupported(nextModeForRuntime)) throw new Error("当前隧道工具不支持中转故障转移");
        }
        const nextRelayMode = requestedRelayMode === "failover" ? "failover" : "chain";
        const entryHostId = hopHostIds ? hopHostIds[0] : (input.entryHostId ?? tunnel.entryHostId);
        const exitHostId = hopHostIds ? hopHostIds[hopHostIds.length - 1] : (input.exitHostId ?? tunnel.exitHostId);
        if (entryHostId === exitHostId) throw new Error("入口 Agent 和出口 Agent 不能相同");
        const entry = await requireHostAccess(ctx, entryHostId);
        const exit = await requireHostAccess(ctx, exitHostId);
        const {
          id,
          hopHostIds: _ignoredHopHostIds,
          hopConnectHosts: _ignoredHopConnectHosts,
          loadBalanceExits: _ignoredLoadBalanceExits,
          listenPortExplicit: _listenPortExplicit,
          blockHttp: _ignoredBlockHttp,
          blockSocks: _ignoredBlockSocks,
          blockTls: _ignoredBlockTls,
          ...data
        } = input as any;
        if ((data as any).mode !== undefined) {
          (data as any).mode = normalizeTunnelMode((data as any).mode);
        }
        if ((data as any).forwardxVersion !== undefined || (data as any).mode !== undefined) {
          (data as any).forwardxVersion = nextForwardXVersion;
        }
        (data as any).relayMode = nextRelayMode;
        (data as any).wireguardVariant = wireguardVariant;
        // V3 options are stored on the tunnel row and read by every entry rule
        // of that tunnel. Merge the persisted values for partial updates, and
        // clear them when the tunnel stops being a v3 ForwardX tunnel. An
        // explicit null from the form only clears the columns; supplying a real
        // V3 option for a non-v3 tunnel stays an error.
        const forwardXV3OptionsTouched = FORWARDX_V3_OPTION_KEYS.some((key) => (data as any)[key] !== undefined);
        if (forwardXV3OptionsTouched || (data as any).mode !== undefined || (data as any).forwardxVersion !== undefined) {
          const nextForwardXV3Tunnel = nextModeForRuntime === "forwardx" && nextForwardXVersion === "v3";
          const forwardXV3Source = nextForwardXV3Tunnel
            ? Object.fromEntries(FORWARDX_V3_OPTION_KEYS.map((key) => [
              key,
              (data as any)[key] !== undefined ? (data as any)[key] : (tunnel as any)[key],
            ]))
            : null;
          Object.assign(data as any, normalizeForwardXV3Options(
            forwardXV3Source,
            nextModeForRuntime,
            nextForwardXVersion,
            forwardXV3OptionsProvided(data),
          ));
        }
        if ((data as any).trafficMultiplier !== undefined) {
          (data as any).trafficMultiplier = normalizeTrafficMultiplier((data as any).trafficMultiplier);
        }
        const tunnelRuntimeKeys = [
          "allowProxyProtocolOverride",
          "proxyProtocolReceive",
          "proxyProtocolSend",
          "proxyProtocolExitReceive",
          "proxyProtocolExitSend",
          "proxyProtocolVersion",
          "tcpFastOpen",
          "udpOverTcp",
        ] as const;
        const runtimeOptionsProvided = tunnelRuntimeKeys.some((key) => (data as any)[key] !== undefined);
        if (runtimeOptionsProvided || (data as any).mode !== undefined) {
          const runtimeSource: any = {};
          for (const key of tunnelRuntimeKeys) {
            runtimeSource[key] = (data as any)[key] !== undefined ? (data as any)[key] : (tunnel as any)[key];
          }
          Object.assign(data as any, normalizeTunnelRuntimeOptions(runtimeSource, nextModeForRuntime));
        }
        const modeChanged = (data as any).mode !== undefined && nextModeForRuntime !== normalizeTunnelMode((tunnel as any).mode);
        const forwardXVersionChanged = nextForwardXVersion !== normalizeForwardXVersion((tunnel as any).forwardxVersion);
        const nextUdpOverTcp = (data as any).udpOverTcp !== undefined
          ? dbBool((data as any).udpOverTcp)
          : dbBool((tunnel as any).udpOverTcp);
        const nextMimicEnabled = nextModeForRuntime === "forwardx" && nextUdpOverTcp;
        const nextWireGuardEnabled = nextModeForRuntime === "forwardx" && nextForwardXVersion === "v2" && normalizeWireGuardVariant(
          (data as any).wireguardVariant ?? (tunnel as any).wireguardVariant,
        ) !== "forwardxudp";
        const reverseOptions = await configureReverseTunnel({
          current: tunnel,
          next: {
            ...tunnel,
            ...data,
            mode: nextModeForRuntime,
            forwardxVersion: nextForwardXVersion,
            hopHostIds: hopIdsForConnect,
            udpOverTcp: nextUdpOverTcp,
          },
          entry,
          exit,
          rules: referencedRules,
          reservations: heldReservations,
        });
        Object.assign(data, reverseOptions);
        const nextDedicatedUdpPortEnabled = !isReverseTunnel(reverseOptions) && (nextMimicEnabled || nextWireGuardEnabled);
        if ((data as any).certDomain !== undefined || (data as any).mode !== undefined) {
          const certSource = (data as any).certDomain !== undefined ? (data as any).certDomain : (tunnel as any).certDomain;
          (data as any).certDomain = nextModeForRuntime === "nginx_stream" ? normalizeCertDomain(certSource) : null;
        }
        if (
          (data as any).certPem !== undefined
          || (data as any).certKeyPem !== undefined
          || (data as any).mode !== undefined
        ) {
          const certPemSource = (data as any).certPem !== undefined ? (data as any).certPem : (tunnel as any).certPem;
          const certKeySource = (data as any).certKeyPem !== undefined ? (data as any).certKeyPem : (tunnel as any).certKeyPem;
          const nginxCert = normalizeNginxCertInput(
            { certPem: certPemSource, certKeyPem: certKeySource },
            nextModeForRuntime === "nginx_stream",
          );
          (data as any).certPem = nginxCert.certPem;
          (data as any).certKeyPem = nginxCert.certKeyPem;
        }
        const nextPortRangeStart = (data as any).portRangeStart !== undefined ? (data as any).portRangeStart : (tunnel as any).portRangeStart;
        const nextPortRangeEnd = (data as any).portRangeEnd !== undefined ? (data as any).portRangeEnd : (tunnel as any).portRangeEnd;
        if (nextPortRangeStart != null && nextPortRangeEnd != null && nextPortRangeStart > nextPortRangeEnd) {
          throw new Error("隧道可用端口范围起始值不能大于结束值");
        }
        const exitHostChanged = Number(exitHostId) !== Number((tunnel as any).exitHostId || 0);
        let listenerPortChanged = false;
        const listenPortInputProvided = (data as any).listenPort !== undefined;
        const currentTunnelListenPort = Number((tunnel as any).listenPort || 0);
        const requestedListenPort = Number((data as any).listenPort) || 0;
        // The edit form sends the persisted listenPort even when the user did
        // not touch the field. Treat an unchanged value as an automatic
        // preference so load-balanced exits keep their own NAT ranges and a
        // stale legacy port can be repaired instead of being rejected as an
        // explicit choice. A changed non-zero value remains strict.
        const explicitListenPortChanged = isExplicitListenPortRequest(
          listenPortInputProvided,
          requestedListenPort,
          currentTunnelListenPort,
          _listenPortExplicit,
        );
        const automaticListenPortRequested = listenPortInputProvided && requestedListenPort <= 0;
        const listenerRuleExclusions = primaryManagedTunnelRuleId > 0
          ? [primaryManagedTunnelRuleId]
          : [];
        if (isReverseTunnel(reverseOptions)) {
          let port = 0;
          if (nextWireGuardEnabled) {
            const reservation = await hopRepo.reserveLocalTunnelExitPort(exitHostId, tunnel);
            if (!reservation) throw new Error("出口 Agent 已无可用本地端口");
            heldReservations.push(reservation);
            port = reservation.port;
          }
          (data as any).listenPort = port;
          listenerPortChanged = port !== currentTunnelListenPort || exitHostChanged;
        } else if (explicitListenPortChanged) {
          // A port explicitly entered by the operator remains strict: do not
          // silently move it to another port.  Automatic/legacy repair is
          // handled only when the value is omitted or set to zero.
          const listenerChanged = requestedListenPort !== currentTunnelListenPort
            || exitHostChanged;
          const policy = portPolicyFrom(exit as any);
          if (!isPortAllowedByPolicy(requestedListenPort, policy)) {
            throw new Error(portPolicyErrorMessage(policy, "出口监听端口"));
          }
          if (listenerChanged) {
            const reservation = await reserveSpecificHostPort({
              hostId: exitHostId,
              port: requestedListenPort,
              protocol: "both",
              isUsed: (port) => db.isPortUsedOnHost(
                exitHostId,
                port,
                listenerRuleExclusions,
                "both",
                id,
                true,
                { tunnelId: id, port, kind: "primary", resourceId: id },
              ),
            });
            if (!reservation) throw new Error(`出口 Agent 端口 ${requestedListenPort} 已被占用或正在分配`);
            heldReservations.push(reservation);
          }
          (data as any).listenPort = requestedListenPort;
          listenerPortChanged = listenerChanged;
        } else {
          const reservation = await hopRepo.reserveTunnelListenerPort(tunnel, {
            hostId: exitHostId,
            currentPort: automaticListenPortRequested ? 0 : currentTunnelListenPort,
            // Only the primary tunnel rule is allowed to share the tunnel
            // listener. Secondary rule exit ports must still be treated as
            // occupied while repairing the listener.
            excludeRuleIds: listenerRuleExclusions,
            protocol: "both",
          });
          if (!reservation) throw new Error("出口 Agent 已无可用隧道端口");
          heldReservations.push(reservation);
          (data as any).listenPort = reservation.port;
          listenerPortChanged = reservation.port !== currentTunnelListenPort
            || exitHostChanged;
        }
        // When a user selects automatic allocation, the resolved primary port
        // must also replace the saved ports for every load-balanced exit.
        // Only an explicitly entered listenPort should be copied to every
        // load-balanced exit.  When the field is omitted (or set to 0 for
        // automatic allocation), each NAT exit keeps its own persisted port
        // or receives a port from its own host policy.  Reusing the resolved
        // primary port here breaks exits whose NAT ranges differ.
        if (nextDedicatedUdpPortEnabled && (data as any).mimicPort !== undefined) {
          const requestedMimicPort = Number((data as any).mimicPort || 0);
          const existingMimicPort = Number((tunnel as any).mimicPort || 0);
          // The edit form historically submits the persisted mimicPort on
          // every save.  Treat an unchanged value as a preference and let
          // ensureForwardXMimicPorts revalidate/repair it after the tunnel
          // and exit rows are written.  This is important when a NAT range or
          // exit host changed: rejecting the stale value here would prevent
          // the automatic repair from ever running.  A genuinely changed
          // non-zero value remains an explicit, strictly validated choice.
          const unchangedPersistedMimicPort = requestedMimicPort > 0
            && requestedMimicPort === existingMimicPort;
          if (!unchangedPersistedMimicPort) {
            (data as any).mimicPort = await validateMimicUdpPort({
              port: (data as any).mimicPort,
              exitHostId,
              exitHost: exit,
              listenPort: Number((data as any).listenPort || (tunnel as any).listenPort || 0),
              tunnelId: id,
            });
          }
        } else if (!nextDedicatedUdpPortEnabled) {
          (data as any).mimicPort = 0;
        }
        if ((data as any).networkType !== undefined || (data as any).connectHost !== undefined) {
          const nextConnectHost = (data as any).connectHost !== undefined ? (data as any).connectHost : (tunnel as any).connectHost;
          const nextNetworkType = (data as any).networkType !== undefined ? (data as any).networkType : (tunnel as any).networkType;
          const hasExistingMultiHop = existingHopHostIds.length >= 3;
          const isMultiHopAfterUpdate = !!hopHostIds || (!switchToRegular && hasExistingMultiHop && requestedHopHostIds === undefined);
          const normalizedConnectHost = isMultiHopAfterUpdate
            ? normalizeTunnelConnect(nextConnectHost)
            : normalizeTunnelConnectForEndpoint(nextConnectHost, nextNetworkType, exit);
          (data as any).networkType = isHostPrivateConnectHost(normalizedConnectHost, exit) ? "private" : "public";
          (data as any).connectHost = normalizedConnectHost;
        }
        (data as any).entryHostId = entryHostId;
        (data as any).exitHostId = exitHostId;
        const normalizedRequestedHopIds = hopHostIds ? hopHostIds : (switchToRegular ? [] : existingHopHostIds);
        const nextLoadBalanceEnabled = (data as any).loadBalanceEnabled !== undefined
          ? dbBool((data as any).loadBalanceEnabled)
          : dbBool((tunnel as any).loadBalanceEnabled);
        const nextLoadBalanceStrategy = nextLoadBalanceEnabled
          ? normalizeTunnelLoadBalanceStrategy((data as any).loadBalanceStrategy ?? (tunnel as any).loadBalanceStrategy)
          : "round_robin";
        const requestedExtraExits = (input as any).loadBalanceExits !== undefined
          ? ((input as any).loadBalanceExits as Array<{ hostId: number; connectHost?: string | null }>)
          : (existingExtraExitNodes || []).map((node: any) => ({
            hostId: Number(node.hostId),
            connectHost: String(node.connectHost || "").trim() || null,
          }));
        const extraExitNodes = await buildExtraExitNodes(ctx, {
          tunnelId: id,
          primaryHostId: exitHostId,
          blockedHostIds: normalizedRequestedHopIds.length > 0 ? normalizedRequestedHopIds : [entryHostId, exitHostId],
          enabled: nextLoadBalanceEnabled,
          mode: nextModeForRuntime,
          exits: requestedExtraExits,
          existingNodes: existingExtraExitNodes,
          excludeRuleIds: primaryManagedTunnelRuleId > 0 ? [primaryManagedTunnelRuleId] : [],
          reservations: heldReservations,
        });
        (data as any).loadBalanceEnabled = nextLoadBalanceEnabled && extraExitNodes.length > 0;
        (data as any).loadBalanceStrategy = (data as any).loadBalanceEnabled ? nextLoadBalanceStrategy : "round_robin";
        const nextTunnelEnabled = (data as any).isEnabled !== undefined
          ? dbBool((data as any).isEnabled)
          : dbBool((tunnel as any).isEnabled);
        const nextEntryGroupId = (data as any).entryGroupId !== undefined ? (data as any).entryGroupId : (tunnel as any).entryGroupId;
        const nextExitGroupId = (data as any).exitGroupId !== undefined ? (data as any).exitGroupId : (tunnel as any).exitGroupId;
        const nextExitGroup = await requireExitGroupAccess(ctx, nextExitGroupId, nextTunnelEnabled);
        if (nextTunnelEnabled) {
          const nextEntryGroup = await requireEntryGroupAccess(ctx, nextEntryGroupId, true);
          await validateWindowsTopology({
            ...tunnel, ...data, ...reverseOptions, entryHostId, exitHostId,
            mode: nextModeForRuntime, udpOverTcp: nextMimicEnabled,
          }, normalizedRequestedHopIds, extraExitNodes, nextEntryGroup, nextExitGroup);
        }
        if ((data as any).loadBalanceEnabled && nextExitGroup) {
          (data as any).loadBalanceStrategy = inheritedExitGroupStrategy(nextExitGroup, (data as any).loadBalanceStrategy);
        }
        validateTunnelExitStrategyRuntime(nextModeForRuntime, (data as any).loadBalanceStrategy);
        if ((data as any).isEnabled !== undefined) (data as any).disabledByGroup = false;
        if (nextForwardXVersion === "v2" && nextTunnelEnabled) {
          const entryHostIds = await getTunnelEntryTestHostIds({
            ...tunnel,
            ...data,
            entryHostId,
            exitHostId,
            entryGroupId: (data as any).entryGroupId !== undefined ? (data as any).entryGroupId : (tunnel as any).entryGroupId,
          });
          await requireForwardXWireGuardAgentVersions([
            ...entryHostIds,
            ...normalizedRequestedHopIds,
            exitHostId,
            ...extraExitNodes.map((node) => node.hostId),
          ], wireguardVariant);
        }
        if (nextRelayMode === "failover" && nextModeForRuntime === "forwardx" && nextTunnelEnabled) {
          const entryHostIds = await getTunnelEntryTestHostIds({
            ...tunnel,
            ...data,
            entryHostId,
            exitHostId,
            entryGroupId: (data as any).entryGroupId !== undefined ? (data as any).entryGroupId : (tunnel as any).entryGroupId,
          });
          await requireForwardXRelayFailoverAgentVersions(entryHostIds);
        }
        const hopChanged = (requestedHopHostIds !== undefined || (hopConnectHostsProvided && existingHopHostIds.length >= 3))
          ? (
            JSON.stringify(normalizedRequestedHopIds) !== JSON.stringify(existingHopHostIds)
            || JSON.stringify(normalizedRequestedHopConnectHosts) !== JSON.stringify(existingHopConnectHosts)
          )
          : false;
        const existingExtraSignature = JSON.stringify((existingExtraExitNodes || []).map((node: any) => ({
          hostId: Number(node.hostId),
          connectHost: String(node.connectHost || "").trim() || null,
          listenPort: Number(node.listenPort) || 0,
        })));
        const nextExtraSignature = JSON.stringify(extraExitNodes.map((node) => ({
          hostId: Number(node.hostId),
          connectHost: String(node.connectHost || "").trim() || null,
          listenPort: Number(node.listenPort) || 0,
        })));
        const loadBalanceChanged = (data as any).loadBalanceEnabled !== undefined
          && dbBool((data as any).loadBalanceEnabled) !== dbBool((tunnel as any).loadBalanceEnabled)
          || (data as any).loadBalanceStrategy !== normalizeTunnelLoadBalanceStrategy((tunnel as any).loadBalanceStrategy)
          || existingExtraSignature !== nextExtraSignature;
        const mimicActivationChanged = nextMimicEnabled && nextTunnelEnabled && (
          !isTunnelForwardXMode((tunnel as any).mode)
          || !dbBool((tunnel as any).udpOverTcp)
          || !dbBool((tunnel as any).isEnabled)
          || hopChanged
          || loadBalanceChanged
          || (data as any).entryGroupId !== undefined
          || (data as any).entryHostId !== undefined
          || (data as any).exitHostId !== undefined
        );
        if (mimicActivationChanged) {
          const entryHostIds = await getTunnelEntryTestHostIds({
            ...tunnel,
            ...data,
            entryHostId,
            exitHostId,
            entryGroupId: (data as any).entryGroupId !== undefined ? (data as any).entryGroupId : (tunnel as any).entryGroupId,
          });
          await requireMimicEnvironmentForHosts([
            ...entryHostIds,
            ...normalizedRequestedHopIds,
            exitHostId,
            ...extraExitNodes.map((node) => node.hostId),
          ]);
        }
        const reverseRuntimeKeys = ["connectionDirection", "reverseConnectHost", "reverseListenPort", "reverseCertPem", "reverseKeyPem", "secret"];
        const topologyChanged = ["entryGroupId", "exitGroupId", "entryHostId", "exitHostId", "relayMode", "networkType", "connectHost", ...reverseRuntimeKeys]
          .some((key) => (data as any)[key] !== undefined && (data as any)[key] !== (tunnel as any)[key])
          || hopChanged
          || loadBalanceChanged;
        let keyChanged = ["entryGroupId", "exitGroupId", "entryHostId", "exitHostId", "mode", "relayMode", "forwardxVersion", "wireguardVariant", "certDomain", "certPem", "certKeyPem", "listenPort", "mimicPort", "rateLimitMbps", "isEnabled", "portRangeStart", "portRangeEnd", "networkType", "connectHost", ...reverseRuntimeKeys, ...tunnelRuntimeKeys, ...FORWARDX_V3_OPTION_KEYS].some((key) => (data as any)[key] !== undefined && (data as any)[key] !== (tunnel as any)[key]) || hopChanged || loadBalanceChanged;
        const enabledChanged = (data as any).isEnabled !== undefined
          && dbBool((data as any).isEnabled) !== dbBool((tunnel as any).isEnabled);
        if (keyChanged) (data as any).isRunning = false;
        await db.updateTunnel(id, data as any);
        // Switching an existing tunnel into a shared-listener transport can
        // change which rule owns the listener even when its numeric port is
        // unchanged. Re-sync the primary rule in that case as well.
        if (listenerPortChanged || (modeChanged && hopRepo.usesSharedTunnelPrimaryListener({ ...tunnel, ...data, mode: nextModeForRuntime }))) {
          await hopRepo.syncTunnelListenerPortReferences(
            id,
            Number((data as any).listenPort || 0),
            { syncSharedPrimaryRule: hopRepo.usesSharedTunnelPrimaryListener({ ...tunnel, ...data, mode: nextModeForRuntime }) },
          );
        }
        const syncedRuntimeRuleCount = await db.updateForwardRuleRuntimeOptionsByTunnel(id, data as any);
        if (isReverseTunnel(reverseOptions) && !isReverseTunnel(tunnel)) {
          for (const rule of referencedRules) {
            await hopRepo.reconcileForwardRuleTunnelExits(rule, { ...tunnel, ...data });
          }
        }
        if (syncedRuntimeRuleCount > 0 || ((modeChanged || forwardXVersionChanged) && activeReferencedRuleCount > 0)) {
          appendPanelLog("info", `[Tunnel] runtime options synchronized tunnel=${id} mode=${nextModeForRuntime} forwardx=${nextForwardXVersion} rules=${syncedRuntimeRuleCount}`);
        }
        const shouldWriteHops = !!hopHostIds || (hopConnectHostsProvided && !switchToRegular && existingHopHostIds.length >= 3);
        const hopIdsToWrite = hopHostIds || existingHopHostIds;
        if (shouldWriteHops && hopIdsToWrite.length >= 3) {
          // Allocate the replacement first hop around the public ports that
          // will follow the tunnel to that host in this transaction.
          const movingEntryPorts = entryHostId !== Number(tunnel.entryHostId)
            ? referencedRules.filter((rule: any) => !dbBool(rule.pendingDelete)).map((rule: any) => Number(rule.sourcePort))
            : [];
          const hops: { hostId: number; listenPort: number; connectHost?: string | null }[] = [];
          const existingHopByHostId = new Map<number, any>();
          for (const hop of existingHops || []) {
            const hostId = Number((hop as any).hostId);
            const listenPort = Number((hop as any).listenPort);
            if (hostId > 0 && listenPort > 0 && !existingHopByHostId.has(hostId)) {
              existingHopByHostId.set(hostId, hop);
            }
          }
          for (let i = 0; i < hopIdsToWrite.length; i++) {
            let port = 0;
            if (i === hopIdsToWrite.length - 1) {
              port = Number((data as any).listenPort) || Number((tunnel as any).listenPort) || 0;
            } else {
              const hopHost = await db.getHostById(hopIdsToWrite[i]) as any;
              const existingHop = existingHopByHostId.get(hopIdsToWrite[i]);
              const existingHopPort = Number(existingHop?.listenPort || 0);
              const reservation = await hopRepo.reserveTunnelExitPort({
                hostId: hopIdsToWrite[i],
                preferredStart: hopHost?.portRangeStart,
                preferredEnd: hopHost?.portRangeEnd,
                currentPort: existingHopPort,
                reservedPorts: [
                  ...heldReservations.filter((item) => item.hostId === Number(hopIdsToWrite[i])).map((item) => item.port),
                  ...(i === 0 ? movingEntryPorts : []),
                ],
                sameTunnelResource: Number(existingHop?.id || 0) > 0 && existingHopPort > 0
                  ? {
                    tunnelId: id,
                    port: existingHopPort,
                    kind: "hop",
                    resourceId: Number(existingHop.id),
                  }
                  : undefined,
                excludeTunnelId: id,
                protocol: "both",
              });
              if (!reservation) throw new Error(`主机 ${hopHost?.name || hopIdsToWrite[i]} 已无可用端口`);
              heldReservations.push(reservation);
              port = reservation.port;
            }
            const normalizedHopConnectHost = i > 0 ? normalizedRequestedHopConnectHosts[i] : null;
            hops.push({ hostId: hopIdsToWrite[i], listenPort: port, connectHost: normalizedHopConnectHost });
          }
          await hopRepo.createTunnelHops(id, hops);
        } else if (switchToRegular) {
          await hopRepo.deleteTunnelHops(id);
        }
        if ((data as any).loadBalanceEnabled) {
          await hopRepo.replaceTunnelExitNodes(id, extraExitNodes);
        } else {
          await hopRepo.clearTunnelExitNodes(id);
          await hopRepo.clearForwardRuleTunnelExitsByTunnel(id);
        }
        const movedRuleHosts = entryHostId !== Number(tunnel.entryHostId)
          ? await hopRepo.syncTunnelRuleEntryHosts(id)
          : [];
        // `forwardRules.tunnelExitPort` belongs to the tunnel's exit Agent,
        // so changing the exit host/listener (or switching into a non-
        // ForwardX transport) invalidates every active GOST rule's previous
        // value.  Reconcile after endpoint rows are written: the helper can
        // then see the new listener/extra rows and, for nginx-stream, reuse
        // the listener reservation already held by this transaction.
        const shouldReconcileTunnelRulePorts = nextModeForRuntime !== "forwardx"
          && (exitHostChanged || listenerPortChanged || modeChanged || loadBalanceChanged);
        if (shouldReconcileTunnelRulePorts) {
          const reconciled = await hopRepo.reconcileTunnelRulePrimaryExitPorts(
            {
              ...tunnel,
              ...data,
              id,
              entryHostId,
              exitHostId,
              listenPort: Number((data as any).listenPort || (tunnel as any).listenPort || 0),
              mode: nextModeForRuntime,
            },
            {
              hostId: exitHostId,
              listenPort: Number((data as any).listenPort || (tunnel as any).listenPort || 0),
              reservations: heldReservations,
            },
          );
          if (reconciled.changed > 0) {
            keyChanged = true;
            appendPanelLog("info", `[Tunnel] exit rule ports reconciled tunnel=${id} host=${exitHostId} changed=${reconciled.changed}`);
          }
        }
        if ((data as any).loadBalanceEnabled) {
          // Mapping reconciliation runs after primary ports have been fixed;
          // it can therefore use the repaired primary value as its preference
          // without reintroducing a stale/out-of-policy port.
          await hopRepo.reconcileTunnelRuleExitMappings(id);
        }
        const ensuredMimic = nextDedicatedUdpPortEnabled ? await ensureConfiguredMimicPorts(id) : null;
        if (ensuredMimic?.changed && !keyChanged) {
          keyChanged = true;
          await db.updateTunnel(id, { isRunning: false } as any);
        }
        if (enabledChanged) {
          if (dbBool((data as any).isEnabled)) {
            await db.restoreForwardRulesByTunnel(id);
          } else {
            await db.disableForwardRulesByTunnel(id);
          }
        }
        if (keyChanged) {
          await db.resetForwardRulesByTunnel(id);
          await hopRepo.clearTunnelTestSnapshot(id, { clearHistory: topologyChanged });
        }
        if (keyChanged) {
          const existingExtraHostIds = (existingExtraExitNodes || []).map((node: any) => Number(node.hostId)).filter((hostId: number) => Number.isFinite(hostId) && hostId > 0);
          const nextExtraHostIds = extraExitNodes.map((node) => Number(node.hostId)).filter((hostId) => Number.isFinite(hostId) && hostId > 0);
          const previousEntryHostIds = await getTunnelEntryTestHostIds(tunnel);
          const nextEntryHostIds = await getTunnelEntryTestHostIds({
            ...tunnel,
            ...data,
            entryHostId,
            exitHostId,
            entryGroupId: (data as any).entryGroupId !== undefined ? (data as any).entryGroupId : (tunnel as any).entryGroupId,
          });
          const affectedHostIds = [
            ...previousEntryHostIds,
            ...nextEntryHostIds,
            (tunnel as any).entryHostId,
            (tunnel as any).exitHostId,
            entryHostId,
            exitHostId,
            ...existingHopHostIds,
            ...normalizedRequestedHopIds,
            ...existingExtraHostIds,
            ...nextExtraHostIds,
            ...movedRuleHosts,
          ];
          await afterDatabaseCommit(() => refreshTunnelRuntimeHosts(
            id, affectedHostIds, hopChanged ? "tunnel-hop-updated" : "tunnel-updated", { urgent: true },
          ));
        }
        const updatedTunnel = await db.getTunnelById(id);
        const hydratedTunnel = updatedTunnel ? (await attachTunnelEndpointHosts([updatedTunnel as any]))[0] : null;
        const accessScope = await getLinkAccessScope(ctx.user);
        const tunnelWithAvailability = hydratedTunnel
          ? attachTunnelAvailability(
            [hydratedTunnel],
            availabilityIndexForHydratedTunnels([hydratedTunnel]),
          )[0]
          : null;
        return {
          success: true,
          reset: keyChanged,
          syncedRuleCount: (modeChanged || forwardXVersionChanged) ? activeReferencedRuleCount : 0,
          tunnel: tunnelWithAvailability ? tunnelForUser(tunnelWithAvailability, accessScope) : null,
        };
        } finally {
          releaseHostPortReservations(heldReservations);
        }
      }))),
    deleteImpact: adminProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const tunnel = await db.getTunnelById(input.id);
        if (!tunnel) throw new Error("隧道不存在");
        if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) throw new Error("无权操作此隧道");
        return getTunnelDeleteImpact(input.id);
      }),
    delete: adminProcedure
      .input(z.object({ id: z.number(), confirmRules: z.boolean().optional() }))
      .mutation(async ({ input, ctx }) => withKeyedTaskLock(`tunnel:${input.id}`, async () => {
        const tunnel = await db.getTunnelById(input.id);
        if (!tunnel) throw new Error("隧道不存在");
        if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) throw new Error("无权操作此隧道");
        const impact = await getTunnelDeleteImpact(input.id);
        if (impact.forwardRuleCount > 0 && !input.confirmRules) {
          throw new Error(`此链路仍有关联转发规则 ${impact.forwardRuleCount} 条，请确认后再删除`);
        }
        clearTunnelRuntimeStatus(input.id);
        clearReverseTunnelConnection(input.id);
        await pushTunnelEndpointRefresh(tunnel, "tunnel-deleted", { urgent: true });
        await db.deleteTunnel(input.id);
        return { success: true };
      })),
    test: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => withKeyedTaskLock(`tunnel:${input.id}`, async () => {
        const tunnel = await db.getTunnelById(input.id);
        if (!tunnel) throw new Error("Tunnel not found");
        if (ctx.user.role !== "admin" && (isReverseTunnel(tunnel) || tunnel.userId !== ctx.user.id)) throw new Error("No permission to test this tunnel");
        await requireTunnelProtocolEnabled(tunnel);
        const entry = await db.getHostById(tunnel.entryHostId);
        const exit = await db.getHostById(tunnel.exitHostId);
        if (!entry) throw new Error("Entry Agent not found");
        if (!exit) throw new Error("Exit Agent not found");
        if (isReverseTunnel(tunnel)) {
          if (!dbBool(tunnel.isEnabled)) throw new Error("隧道已停用");
          if (tunnel.mode === "tls" && !isAgentVersionAtLeast(entry.agentVersion, AGENT_REVERSE_GOST_VERSION)) {
            throw new Error(`GOST TLS 反向隧道需要将入口 Agent 升级到 ${AGENT_REVERSE_GOST_VERSION} 或更高版本`);
          }
          const probes = planManualTunnelProbes({
            tunnel, hops: [], exits: [], entryHostIds: [Number(entry.id)],
            hosts: new Map([[Number(entry.id), entry], [Number(exit.id), exit]]),
          });
          const queued = await queueManualTunnelProbeBatch(tunnel, probes);
          await pushTunnelEndpointRefresh(tunnel, "reverse-tunnel-selftest", { urgent: true, refreshMode: "probe" });
          return queued;
        }
        appendPanelLog("info", `[TunnelTest] start tunnel=${tunnel.id} name=${tunnel.name} entryHost=${tunnel.entryHostId} exitHost=${tunnel.exitHostId} mode=${tunnel.mode} listenPort=${tunnel.listenPort}`);
        let tunnelHops = await hopRepo.getTunnelHops(Number(tunnel.id));
        const tunnelHopHostIds = Array.isArray(tunnelHops)
          ? tunnelHops.map((hop: any) => Number(hop.hostId)).filter((hostId: number) => Number.isFinite(hostId) && hostId > 0)
          : [];
        const tunnelExtraExitNodes = await hopRepo.getTunnelExitNodes(Number(tunnel.id));
        const tunnelExtraExitHostIds = (tunnelExtraExitNodes || [])
          .map((node: any) => Number(node.hostId))
          .filter((hostId: number) => Number.isFinite(hostId) && hostId > 0);
        const entryTestHostIds = await getTunnelEntryTestHostIds(tunnel);
        const runtimeRefreshMode = planManualTunnelTestRefresh({
          isRunning: dbBool(tunnel.isRunning),
          hopHostCount: tunnelHopHostIds.length,
          loadBalanceEnabled: dbBool(tunnel.loadBalanceEnabled),
          extraExitCount: tunnelExtraExitHostIds.length,
        });
        if (runtimeRefreshMode === "coordinated" && tunnelHopHostIds.length >= 3) {
          await refreshTunnelRuntimeHosts(Number(tunnel.id), [...entryTestHostIds, ...tunnelHopHostIds, ...tunnelExtraExitHostIds], "tunnel-test-refresh", { urgent: true });
        } else if (runtimeRefreshMode === "coordinated") {
          await refreshTunnelRuntimeHosts(Number(tunnel.id), [...entryTestHostIds, Number(tunnel.exitHostId), ...tunnelExtraExitHostIds], "tunnel-load-balance-test-refresh", { urgent: true });
        } else if (runtimeRefreshMode === "endpoint") {
          const testRefreshHostIds = Array.from(new Set([Number(tunnel.exitHostId), ...entryTestHostIds, ...tunnelExtraExitHostIds].filter((hostId) => Number.isFinite(hostId) && hostId > 0)));
          const pushedResults = testRefreshHostIds.map((hostId) => pushAgentRefresh(hostId, "tunnel-test-refresh", { urgent: true }));
          const pushed = pushedResults.every(Boolean);
          appendPanelLog(
            pushed ? "info" : "warn",
            pushed
              ? `[TunnelTest] tunnel=${tunnel.id} exit service not applied yet; pushed refresh to exit Agent(s)`
              : `[TunnelTest] tunnel=${tunnel.id} exit service not applied yet; one or more exit Agent event streams unavailable, test will still be queued`
          );
        }
        const target = getTunnelDialHost(tunnel, exit);
        let targetPort = Number(tunnel.listenPort) || 0;
        if (targetPort <= 0) {
          if (Array.isArray(tunnelHops) && tunnelHops.length >= 2) {
            targetPort = Number((tunnelHops[tunnelHops.length - 1] as any).listenPort) || 0;
            if (targetPort > 0) {
              await db.updateTunnel(tunnel.id, { listenPort: targetPort } as any);
              appendPanelLog("warn", `[TunnelTest] tunnel=${tunnel.id} listenPort repaired from hops: ${targetPort}`);
            }
          } else {
            // Legacy/broken data fallback: allocate a valid exit listen port on demand.
            const reservation = await hopRepo.reserveTunnelExitPort({
              hostId: Number(tunnel.exitHostId),
              preferredStart: (exit as any).portRangeStart,
              preferredEnd: (exit as any).portRangeEnd,
              currentPort: 0,
              protocol: "both",
            });
            if (reservation) {
              try {
              targetPort = reservation.port;
              await db.updateTunnel(tunnel.id, { listenPort: targetPort, isRunning: false } as any);
              if (Array.isArray(tunnelHops) && tunnelHops.length > 0) {
                const repairedHops = tunnelHops.map((hop: any, idx: number) => ({
                  hostId: Number(hop.hostId),
                  listenPort: idx === tunnelHops.length - 1 ? targetPort : Number(hop.listenPort) || 0,
                  connectHost: String(hop.connectHost || "").trim() || null,
                }));
                await hopRepo.createTunnelHops(Number(tunnel.id), repairedHops);
                tunnelHops = await hopRepo.getTunnelHops(Number(tunnel.id));
              }
              appendPanelLog("warn", `[TunnelTest] tunnel=${tunnel.id} listenPort auto-assigned: ${targetPort}`);
              await pushTunnelEndpointRefresh(tunnel as any, "tunnel-test-port-repair");
              } finally {
                reservation.release();
              }
            }
          }
        }
        if (!target || !targetPort) {
          const message = `TUNNEL_TEST_TARGET_INVALID target=${target || "-"} port=${targetPort || "-"}`;
          await db.updateTunnelTestResult(tunnel.id, { status: "failed", latencyMs: null, message });
          await db.insertTunnelLatencyStat({ tunnelId: tunnel.id, latencyMs: null, isTimeout: true }, { message });
          appendPanelLog("error", `[TunnelTest] tunnel=${tunnel.id} invalid test target. exitHost=${exit.id} target=${target || "-"} port=${targetPort || "-"}`);
          return { success: false, latencyMs: null, message };
        }
        const hostIds = Array.from(new Set([...entryTestHostIds, ...tunnelHopHostIds, Number(tunnel.exitHostId), ...tunnelExtraExitHostIds]));
        const hostRows = await Promise.all(hostIds.map(id => db.getHostById(id)));
        const probes = planManualTunnelProbes({
          tunnel: { ...tunnel, listenPort: targetPort }, hops: tunnelHops || [],
          exits: tunnelExtraExitNodes || [], entryHostIds: entryTestHostIds,
          hosts: new Map(hostIds.map((id, index) => [id, hostRows[index]])),
        });
        const queued = await queueManualTunnelProbeBatch(tunnel, probes);
        const sourceHosts = Array.from(new Set(probes.map(probe => probe.fromHostId)));
        const delivered = sourceHosts.filter(id => pushAgentRefresh(id, "tunnel-selftest", { urgent: true })).length;
        appendPanelLog(delivered === sourceHosts.length ? "info" : "warn",
          `[TunnelTest] queued tunnel=${tunnel.id} batch=${queued.batchId} segments=${probes.length} sourceHosts=${sourceHosts.length} pushed=${delivered}; offline streams use heartbeat delivery`);
        return queued;
      })),
  });

