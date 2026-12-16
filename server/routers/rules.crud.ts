import {checkFamilyBackend,effectiveFamilies,ruleFamilies} from "../forwardFamily";
import { RuleSourcePortError } from "../rulePortError";
import { dbBool } from "../dbBoolean";
import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { assertNoDirectSelfForwardLoop } from "../directForwardLoop";
import { ruleLimitInputShape, ruleLimitPatch, hasRuleLimitInput, validateRuleLimitInput, validateRuleRateLimitTargets } from "./ruleLimitInput";
import { assertRuleWritable, isAdminManagedRule } from "../../shared/ruleLimits";
import { reconcileRuleLimits } from "../ruleLimits";
import * as db from "../db";
import { pushAgentRefresh } from "../agentEvents";
import { forwardTypeSchema } from "./schemas";
import {
  pushTunnelEndpointRefresh,
  refreshUserForwardEndpoints,
  requireHostUseAccess,
  requireTunnelUseOrTrafficBillingAccess,
} from "./helpers";
import { requireRuleProtocolEnabled } from "../forwardProtocolSettings";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { isTelegramBotReady } from "../telegramReady";
import {
  releaseHostPortReservations,
  reserveAvailableHostPort,
  reserveSpecificHostPort,
  reservedHostPorts,
  tryReserveHostPort,
  type HostPortReservation,
} from "../portReservations";
import { ensureTunnelListenerPortPolicy, reserveTunnelExitPort, tunnelRuleNeedsExitPort, usesSharedTunnelPrimaryListener, usesSharedGostTunnelListener } from "../repositories/tunnelRepository";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "../keyedTaskLock";
import { mapWithConcurrency } from "../asyncPool";
import { reserveRuleCreateQuota, type RuleQuotaReservation } from "../ruleQuotaReservations";
import { resolveRuleOperationOwner } from "../ruleOperationOwner";
import { personalRuleGroupIdsSchema } from "../../shared/ruleGroups";
import { assertPersonalRuleGroups } from "../repositories/ruleGroupRepository";

const targetHostSchema = z.string().min(1).max(253).refine(
  (v) => /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(v.trim()),
  "请输入有效的 IP 地址或域名"
);

const failoverTargetSchema = z.object({
  targetIp: z.string().max(253).optional().default(""),
  targetPort: z.number().int().min(0).max(65535).optional().default(0),
});
const strictFailoverTargetSchema = z.object({
  targetIp: targetHostSchema,
  targetPort: z.number().int().min(1).max(65535),
});
const failoverStrategySchema = z.enum(["fallback", "round_robin", "random", "ip_hash"]);
const MAX_FAILOVER_TARGETS = 10;
const mainBackupGostTunnelModes = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);

function isMainBackupGostTunnelMode(mode: unknown) {
  return mainBackupGostTunnelModes.has(String(mode || "").toLowerCase());
}


const failoverInputShape = {
  failoverEnabled: z.boolean().optional(),
  failoverStrategy: failoverStrategySchema.optional(),
  failoverTargets: z.array(failoverTargetSchema).max(MAX_FAILOVER_TARGETS).optional(),
  failoverSeconds: z.number().int().min(10).max(3600).optional(),
  recoverSeconds: z.number().int().min(10).max(3600).optional(),
  autoFailback: z.boolean().optional(),
} as const;

const proxyProtocolVersionSchema = z.union([z.literal(1), z.literal(2)]);

const proxyProtocolInputShape = {
  proxyProtocolReceive: z.boolean().optional(),
  proxyProtocolSend: z.boolean().optional(),
  proxyProtocolExitReceive: z.boolean().optional(),
  proxyProtocolExitSend: z.boolean().optional(),
  proxyProtocolVersion: proxyProtocolVersionSchema.optional(),
} as const;

const transportTuningInputShape = {
  tcpFastOpen: z.boolean().optional(),
  udpOverTcp: z.boolean().optional(),
  udpOverTcpPort: z.number().int().min(0).max(65535).nullable().optional(),
} as const;

async function requireRuleTelegramNotifyReady(enabled?: boolean) {
  if (!enabled) return;
  if (!(await isTelegramBotReady())) {
    throw new Error("请先在系统设置中配置并启用 Telegram 机器人，再开启异常TG提醒");
  }
}

type FailoverInput = {
  failoverEnabled?: boolean;
  failoverStrategy?: z.infer<typeof failoverStrategySchema>;
  failoverTargets?: Array<{ targetIp?: string; targetPort?: number }>;
  failoverSeconds?: number;
  recoverSeconds?: number;
  autoFailback?: boolean;
};

function parseFailoverTargets(raw: unknown) {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((target) => ({ targetIp: String(target?.targetIp || "").trim(), targetPort: Number(target?.targetPort) }))
      .filter((target) => target.targetIp && target.targetPort >= 1 && target.targetPort <= 65535)
      .slice(0, MAX_FAILOVER_TARGETS);
  } catch {
    return [];
  }
}

export function normalizeFailoverInput(input: FailoverInput, protocol?: string | null) {
  const enabled = !!input.failoverEnabled;
  const targets: Array<{ targetIp: string; targetPort: number }> = [];
  if (enabled && protocol && protocol !== "tcp") {
    throw new Error("主备模式当前仅支持 TCP 协议");
  }
  if (enabled) {
    for (const target of input.failoverTargets || []) {
      const targetIp = String(target.targetIp || "").trim();
      const targetPort = Number(target.targetPort || 0);
      if (!targetIp && !targetPort) continue;
      if (!targetIp || !targetPort) {
        throw new Error("备用出站需要同时填写地址和端口，完全空白的行可以保留");
      }
      const parsed = strictFailoverTargetSchema.safeParse({ targetIp, targetPort });
      if (!parsed.success) throw new Error("备用出站地址或端口格式不正确");
      targets.push(parsed.data);
      if (targets.length >= MAX_FAILOVER_TARGETS) break;
    }
  }
  if (enabled && targets.length === 0) {
    throw new Error("开启主备模式后至少需要配置一个备用出站");
  }
  return {
    failoverEnabled: enabled,
    failoverStrategy: input.failoverStrategy || "fallback",
    failoverTargets: enabled ? JSON.stringify(targets) : null,
    failoverSeconds: input.failoverSeconds ?? 60,
    recoverSeconds: input.recoverSeconds ?? 120,
    autoFailback: input.autoFailback ?? true,
  };
}

export function normalizeProxyProtocolInput(input: {
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolExitReceive?: boolean;
  proxyProtocolExitSend?: boolean;
  proxyProtocolVersion?: number;
  failoverEnabled?: boolean;
}, protocol?: string | null, forwardType?: string | null, isForwardChain?: boolean, options?: { clearUnsupported?: boolean; tunnelRoute?: boolean }) {
  const clearUnsupported = options?.clearUnsupported ?? false;
  const protocolSupported = !protocol || protocol === "tcp" || protocol === "both";
  const forwardTypeSupported = forwardType === "gost" || forwardType === "realm";
  const tunnelRoute = !!options?.tunnelRoute;
  const receive = !isForwardChain && protocolSupported && forwardTypeSupported && dbBool(input.proxyProtocolReceive);
  const send = !isForwardChain && protocolSupported && forwardTypeSupported && dbBool(input.proxyProtocolSend);
  const tunnelProxySupported = tunnelRoute && forwardType === "gost";
  const exitReceive = tunnelProxySupported && !isForwardChain && protocolSupported && dbBool(input.proxyProtocolExitReceive);
  const exitSend = tunnelProxySupported && !isForwardChain && protocolSupported && dbBool(input.proxyProtocolExitSend);
  const version = Number(input.proxyProtocolVersion) === 2 ? 2 : 1;
  if (!receive && !send && !exitReceive && !exitSend) {
    if (clearUnsupported) return {
      proxyProtocolReceive: false,
      proxyProtocolSend: false,
      proxyProtocolExitReceive: false,
      proxyProtocolExitSend: false,
      proxyProtocolVersion: 1,
    };
    if ((dbBool(input.proxyProtocolReceive) || dbBool(input.proxyProtocolSend) || dbBool(input.proxyProtocolExitReceive) || dbBool(input.proxyProtocolExitSend)) && protocol && protocol !== "tcp" && protocol !== "both") {
      throw new Error("PROXY Protocol 仅支持 TCP 协议");
    }
    if ((dbBool(input.proxyProtocolReceive) || dbBool(input.proxyProtocolSend) || dbBool(input.proxyProtocolExitReceive) || dbBool(input.proxyProtocolExitSend)) && !forwardTypeSupported) {
      throw new Error("PROXY Protocol 仅支持 GOST 端口转发、GOST 隧道和自定义加密隧道");
    }
    return {
      proxyProtocolReceive: false,
      proxyProtocolSend: false,
      proxyProtocolExitReceive: false,
      proxyProtocolExitSend: false,
      proxyProtocolVersion: 1,
    };
  }
  return {
    proxyProtocolReceive: receive,
    proxyProtocolSend: send,
    proxyProtocolExitReceive: exitReceive,
    proxyProtocolExitSend: exitSend,
    proxyProtocolVersion: version,
  };
}
export function normalizeTransportTuningInput(input: {
  tcpFastOpen?: boolean;
  udpOverTcp?: boolean;
  udpOverTcpPort?: number | null;
}, protocol?: string | null, forwardType?: string | null, isForwardChain?: boolean, options?: { clearUnsupported?: boolean; tunnelRoute?: boolean; forwardxTunnel?: boolean }) {
  const clearUnsupported = options?.clearUnsupported ?? false;
  const protocolSupported = !protocol || protocol === "tcp" || protocol === "both";
  const udpOverTcpProtocolSupported = protocol === "udp" || protocol === "both";
  const tunnelRoute = !!options?.tunnelRoute;
  const forwardxTunnel = !!options?.forwardxTunnel;
  const fastOpenSupported = !isForwardChain && protocolSupported
    && forwardType === "gost" && tunnelRoute && forwardxTunnel;
  const udpOverTcpSupported = !isForwardChain && udpOverTcpProtocolSupported && forwardType === "gost" && tunnelRoute && forwardxTunnel;
  const tcpFastOpen = fastOpenSupported && dbBool(input.tcpFastOpen);
  const udpOverTcp = udpOverTcpSupported && dbBool(input.udpOverTcp);
  if (dbBool(input.udpOverTcp) && !udpOverTcpSupported && !clearUnsupported) {
    if (protocol !== "udp" && protocol !== "both") {
      throw new Error("UDP 混淆仅支持 UDP 或 TCP+UDP 规则");
    }
    throw new Error("UDP 混淆仅支持 ForwardX 自定义加密隧道的 UDP/TCP+UDP 规则");
  }
  if (!clearUnsupported && !udpOverTcp && dbBool(input.tcpFastOpen) && !fastOpenSupported) {
    if (!protocolSupported) throw new Error("TCP Fast Open 仅支持 TCP 协议");
    throw new Error("当前转发方式不支持 TCP Fast Open");
  }
  return { tcpFastOpen, udpOverTcp, udpOverTcpPort: null };
}

function tunnelRuntimeOptionInput(tunnel: any | null | undefined) {
  if (!tunnel) return {};
  return {
    proxyProtocolReceive: dbBool(tunnel.proxyProtocolReceive),
    proxyProtocolSend: dbBool(tunnel.proxyProtocolSend),
    proxyProtocolExitReceive: dbBool(tunnel.proxyProtocolExitReceive),
    proxyProtocolExitSend: dbBool(tunnel.proxyProtocolExitSend),
    proxyProtocolVersion: Number(tunnel.proxyProtocolVersion) === 2 ? 2 : 1,
    tcpFastOpen: dbBool(tunnel.tcpFastOpen),
    udpOverTcp: dbBool(tunnel.udpOverTcp),
    udpOverTcpPort: null,
  };
}

function normalizeRuleTargetIp(input: string, _options: { tunnelId?: number | null }) {
  return String(input || "").trim();
}

/**
 * GOST rules all follow their tunnel endpoint. Nginx Stream retains the
 * first-active-rule convention because it cannot carry arbitrary Relay targets.
 */
async function preferredSharedTunnelListenPort(tunnel: any, ruleId = 0, enabled = true) {
  if (!usesSharedTunnelPrimaryListener(tunnel)) return null;
  const tunnelId = Number(tunnel?.id || 0);
  const listenPort = Number(tunnel?.listenPort || 0);
  if (tunnelId <= 0 || listenPort <= 0 || (!usesSharedGostTunnelListener(tunnel) && !dbBool(enabled, true))) return null;
  if (usesSharedGostTunnelListener(tunnel)) return listenPort;
  const rules = await db.getForwardRulesByTunnel(tunnelId);
  const activeIds = (rules as any[])
    .filter((candidate) => (
      candidate
      && !dbBool(candidate.isForwardGroupTemplate)
      && !dbBool(candidate.pendingDelete)
      && dbBool(candidate.isEnabled)
      && String(candidate.forwardType || "").trim().toLowerCase() === "gost"
      && (!ruleId || Number(candidate.id) !== ruleId)
    ))
    .map((candidate) => Number(candidate.id || 0))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (ruleId > 0) activeIds.push(ruleId);
  const primaryId = activeIds.length > 0 ? Math.min(...activeIds) : 0;
  // A new rule is primary only when no other active rule already owns this
  // tunnel. Existing rules are primary when they are the lowest active id.
  if (ruleId > 0 ? primaryId !== ruleId : activeIds.length > 0) return null;
  return listenPort;
}

function normalizeLockedForwardType(value: unknown) {
  const parsed = forwardTypeSchema.safeParse(String(value || ""));
  return parsed.success ? parsed.data : "iptables";
}

function lockedForwardTypeForGroup(group: any, fallback: unknown = "iptables") {
  const groupMode = String(group?.groupMode || "failover");
  const groupType = String(group?.groupType || "host");
  if (groupMode !== "chain" && groupType === "tunnel") return "gost";
  return normalizeLockedForwardType(group?.forwardType || fallback);
}

async function forwardGroupTunnelMembersSupportMainBackup(group: any) {
  const members = Array.isArray(group?.members) ? group.members : [];
  const tunnelMembers = members.filter((member: any) => dbBool(member?.isEnabled, true) && Number(member?.tunnelId || 0) > 0);
  if (tunnelMembers.length === 0) return false;
  for (const member of tunnelMembers) {
    const tunnel = await db.getTunnelById(Number(member.tunnelId));
    if (!isMainBackupGostTunnelMode((tunnel as any)?.mode)) return false;
  }
  return true;
}

function isFailoverHotUpdate(input: Record<string, unknown>, rule: any, nextHostId: number, nextTunnelId: number | null) {
  const changedFields = [
    "sourcePort",
    "listenFamily","targetFamily",
    "targetIp",
    "targetPort",
    "forwardType",
    "protocol",
    "gostMode",
    "gostRelayHost",
    "gostRelayPort",
    "tunnelId",
    "tunnelExitPort",
    "hostId",
    "failoverEnabled",
    "failoverStrategy",
    "failoverTargets",
    "failoverSeconds",
    "recoverSeconds",
    "autoFailback",
  ].filter((field) => input[field] !== undefined && input[field] !== rule?.[field]);
  if (changedFields.length === 0) return false;
  if (!dbBool(rule?.isEnabled) || !dbBool(rule?.isRunning) || !dbBool(rule?.failoverEnabled)) return false;
  if (input.failoverEnabled === false) return false;
  if (String(input.forwardType ?? rule.forwardType) !== "gost") return false;
  if (String(input.protocol ?? rule.protocol) !== "tcp") return false;
  if (Number(nextHostId) !== Number(rule.hostId)) return false;
  if (Number(nextTunnelId || 0) !== Number(rule.tunnelId || 0)) return false;

  const hotFields = new Set([
    "targetIp",
    "targetPort",
    "failoverStrategy",
    "failoverTargets",
    "failoverSeconds",
    "recoverSeconds",
    "autoFailback",
  ]);
  return changedFields.every((field) => hotFields.has(field));
}

export function requireMainBackupAllowed(options: {
  enabled?: boolean;
  protocol?: string | null;
  forwardType?: string | null;
  tunnelId?: number | null;
  tunnelMode?: string | null;
  isTunnelRoute?: boolean;
  isPortForwardGroup?: boolean;
  isAdmin: boolean;
}) {
  if (!options.enabled) return;
  if (options.protocol && options.protocol !== "tcp") {
    throw new Error("出站策略当前仅支持 TCP 协议");
  }
  if (options.forwardType !== "gost") {
    throw new Error("出站策略仅支持 GOST 端口转发和 GOST 隧道");
  }
  const isTunnelRoute = !!options.isTunnelRoute || Number(options.tunnelId || 0) > 0;
  if (isTunnelRoute && options.tunnelMode !== undefined && !isMainBackupGostTunnelMode(options.tunnelMode)) {
    throw new Error("出站策略仅支持 GOST 隧道");
  }
  if (!options.isAdmin && !isTunnelRoute && !options.isPortForwardGroup) {
    throw new Error("普通用户的普通端口转发不支持出站策略，请使用 GOST 隧道转发或联系管理员");
  }
}

async function requireForwardAccessReady(userId: number, options?: { allowTrafficBillingRecovery?: boolean }) {
  const check = await db.ensureUserForwardAccessReady(userId, options);
  if (!check.allowed) {
    throw new Error(check.message || "转发权限已暂停，请续费后再启用规则");
  }
  return check.user || await db.getUserById(userId);
}

async function requireTrafficBillingBalanceForRule(userId: number, isTrafficBillingRule: boolean, message = "流量计费余额不足，请充值后再使用该计费资源") {
  if (!isTrafficBillingRule) return;
  const user = await db.getUserById(userId);
  if (Number((user as any)?.balanceCents || 0) <= 0) {
    throw new Error(message);
  }
}

function requireForwardTypeAllowedForActor(
  actor: { role: string; allowedForwardTypes?: string | null },
  forwardType: string,
) {
  if (actor.role === "admin") return;
  const allowedRaw = actor.allowedForwardTypes;
  if (allowedRaw === null || allowedRaw === undefined) return;
  const allowed = new Set(allowedRaw.split(",").map((value) => value.trim()).filter(Boolean));
  if (!allowed.has(forwardType)) {
    throw new Error(`您没有使用 ${forwardType} 转发方式的权限，请联系管理员`);
  }
}

async function prepareDirectRuleRouteForActor(
  actor: { id: number; role: string; allowedForwardTypes?: string | null },
  input: { forwardType: string; tunnelId?: number | null; hostId?: number | null },
) {
  requireForwardTypeAllowedForActor(actor, input.forwardType);
  if (input.tunnelId && input.forwardType !== "gost") {
    throw new Error("隧道转发必须使用已创建的隧道协议，请先创建隧道后再选择使用。");
  }
  const tunnelId = input.forwardType === "gost" ? Number(input.tunnelId || 0) || null : null;
  const actorContext = { user: actor };
  let hostId = Number(input.hostId || 0);
  let selectedTunnelForRule: any = null;
  let isTrafficBillingRule = false;
  if (tunnelId) {
    const access = await requireTunnelUseOrTrafficBillingAccess(actorContext, tunnelId);
    selectedTunnelForRule = access.tunnel;
    isTrafficBillingRule = !!access.isTrafficBillingResource;
    if (!dbBool(selectedTunnelForRule.isEnabled)) throw new Error("所选隧道已停用");
    const entryHostId = Number(selectedTunnelForRule.entryHostId || 0);
    if (hostId > 0 && hostId !== entryHostId) {
      throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
    }
    hostId = entryHostId;
  } else {
    if (!hostId) throw new Error("请选择所属主机");
    const access = await requireHostUseAccess(actorContext, hostId);
    isTrafficBillingRule = !!access.isTrafficBillingResource;
    if (actor.role !== "admin" && !isTrafficBillingRule) {
      throw new Error("普通端口转发请先创建转发组或转发链后再新增规则。");
    }
  }

  let currentUser = await db.getUserById(actor.id);
  if (actor.role !== "admin") {
    currentUser = await requireForwardAccessReady(actor.id, { allowTrafficBillingRecovery: isTrafficBillingRule });
    await requireTrafficBillingBalanceForRule(actor.id, isTrafficBillingRule);
    if (String(selectedTunnelForRule?.mode || "").toLowerCase() === "forwardx" && !(currentUser as any)?.canAddRules) {
      throw new Error("无权使用 ForwardX 加密隧道");
    }
    if (currentUser?.expiresAt && new Date(currentUser.expiresAt) <= new Date()) {
      throw new Error("您的账户已到期，无法添加或启用规则");
    }
  }
  return { currentUser, hostId, tunnelId, selectedTunnelForRule, isTrafficBillingRule };
}

async function forwardGroupTrafficBillingCandidates(group: any) {
  const candidates: Array<{ resourceType: "host" | "tunnel" | "forward_group"; resourceId: number; member: boolean }> = [];
  const groupId = Number((group as any).id || 0);
  if (groupId > 0) candidates.push({ resourceType: "forward_group", resourceId: groupId, member: false });
  const pending = [group];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const current = pending.shift();
    const currentId = Number(current?.id || 0);
    if (currentId <= 0 || visited.has(currentId)) continue;
    visited.add(currentId);
    const members = Array.isArray(current?.members) ? current.members : [];
    for (const member of members) {
      if (!dbBool(member?.isEnabled, true)) continue;
      const resourceType = member.memberType === "tunnel" ? "tunnel" : member.memberType === "host" ? "host" : null;
      const resourceId = resourceType === "tunnel" ? Number(member.tunnelId || 0) : resourceType === "host" ? Number(member.hostId || 0) : 0;
      if (!resourceType || resourceId <= 0) continue;
      candidates.push({ resourceType, resourceId, member: true });
    }
    const entryGroupId = Number(current?.entryGroupId || 0);
    if (entryGroupId > 0 && !visited.has(entryGroupId)) {
      const entryGroup = await db.getForwardGroupById(entryGroupId);
      if (entryGroup) pending.push(entryGroup);
    }
  }
  return Array.from(new Map(candidates.map((candidate) => [
    `${candidate.resourceType}:${candidate.resourceId}`,
    candidate,
  ])).values());
}

async function requireForwardGroupUseAccess(
  ctx: { user: { id: number; role: string } },
  forwardGroupId: number,
) {
  if (ctx.user.role === "admin") return { isTrafficBillingResource: false };
  const [group, snapshot] = await Promise.all([
    db.getForwardGroupById(forwardGroupId),
    db.getTrafficBillingAccessSnapshot(ctx.user.id),
  ]);
  if (!group) throw new Error("转发组不存在");
  if (snapshot.status === "failed") throw new Error("流量计费授权状态暂时无法确认，请稍后重试");
  let isTrafficBillingResource = false;
  let rootIsTrafficBillingResource = false;
  for (const candidate of await forwardGroupTrafficBillingCandidates(group)) {
    const state = db.trafficBillingSnapshotResourceState(snapshot, candidate.resourceType, candidate.resourceId);
    if (!state.active) continue;
    isTrafficBillingResource = true;
    if (!candidate.member) rootIsTrafficBillingResource = true;
    if (state.usable) continue;
    if (candidate.member) {
      throw new Error("转发组包含需要额外授权的流量计费成员，请联系管理员授权");
    }
    throw new Error("您没有使用该转发计费资源的权限，请联系管理员授权");
  }
  if (!rootIsTrafficBillingResource) {
    const hasPermission = await db.checkUserForwardGroupPermission(ctx.user.id, forwardGroupId);
    if (!hasPermission) throw new Error("无权使用该转发组");
  }
  return { isTrafficBillingResource };
}

async function assertRulePortWithinEntryPolicy(options: {
  hostId: number;
  sourcePort: number;
  tunnelId?: number | null;
  tunnel?: any;
}) {
  const port = Number(options.sourcePort || 0);
  if (!port) return;
  let policy = portPolicyFrom(null);
  if (Number(options.tunnelId || 0) > 0) {
    const tunnel = options.tunnel || await db.getTunnelById(Number(options.tunnelId));
    const entryHost = await db.getHostById(Number((tunnel as any)?.entryHostId || options.hostId));
    policy = combineHostPortPolicyWithRange(
      entryHost as any,
      (tunnel as any)?.portRangeStart,
      (tunnel as any)?.portRangeEnd,
    );
  } else {
    const host = await db.getHostById(Number(options.hostId));
    policy = portPolicyFrom(host as any);
  }
  if (!isPortAllowedByPolicy(port, policy)) {
    throw new RuleSourcePortError(portPolicyErrorMessage(policy, "入口端口"));
  }
}

async function assertRulePortWithinUserPlanRange(options: {
  userId: number;
  hostId: number;
  sourcePort: number;
  tunnelId?: number | null;
}) {
  const port = Number(options.sourcePort || 0);
  if (!port) return;
  const planRange = await db.getUserPlanPortRange(
    Number(options.userId),
    Number(options.hostId),
    Number(options.tunnelId || 0) || undefined,
  );
  if (planRange && !db.isPortAllowedByUserPlanRange(port, planRange)) {
    const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
    throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 区间内`);
  }
}

async function assertForwardGroupPortWithinUserPlanRange(options: {
  userId: number;
  forwardGroupId: number;
  sourcePort: number;
}) {
  const port = Number(options.sourcePort || 0);
  if (!port) return;
  const planRange = await db.getUserForwardGroupPlanPortRange(
    Number(options.userId),
    Number(options.forwardGroupId),
  );
  if (planRange && !db.isPortAllowedByUserPlanRange(port, planRange)) {
    const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
    throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 区间内`);
  }
}

async function settleTrafficBillingForDeletedRule(rule: any) {
  const billed = await withKeyedTaskLock(trafficBillingUserLockKey(rule.userId), async () => {
    const billingResource = await db.findTrafficBillingResourceForRule(rule);
    const fallback = db.trafficBillingResourceCandidatesForRule(rule)[0];
    const resource = billingResource || fallback;
    const result = resource
      ? await db.settleTrafficBillingRuleOnDelete({
        userId: Number(rule.userId),
        ruleId: Number(rule.id),
        resourceType: resource.resourceType,
        resourceId: resource.resourceId,
      })
      : null;
    // Keep settlement and the state transition under the same user lock so a
    // traffic report cannot create fresh unsettled usage between them.
    await db.markForwardRulePendingDelete(Number(rule.id));
    return result;
  });
  if (billed && Number(billed.balanceAfterCents) < 0) {
    await db.setUserForwardAccess(Number(rule.userId), false, "traffic_billing_balance");
    await refreshUserForwardEndpoints(Number(rule.userId), "traffic-billing-delete-balance-negative");
  }
  return billed;
}

async function refreshPendingTemplateChildren(childRules: any[], reason: string) {
  const refreshedTunnelIds = new Set<number>();
  for (const child of childRules) {
    const tunnelId = Number((child as any).tunnelId || 0);
    if (tunnelId > 0 && !refreshedTunnelIds.has(tunnelId)) {
      refreshedTunnelIds.add(tunnelId);
      const tunnel = await db.getTunnelById(tunnelId);
      if (tunnel) await pushTunnelEndpointRefresh(tunnel, reason);
    }
  }
  const hostIds = Array.from(new Set(childRules
    .map((child: any) => Number(child.hostId || 0))
    .filter((hostId: number) => hostId > 0)));
  for (const hostId of hostIds) pushAgentRefresh(hostId, reason);
}

async function markTemplateChildrenPendingDelete(
  templateRuleId: number,
  reason: string,
  options: { deferRefresh?: boolean } = {},
) {
  const childRules = await db.getForwardGroupChildRulesForTemplate(templateRuleId);
  for (const child of childRules as any[]) {
    await settleTrafficBillingForDeletedRule(child);
    const tunnelId = Number((child as any).tunnelId || 0);
    if (tunnelId) {
      await db.updateTunnel(tunnelId, { isRunning: false } as any);
    }
  }
  if (!options.deferRefresh) await refreshPendingTemplateChildren(childRules as any[], reason);
  return childRules;
}

export async function deleteForwardRuleForActor(
  actor: { id: number; role: string },
  ruleId: number,
  options: { reasonPrefix?: string } = {},
) {
  return withKeyedTaskLock(`rule:${ruleId}`, async () => {
    const rule = await db.getForwardRuleById(ruleId);
    if (!rule || dbBool((rule as any).pendingDelete)) throw new Error("规则不存在或已删除");
    if (actor.role !== "admin" && rule.userId !== actor.id) throw new Error("无权操作此规则");
    assertRuleWritable(actor, rule);
    if ((rule as any).forwardGroupRuleId) throw new Error("转发组成员规则由系统维护，不能直接删除");
    const reasonPrefix = String(options.reasonPrefix || "forward-rule").trim() || "forward-rule";
    let chargedCents = 0;
    let balanceAfterCents: number | null = null;
    const collectBilling = (billed: any) => {
      if (!billed) return;
      chargedCents += Math.max(0, Number(billed.amountCents || 0));
      if (Number.isFinite(Number(billed.balanceAfterCents))) balanceAfterCents = Number(billed.balanceAfterCents);
    };

    if ((rule as any).isForwardGroupTemplate) {
      const childRules = await db.getForwardGroupChildRulesForTemplate(ruleId);
      for (const child of childRules as any[]) {
        collectBilling(await settleTrafficBillingForDeletedRule(child));
        const childTunnelId = Number((child as any).tunnelId || 0);
        if (childTunnelId > 0) {
          const tunnel = await db.getTunnelById(childTunnelId);
          await db.updateTunnel(childTunnelId, { isRunning: false } as any);
          if (tunnel) await pushTunnelEndpointRefresh(tunnel, `${reasonPrefix}-group-deleted`);
        }
        pushAgentRefresh(Number(child.hostId), `${reasonPrefix}-group-deleted`);
      }
      collectBilling(await settleTrafficBillingForDeletedRule(rule));
      await db.runForwardGroupFailover(Number((rule as any).forwardGroupId || 0));
      // Templates never run on an Agent, so they cannot receive a runtime stop ACK.
      // Their managed children remain pending until each Agent confirms removal.
      await db.finalizeForwardRuleDelete(ruleId);
      return { success: true, rule, childRules, chargedCents, balanceAfterCents };
    }

    collectBilling(await settleTrafficBillingForDeletedRule(rule));
    if ((rule as any).tunnelId) {
      const tunnel = await db.getTunnelById((rule as any).tunnelId);
      await db.updateTunnel((rule as any).tunnelId, { isRunning: false } as any);
      if (tunnel) await pushTunnelEndpointRefresh(tunnel, `${reasonPrefix}-deleted`);
    }
    pushAgentRefresh(rule.hostId, `${reasonPrefix}-deleted`);
    return { success: true, rule, childRules: [] as any[], chargedCents, balanceAfterCents };
  });
}

export async function toggleForwardRuleForActor(
  actor: { id: number; role: string },
  ruleId: number,
  isEnabled: boolean,
  options: { reasonPrefix?: string; restartOnly?: boolean } = {},
) {
  return withKeyedTaskLock(`rule:${ruleId}`, async () => {
    let sourcePortReservation: HostPortReservation | null = null;
    try {
      const rule = await db.getForwardRuleById(ruleId);
      if (!rule || dbBool((rule as any).pendingDelete)) throw new Error("规则不存在或已删除");
      if (actor.role !== "admin" && rule.userId !== actor.id) throw new Error("无权操作此规则");
      assertRuleWritable(actor, rule);
      if ((rule as any).forwardGroupRuleId) throw new Error("转发组成员规则由系统维护，不能直接开关");
      // Check under the rule lock: a concurrent pause must never be undone by restart.
      if (options.restartOnly && !dbBool(rule.isEnabled)) return { success: true, rule, skipped: true };
      if ((rule as any).isForwardGroupTemplate) {
        if (actor.role !== "admin") {
          const groupId = Number((rule as any).forwardGroupId || 0);
          if (isEnabled) {
            if (!groupId) throw new Error("转发组不存在");
            const access = await requireForwardGroupUseAccess({ user: actor }, groupId);
            const owner = await requireForwardAccessReady(actor.id, { allowTrafficBillingRecovery: access.isTrafficBillingResource });
            await requireTrafficBillingBalanceForRule(actor.id, access.isTrafficBillingResource);
            if (owner.expiresAt && new Date(owner.expiresAt) <= new Date()) {
              throw new Error("套餐已到期，请续费后再启用规则");
            }
            await assertForwardGroupPortWithinUserPlanRange({
              userId: actor.id,
              forwardGroupId: groupId,
              sourcePort: Number(rule.sourcePort),
            });
          }
        }
        if (isEnabled) {
          const groupId = Number((rule as any).forwardGroupId || 0);
          const group = await db.validateForwardGroupRuleConfig(groupId, {
            sourcePort: rule.sourcePort,
            protocol: (rule as any).protocol,
            excludeTemplateRuleId: rule.id,
          });
          const isForwardChain = (group as any).groupMode === "chain";
          const isPortGroup = (group as any).groupMode === "port";
          const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
          const groupTunnelSupportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
          requireMainBackupAllowed({
            enabled: isForwardChain || (groupIsTunnel && !groupTunnelSupportsFailover) ? false : (rule as any).failoverEnabled,
            protocol: (rule as any).protocol,
            forwardType: !isForwardChain && (group as any).groupType === "tunnel" ? "gost" : (rule as any).forwardType,
            isTunnelRoute: groupIsTunnel,
            isPortForwardGroup: isPortGroup,
            isAdmin: actor.role === "admin",
          });
        }
        await db.withForwardGroupSyncTransaction(
          Number((rule as any).forwardGroupId),
          () => isEnabled
            ? db.updateForwardRule(ruleId, { isEnabled: true, isRunning: false, disabledByUser: false, disabledByTunnel: false, disabledByGroup: false, protocolBlockReason: null } as any)
            : db.toggleForwardRule(ruleId, false),
          { preserveRuntime: true, templateRuleId: ruleId },
        );
        if (options.restartOnly) {
          const children = await db.getForwardGroupChildRulesForTemplate(ruleId);
          const childIds = children.filter((child: any) => dbBool(child.isEnabled) && !dbBool(child.pendingDelete)).map((child: any) => Number(child.id));
          await db.markForwardGroupRulesSyncPending(childIds);
          await db.markForwardRulesNotRunning(childIds);
          await refreshPendingTemplateChildren(children, "forward-rule-restarted");
        }
        await db.runForwardGroupFailover(Number((rule as any).forwardGroupId), { skipRuleSync: true });
        return { success: true, rule };
      }

      if (isEnabled) await requireRuleProtocolEnabled(rule);
      let toggleTunnelForRule: any = null;
      const reasonPrefix = String(options.reasonPrefix || "forward-rule").trim() || "forward-rule";
      if ((rule as any).tunnelId) {
        toggleTunnelForRule = await db.getTunnelById((rule as any).tunnelId);
      }
      if (isEnabled) {
        requireMainBackupAllowed({
          enabled: (rule as any).failoverEnabled,
          protocol: (rule as any).protocol,
          forwardType: (rule as any).forwardType,
          tunnelId: (rule as any).tunnelId,
          tunnelMode: toggleTunnelForRule?.mode,
          isAdmin: actor.role === "admin",
        });
        await assertRulePortWithinEntryPolicy({
          hostId: Number(rule.hostId),
          sourcePort: Number(rule.sourcePort),
          tunnelId: Number((rule as any).tunnelId || 0) || null,
        });
        if (actor.role !== "admin") {
          await assertRulePortWithinUserPlanRange({
            userId: actor.id,
            hostId: Number(rule.hostId),
            sourcePort: Number(rule.sourcePort),
            tunnelId: Number((rule as any).tunnelId || 0) || null,
          });
          const activeTunnelId = Number((rule as any).tunnelId || 0);
          const actorContext = { user: actor };
          const resourceAccess = activeTunnelId
            ? await requireTunnelUseOrTrafficBillingAccess(actorContext, activeTunnelId)
            : await requireHostUseAccess(actorContext, rule.hostId);
          const owner = await requireForwardAccessReady(actor.id, { allowTrafficBillingRecovery: !!resourceAccess.isTrafficBillingResource });
          await requireTrafficBillingBalanceForRule(actor.id, !!resourceAccess.isTrafficBillingResource);
          if (owner.expiresAt && new Date(owner.expiresAt) <= new Date()) {
            throw new Error("套餐已到期，请续费后再启用规则");
          }
        }
        sourcePortReservation = await reserveSpecificHostPort({
          hostId: Number(rule.hostId),
          port: Number(rule.sourcePort),
          protocol: (rule as any).protocol,
          isUsed: (port) => db.isPortUsedOnHost(Number(rule.hostId), port, Number(rule.id), (rule as any).protocol, undefined, false),
        });
        if (!sourcePortReservation) throw new RuleSourcePortError(`端口 ${rule.sourcePort} 已被占用，请更换端口后再启用`);
        await db.updateForwardRule(ruleId, { isEnabled: true, isRunning: false, disabledByUser: false, disabledByTunnel: false, disabledByGroup: false, protocolBlockReason: null } as any);
      } else {
        await db.toggleForwardRule(ruleId, false);
      }
      // Only notify shared endpoints after authorization and the state write succeed.
      if (toggleTunnelForRule) {
        await db.updateTunnel((rule as any).tunnelId, { isRunning: false } as any);
        await pushTunnelEndpointRefresh(toggleTunnelForRule, `${reasonPrefix}-toggled`);
      }
      pushAgentRefresh(Number(rule.hostId), `${reasonPrefix}-${isEnabled ? "enabled" : "disabled"}`);
      return { success: true, rule };
    } finally {
      sourcePortReservation?.release();
    }
  });
}

// A failed wake-up after commit must not turn a saved rule into a retryable create.
async function notifyCommittedTunnel(...args: Parameters<typeof pushTunnelEndpointRefresh>) {
  try { await pushTunnelEndpointRefresh(...args); }
  catch (error) { console.warn("[Rules] Tunnel refresh deferred to heartbeat", args[0]?.id, error); }
}

async function validateFamilies(input:any,tool:string,group:any,previous:any,hostId?:number,tunnel=false){
  const selected=await ruleFamilies(input,group,previous,tunnel);
  const effective=effectiveFamilies(group||{},selected);
  if(!effective.listenFamily && !effective.targetFamily) return selected;
  const ids=group?await db.getForwardGroupRuleEntryHostIds(group.id):[Number(hostId)];
  checkFamilyBackend(effective,tool,await Promise.all(ids.map(id=>db.getHostById(id))));
  return selected;
}

export async function createDirectForwardRuleForActor(
  actor: { id: number; role: string; allowedForwardTypes?: string | null },
  input: any,
  options: { reasonPrefix?: string } = {},
) {
  await requireRuleTelegramNotifyReady(!!input.telegramErrorNotifyEnabled);
  const {
    currentUser,
    hostId,
    tunnelId,
    selectedTunnelForRule,
    isTrafficBillingRule,
  } = await prepareDirectRuleRouteForActor(actor, input);
  requireMainBackupAllowed({
    enabled: input.failoverEnabled,
    protocol: input.protocol,
    forwardType: input.forwardType,
    tunnelId,
    tunnelMode: selectedTunnelForRule?.mode,
    isAdmin: actor.role === "admin",
  });
  await requireRuleProtocolEnabled({ forwardType: input.forwardType, tunnelId }, selectedTunnelForRule);
  if (!isTrafficBillingRule && Number((currentUser as any)?.trafficLimit || 0) > 0 && Number((currentUser as any)?.trafficUsed || 0) >= Number((currentUser as any)?.trafficLimit || 0)) {
    throw new Error("您的流量已用完，无法添加规则");
  }
  const host = await db.getHostById(hostId);
  if (!host) throw new Error("主机不存在");
  const familySettings=await validateFamilies(input,input.forwardType,null,{},hostId,!!tunnelId);
  const entryPolicy = selectedTunnelForRule
    ? combineHostPortPolicyWithRange(
      host as any,
      (selectedTunnelForRule as any).portRangeStart,
      (selectedTunnelForRule as any).portRangeEnd,
    )
    : portPolicyFrom(host as any);
  const planRange = actor.role !== "admin"
    ? await db.getUserPlanPortRange(actor.id, hostId, tunnelId ?? undefined)
    : null;
  const effectivePolicy = planRange
    ? combinePortPolicies(entryPolicy, portPolicyFrom({
      portRanges: planRange.ranges,
    }))
    : entryPolicy;

  let sourcePort = Number(input.sourcePort || 0);
  let sourcePortReservation: HostPortReservation | null = null;
  let tunnelExitPortReservation: HostPortReservation | null = null;
  let quotaReservation: RuleQuotaReservation | null = null;
  try {
    if (sourcePort === 0) {
      let randomRangeStart = selectedTunnelForRule ? (selectedTunnelForRule as any).portRangeStart : null;
      let randomRangeEnd = selectedTunnelForRule ? (selectedTunnelForRule as any).portRangeEnd : null;
      sourcePortReservation = await reserveAvailableHostPort({
        hostId,
        protocol: input.protocol,
        findPort: (reservedPorts) => db.findAvailablePort(
          hostId,
          randomRangeStart,
          randomRangeEnd,
          input.protocol,
          reservedPorts,
          [],
          planRange?.ranges || [],
        ),
        isUsed: (port) => db.isPortUsedOnHost(hostId, port, undefined, input.protocol),
      });
      if (!sourcePortReservation) throw new Error("该主机端口区间内已无可用端口");
      sourcePort = sourcePortReservation.port;
    } else {
      if (!isPortAllowedByPolicy(sourcePort, effectivePolicy)) throw new RuleSourcePortError(portPolicyErrorMessage(effectivePolicy, "源端口"));
      sourcePortReservation = tryReserveHostPort(hostId, sourcePort, input.protocol);
      if (!sourcePortReservation) throw new Error(`端口 ${sourcePort} 正在被其他请求分配，请稍后重试`);
      const used = await db.isPortUsedOnHost(hostId, sourcePort, undefined, input.protocol);
      if (used) {
        sourcePortReservation.release();
        sourcePortReservation = null;
        throw new RuleSourcePortError(`端口 ${sourcePort} 已被其他规则占用`);
      }
    }

    quotaReservation = await reserveRuleCreateQuota({
      userId: actor.id,
      maxRules: Number(currentUser?.maxRules || 0),
      maxPorts: Number(currentUser?.maxPorts || 0),
      getRuleCount: () => db.getUserRuleCount(actor.id),
      getPortCount: () => db.getUserPortCount(actor.id),
    });
    let tunnelExitPort: number | null = null;
    assertNoDirectSelfForwardLoop({ host, sourcePort, targetIp: input.targetIp, targetPort: input.targetPort, tunnelId });
    if (tunnelId) {
      const tunnel = selectedTunnelForRule;
      if (!dbBool(tunnel.isEnabled)) throw new Error("所选隧道已停用");
      if (Number(tunnel.entryHostId) !== hostId) throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
      if (tunnelRuleNeedsExitPort(tunnel)) {
        const exit = await db.getHostById(tunnel.exitHostId);
        // The primary managed GOST rule must point at the same listener that the
        // tunnel service binds. Legacy rows may contain a high/unrestricted port
        // after a NAT range was introduced; repair the tunnel first rather than
        // merely assigning a new bookkeeping port to the rule.
        const listenerRepair = usesSharedTunnelPrimaryListener(tunnel)
          ? await ensureTunnelListenerPortPolicy(tunnel, {
            hostId: Number(tunnel.exitHostId),
            syncSharedPrimaryRule: true,
          })
          : null;
        if (usesSharedTunnelPrimaryListener(tunnel) && !listenerRepair) {
          throw new Error("出口 Agent 已无可用隧道监听端口");
        }
        const sharedListenPort = await preferredSharedTunnelListenPort(tunnel, 0, input.isEnabled !== false);
        // GOST rules reuse the validated tunnel listener reservation. Nginx
        // secondary rules continue to allocate independent listeners.
        if (listenerRepair?.reservation && Number(sharedListenPort || 0) === listenerRepair.port) {
          tunnelExitPortReservation = listenerRepair.reservation;
        } else {
          listenerRepair?.reservation.release();
        }
        if (!tunnelExitPortReservation) {
          tunnelExitPortReservation = await reserveTunnelExitPort({
            hostId: Number(tunnel.exitHostId),
            preferredStart: (exit as any)?.portRangeStart,
            preferredEnd: (exit as any)?.portRangeEnd,
            currentPort: sharedListenPort,
            // The configured nginx listener belongs to this tunnel and may be
            // reused by its primary rule; other resources remain conflicts.
            allowSameTunnelListener: Number(sharedListenPort || 0) > 0,
            excludeTunnelId: Number(tunnel.id),
            protocol: "both",
          });
        }
        if (!tunnelExitPortReservation) throw new Error("出口 Agent 已无可用隧道端口");
        tunnelExitPort = tunnelExitPortReservation.port;
      }
    }
    const runtimeOptionInput = tunnelId ? tunnelRuntimeOptionInput(selectedTunnelForRule) : input;
    const proxyProtocol = normalizeProxyProtocolInput(runtimeOptionInput, input.protocol, input.forwardType, false, { tunnelRoute: !!tunnelId, clearUnsupported: !!tunnelId });
    const transportTuning = normalizeTransportTuningInput(runtimeOptionInput, input.protocol, input.forwardType, false, { tunnelRoute: !!tunnelId, forwardxTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "forwardx", clearUnsupported: !!tunnelId });
    const id = await db.withDatabaseTransaction(async () => {
      const id = await db.createForwardRule({
        ...input,
        ...familySettings,
        ...normalizeFailoverInput(input, input.protocol),
        ...proxyProtocol,
        ...transportTuning,
        telegramErrorNotifyEnabled: !!input.telegramErrorNotifyEnabled,
        blockHttp: false,
        blockSocks: false,
        blockTls: false,
        sourcePort,
        hostId,
        targetIp: normalizeRuleTargetIp(input.targetIp, { tunnelId }),
        gostMode: "direct",
        gostRelayHost: null,
        gostRelayPort: null,
        tunnelId,
        tunnelExitPort,
        userId: actor.id,
      });
      if (tunnelId) {
        const tunnel = await db.getTunnelById(tunnelId);
        if (!tunnel) throw new Error("隧道不存在");
        tunnelExitPortReservation?.release();
        tunnelExitPortReservation = null;
        await db.reconcileForwardRuleTunnelExits({ ...input, id, hostId, tunnelExitPort, sourcePort, tunnelId }, tunnel);
        await db.updateTunnel(tunnelId, { isRunning: false } as any);
      }
      return id;
    }, { retryConflicts: false });
    await quotaReservation.release();
    quotaReservation = null;
    if (tunnelId) {
      await notifyCommittedTunnel(selectedTunnelForRule, (options.reasonPrefix || "forward-rule") + "-created");
    } else {
      pushAgentRefresh(hostId, (options.reasonPrefix || "forward-rule") + "-created");
    }
    return { id, sourcePort };
  } finally {
    await quotaReservation?.release();
    tunnelExitPortReservation?.release();
    sourcePortReservation?.release();
  }
}

export const crudRulesRouter = router({
  create: protectedProcedure
    .input(z.object({
      ...ruleLimitInputShape,
      userId: z.number().int().positive().optional(),
      personalGroupIds: personalRuleGroupIdsSchema.optional(),
      hostId: z.number().optional(),
      name: z.string().min(1).max(128),
      forwardType: forwardTypeSchema.default("iptables"),
      protocol: z.enum(["tcp", "udp", "both"]).default("both"),
      gostMode: z.enum(["direct", "reverse"]).default("direct"),
      gostRelayHost: z.string().max(128).nullable().optional(),
      gostRelayPort: z.number().int().min(1).max(65535).nullable().optional(),
      tunnelId: z.number().nullable().optional(),
      forwardGroupId: z.number().nullable().optional(),
      sourcePort: z.number().int().min(0).max(65535), // 0 = 随机分配
      listenFamily:z.enum(["ipv4","ipv6"]).nullish(), targetFamily:z.enum(["ipv4","ipv6"]).nullish(),
      targetIp: z.string().min(1).max(253).refine(
        (v) => /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(v.trim()),
        "请输入有效的 IP 地址或域名"
      ),
      targetPort: z.number().int().min(1).max(65535),
      isEnabled: z.boolean().optional().default(true),
      telegramErrorNotifyEnabled: z.boolean().optional().default(false),
      blockHttp: z.boolean().optional(),
      blockSocks: z.boolean().optional(),
      blockTls: z.boolean().optional(),
      ...failoverInputShape,
      ...proxyProtocolInputShape,
      ...transportTuningInputShape,
    }))
    .use(async ({ input, ctx, next }) => {
      if (input.personalGroupIds !== undefined) {
        if (input.userId && input.userId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "只能设置自己的规则分组" });
        await assertPersonalRuleGroups(ctx.user.id, input.personalGroupIds);
      }
      const result = await next();
      if (result.ok && (hasRuleLimitInput(input) || (input as any).adminManaged)) await reconcileRuleLimits([Number((result.data as any).id)], true);
      return result;
    })
    .mutation(async ({ input, ctx }) => {
      validateRuleLimitInput(ctx.user.role, input);
      await validateRuleRateLimitTargets(input);
      if (ctx.user.role === "admin" && (hasRuleLimitInput(input) || (input.userId && input.userId !== ctx.user.id))) {
        Object.assign(input, { adminManaged: true });
      }
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      await requireRuleTelegramNotifyReady(input.telegramErrorNotifyEnabled);
      // 权限检查：管理员或有 canAddRules 权限的用户
      let currentUser = await db.getUserById(ctx.user.id);
      if (input.forwardGroupId) {
        const forwardGroupId = Number(input.forwardGroupId);
        return withKeyedTaskLock(`forward-group:${forwardGroupId}`, async () => {
        const groupReservations: HostPortReservation[] = [];
        let quotaReservation: RuleQuotaReservation | null = null;
        try {
        const randomSourcePort = input.sourcePort === 0;
        let sourcePort = input.sourcePort;
        let planRange: Awaited<ReturnType<typeof db.getUserForwardGroupPlanPortRange>> = null;
        let groupAccess = { isTrafficBillingResource: false };
        if (ctx.user.role !== "admin") {
          groupAccess = await requireForwardGroupUseAccess(ctx, forwardGroupId);
          currentUser = await requireForwardAccessReady(ctx.user.id, { allowTrafficBillingRecovery: groupAccess.isTrafficBillingResource });
          if (currentUser?.expiresAt && new Date(currentUser.expiresAt) <= new Date()) {
            throw new Error("您的账户已到期，无法添加规则");
          }
          planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, forwardGroupId);
          if (sourcePort > 0 && planRange && !db.isPortAllowedByUserPlanRange(sourcePort, planRange)) {
            const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
            throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 内`);
          }
        }
        const entryHostIds = await db.getForwardGroupRuleEntryHostIds(forwardGroupId);
        const reserveEntryPort = async (port: number) => {
          const reservations: HostPortReservation[] = [];
          try {
            for (const entryHostId of entryHostIds) {
              const reservation = await reserveSpecificHostPort({
                hostId: entryHostId,
                port,
                protocol: input.protocol,
                isUsed: (candidate) => db.isPortUsedOnHost(entryHostId, candidate, undefined, input.protocol),
              });
              if (!reservation) {
                releaseHostPortReservations(reservations);
                return null;
              }
              reservations.push(reservation);
            }
            return reservations;
          } catch (error) {
            releaseHostPortReservations(reservations);
            throw error;
          }
        };
        if (randomSourcePort) {
          const unavailablePorts = new Set(entryHostIds.flatMap((hostId) => reservedHostPorts(hostId, input.protocol)));
          for (let attempt = 0; attempt < 256; attempt += 1) {
            const availablePort = await db.findAvailableForwardGroupPort(
              forwardGroupId,
              undefined,
              planRange,
              input.protocol,
              unavailablePorts,
            );
            if (!availablePort) break;
            unavailablePorts.add(availablePort);
            const reservations = await reserveEntryPort(availablePort);
            if (!reservations) continue;
            sourcePort = availablePort;
            groupReservations.push(...reservations);
            break;
          }
          if (sourcePort === 0) throw new Error("转发组入口端口区间内已无可用端口");
        } else {
          const reservations = await reserveEntryPort(sourcePort);
          if (!reservations) throw new RuleSourcePortError(`入口 Agent 端口 ${sourcePort} 已被占用或正在分配`);
          groupReservations.push(...reservations);
        }
        const group = await db.validateForwardGroupRuleConfig(forwardGroupId, { sourcePort, protocol: input.protocol });
        const isForwardChain = (group as any).groupMode === "chain";
        const isPortGroup = (group as any).groupMode === "port";
        if (ctx.user.role !== "admin") {
          await requireTrafficBillingBalanceForRule(ctx.user.id, groupAccess.isTrafficBillingResource);
        }
        const hostId = await db.getForwardGroupDefaultHostId(forwardGroupId);
        const forwardType = lockedForwardTypeForGroup(group, input.forwardType);
        requireForwardTypeAllowedForActor(ctx.user, forwardType);
        const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
        if (!isForwardChain && !groupIsTunnel) {
          for (const entryHostId of await db.getForwardGroupRuleEntryHostIds(forwardGroupId)) {
            const host = await db.getHostById(entryHostId);
            assertNoDirectSelfForwardLoop({
              host,
              sourcePort,
              targetIp: input.targetIp,
              targetPort: input.targetPort,
              tunnelId: null,
            });
          }
        }
        const groupTunnelSupportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
        const groupSupportsFailover = !isForwardChain && input.protocol === "tcp" && forwardType === "gost" && (!groupIsTunnel || groupTunnelSupportsFailover);
        const createFailoverEnabled = groupSupportsFailover ? input.failoverEnabled : false;
        requireMainBackupAllowed({
          enabled: createFailoverEnabled,
          protocol: input.protocol,
          forwardType,
          isTunnelRoute: groupIsTunnel,
          isPortForwardGroup: isPortGroup,
          isAdmin: ctx.user.role === "admin",
        });
        if (ctx.user.role !== "admin") {
          quotaReservation = await reserveRuleCreateQuota({
            userId: ctx.user.id,
            maxRules: Number(currentUser?.maxRules || 0),
            maxPorts: Number(currentUser?.maxPorts || 0),
            getRuleCount: () => db.getUserRuleCount(ctx.user.id),
            getPortCount: () => db.getUserPortCount(ctx.user.id),
          });
        }
        await requireRuleProtocolEnabled({ forwardType, tunnelId: null });
        const families=await validateFamilies(input,forwardType,group,{});
        const createTemplateRule = () => db.createForwardRule({
          ...families,
          ...ruleLimitPatch(input),
          personalGroupIds: input.personalGroupIds,
          hostId,
          name: input.name,
          forwardType,
          protocol: input.protocol,
          gostMode: "direct",
          gostRelayHost: null,
          gostRelayPort: null,
          tunnelId: null,
          tunnelExitPort: null,
          forwardGroupId,
          forwardGroupRuleId: null,
          forwardGroupMemberId: null,
          isForwardGroupTemplate: true,
          sourcePort,
          targetIp: normalizeRuleTargetIp(input.targetIp, { tunnelId: forwardType === "gost" && !isForwardChain && (group as any).groupType === "tunnel" ? 1 : null }),
          targetPort: input.targetPort,
          isEnabled: input.isEnabled,
          telegramErrorNotifyEnabled: !!input.telegramErrorNotifyEnabled,
          blockHttp: false,
          blockSocks: false,
          blockTls: false,
          ...normalizeProxyProtocolInput(
            input,
            input.protocol,
            forwardType,
            isForwardChain,
            { tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel", clearUnsupported: true },
          ),
          ...normalizeTransportTuningInput(
            input,
            input.protocol,
            forwardType,
            isForwardChain,
            { tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel", forwardxTunnel: false, clearUnsupported: true },
          ),
          ...normalizeFailoverInput({
            ...input,
            failoverEnabled: createFailoverEnabled,
            failoverTargets: createFailoverEnabled ? input.failoverTargets : [],
          }, input.protocol),
          isRunning: false,
          userId: ctx.user.id,
        } as any);
        // Publish the template and its children together. Failover groups only
        // reconcile this template; chain/port topology keeps its existing sync.
        const id = await db.withForwardGroupSyncTransaction(
          forwardGroupId, createTemplateRule,
          (templateRuleId) => ({ preserveRuntime: true, templateRuleId }),
        );
        await quotaReservation?.release();
        quotaReservation = null;
        await db.runForwardGroupFailover(forwardGroupId, { skipRuleSync: true });
        return { id, sourcePort };
        } finally {
          await quotaReservation?.release();
          releaseHostPortReservations(groupReservations);
        }
        });
      }

      return createDirectForwardRuleForActor(ctx.user, input);
    }),
  update: protectedProcedure
    .input(z.object({
      ...ruleLimitInputShape,
      id: z.number(),
      personalGroupIds: personalRuleGroupIdsSchema.optional(),
      hostId: z.number().optional(),
      name: z.string().min(1).max(128).optional(),
      forwardType: forwardTypeSchema.optional(),
      protocol: z.enum(["tcp", "udp", "both"]).optional(),
      gostMode: z.enum(["direct", "reverse"]).optional(),
      gostRelayHost: z.string().max(128).nullable().optional(),
      gostRelayPort: z.number().int().min(1).max(65535).nullable().optional(),
      tunnelId: z.number().nullable().optional(),
      tunnelExitPort: z.number().int().min(1).max(65535).nullable().optional(),
      forwardGroupId: z.number().nullable().optional(),
      sourcePort: z.number().int().min(0).max(65535).optional(),
      listenFamily:z.enum(["ipv4","ipv6"]).nullish(), targetFamily:z.enum(["ipv4","ipv6"]).nullish(),
      targetIp: z.string().min(1).max(253).refine(
        (v) => /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(v.trim()),
        "请输入有效的 IP 地址或域名"
      ).optional(),
      targetPort: z.number().int().min(1).max(65535).optional(),
      telegramErrorNotifyEnabled: z.boolean().optional(),
      blockHttp: z.boolean().optional(),
      blockSocks: z.boolean().optional(),
      blockTls: z.boolean().optional(),
      ...failoverInputShape,
      ...proxyProtocolInputShape,
      ...transportTuningInputShape,
      isEnabled: z.boolean().optional(),
    }))
    .use(async ({ input, ctx, next }) => {
      if (input.personalGroupIds !== undefined) {
        const rule = await db.getForwardRuleById(input.id);
        if (!rule || rule.userId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "只能设置自己的规则分组" });
        await assertPersonalRuleGroups(ctx.user.id, input.personalGroupIds);
      }
      const result = await next();
      if (result.ok && hasRuleLimitInput(input)) await reconcileRuleLimits([input.id], true);
      return result;
    })
    .mutation(async ({ input, ctx }) => withKeyedTaskLock(`rule:${input.id}`, async () => {
      const heldReservations: HostPortReservation[] = [];
      // Keep the primary tunnel-exit reservation separate from source-port
      // reservations. It is released immediately after the rule row is
      // written, before the mapping reconciler acquires its own reservations.
      // Holding both would make a same-port mapping look externally busy and
      // could cause needless port churn on every edit.
      let tunnelExitPortReservationForUpdate: HostPortReservation | null = null;
      let tunnelExitPortReservationForConversion: HostPortReservation | null = null;
      const reserveRulePort = async (hostId: number, port: number, protocol: "tcp" | "udp" | "both", excludeRuleIds: number | number[]) => {
        const existing = heldReservations.find((reservation) => (
          reservation.hostId === Number(hostId)
          && reservation.port === Number(port)
          && reservation.protocol === protocol
        ));
        if (existing) return existing;
        const reservation = await reserveSpecificHostPort({
          hostId,
          port,
          protocol,
          isUsed: (candidate) => db.isPortUsedOnHost(hostId, candidate, excludeRuleIds, protocol, undefined, false),
        });
        if (reservation) heldReservations.push(reservation);
        return reservation;
      };
      const reserveForwardGroupEntryPorts = async (
        groupId: number,
        port: number,
        protocol: "tcp" | "udp" | "both",
        excludeRuleIds: number[],
      ) => {
        const hostIds = await db.getForwardGroupRuleEntryHostIds(groupId);
        const outcomes = await Promise.allSettled(hostIds.map((hostId) => (
          reserveRulePort(hostId, port, protocol, excludeRuleIds)
        )));
        const failed = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult | undefined;
        if (failed) throw failed.reason;
        if (outcomes.some((outcome) => outcome.status === "fulfilled" && !outcome.value)) {
          throw new RuleSourcePortError(`Port ${port} is already used or being allocated on a forward-group entry host`);
        }
      };
      try {
      const rule = await db.getForwardRuleById(input.id);
      if (!rule) throw new Error("规则不存在");
      validateRuleLimitInput(ctx.user.role, input, rule);
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) throw new Error("无权操作此规则");
      assertRuleWritable(ctx.user, rule);
      if (ctx.user.role === "admin" && (isAdminManagedRule(rule) || hasRuleLimitInput(input))) {
        Object.assign(input, { adminManaged: true });
      }
      await validateRuleRateLimitTargets({ ...rule, ...input });
      if ((rule as any).forwardGroupRuleId) throw new Error("转发组成员规则由系统维护，不能直接修改");
      await requireRuleTelegramNotifyReady(input.telegramErrorNotifyEnabled);

      if (input.sourcePort === 0) {
        const nextProtocol = input.protocol ?? (rule as any).protocol;
        const childRules = (rule as any).isForwardGroupTemplate
          ? await db.getForwardGroupChildRulesForTemplate(Number(rule.id))
          : [];
        const excludeRuleIds = [
          Number(rule.id),
          ...(childRules as any[]).map((child: any) => Number(child.id)),
        ].filter((id) => Number.isInteger(id) && id > 0);
        const nextForwardGroupId = input.forwardGroupId !== undefined
          ? Number(input.forwardGroupId || 0)
          : (rule as any).isForwardGroupTemplate
            ? Number((rule as any).forwardGroupId || 0)
            : 0;

        if (nextForwardGroupId > 0) {
          let planRange: Awaited<ReturnType<typeof db.getUserForwardGroupPlanPortRange>> = null;
          if (ctx.user.role !== "admin") {
            await requireForwardGroupUseAccess(ctx, nextForwardGroupId);
            planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, nextForwardGroupId);
          }
          const entryHostIds = await db.getForwardGroupRuleEntryHostIds(nextForwardGroupId);
          const unavailablePorts = new Set(entryHostIds.flatMap((hostId) => reservedHostPorts(hostId, nextProtocol)));
          let selectedPort = 0;
          for (let attempt = 0; attempt < 256; attempt += 1) {
            const candidate = await db.findAvailableForwardGroupPort(
              nextForwardGroupId,
              Number(rule.id),
              planRange,
              nextProtocol,
              unavailablePorts,
            );
            if (!candidate) break;
            unavailablePorts.add(candidate);
            const candidateReservations: HostPortReservation[] = [];
            let reservedEveryEntry = true;
            try {
              for (const hostId of entryHostIds) {
                const reservation = await reserveSpecificHostPort({
                  hostId,
                  port: candidate,
                  protocol: nextProtocol,
                  isUsed: (port) => db.isPortUsedOnHost(hostId, port, excludeRuleIds, nextProtocol, undefined, false),
                });
                if (!reservation) {
                  reservedEveryEntry = false;
                  break;
                }
                candidateReservations.push(reservation);
              }
            } catch (error) {
              releaseHostPortReservations(candidateReservations);
              throw error;
            }
            if (!reservedEveryEntry) {
              releaseHostPortReservations(candidateReservations);
              continue;
            }
            heldReservations.push(...candidateReservations);
            selectedPort = candidate;
            break;
          }
          if (!selectedPort) throw new Error("转发组入口端口区间内已无可用端口");
          input.sourcePort = selectedPort;
        } else {
          const nextForwardType = input.forwardType ?? (rule as any).forwardType;
          const nextTunnelId = nextForwardType === "gost"
            ? Number(input.tunnelId !== undefined ? input.tunnelId : (rule as any).tunnelId) || null
            : null;
          let nextHostId = Number(input.hostId ?? (rule as any).hostId);
          let rangeStart: number | null | undefined;
          let rangeEnd: number | null | undefined;
          let planRange: Awaited<ReturnType<typeof db.getUserPlanPortRange>> = null;
          if (nextTunnelId) {
            const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelId);
            nextHostId = Number((tunnel as any).entryHostId || 0);
            rangeStart = (tunnel as any).portRangeStart;
            rangeEnd = (tunnel as any).portRangeEnd;
          } else {
            await requireHostUseAccess(ctx, nextHostId);
          }
          if (ctx.user.role !== "admin") {
            planRange = await db.getUserPlanPortRange(ctx.user.id, nextHostId, nextTunnelId || undefined);
          }
          const reservation = await reserveAvailableHostPort({
            hostId: nextHostId,
            protocol: nextProtocol,
            findPort: (reservedPorts) => db.findAvailablePort(
              nextHostId,
              rangeStart,
              rangeEnd,
              nextProtocol,
              reservedPorts,
              excludeRuleIds,
              planRange?.ranges || [],
            ),
            isUsed: (port) => db.isPortUsedOnHost(nextHostId, port, excludeRuleIds, nextProtocol, undefined, false),
            maxAttempts: 256,
          });
          if (!reservation) throw new Error("入口 Agent 端口区间内已无可用端口");
          heldReservations.push(reservation);
          input.sourcePort = reservation.port;
        }
      }

      if ((rule as any).isForwardGroupTemplate) {
        const groupId = Number((rule as any).forwardGroupId || 0);
        if (input.forwardGroupId === null) {
          if (!groupId) throw new Error("Forward group does not exist");
          const childRules = await db.getForwardGroupChildRulesForTemplate(input.id);
          const excludeRuleIds = [
            Number(rule.id),
            ...(childRules as any[]).map((child: any) => Number(child.id)),
          ].filter((id) => Number.isInteger(id) && id > 0);
          const nextForwardType = input.forwardType ?? (rule as any).forwardType;
          const requestedTunnelId = nextForwardType === "gost"
            ? Number(input.tunnelId !== undefined ? input.tunnelId : (rule as any).tunnelId) || null
            : null;
          const route = await prepareDirectRuleRouteForActor(
            {
              id: ctx.user.id,
              role: ctx.user.role,
              allowedForwardTypes: (ctx.user as any).allowedForwardTypes,
            },
            {
              forwardType: nextForwardType,
              tunnelId: requestedTunnelId,
              hostId: input.hostId !== undefined
                ? Number(input.hostId)
                : requestedTunnelId
                  ? null
                  : Number((rule as any).hostId),
            },
          );
          const nextTunnelId = route.tunnelId;
          const selectedTunnelForRule = route.selectedTunnelForRule;
          const nextHostId = route.hostId;

          const nextProtocol = input.protocol ?? (rule as any).protocol;
          const nextSourcePort = Number(input.sourcePort ?? (rule as any).sourcePort);
          const nextMainBackupEnabled = false;
          requireMainBackupAllowed({
            enabled: nextMainBackupEnabled,
            protocol: nextProtocol,
            forwardType: nextForwardType,
            tunnelId: nextTunnelId,
            isAdmin: ctx.user.role === "admin",
          });
          await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: nextTunnelId }, selectedTunnelForRule);
          await assertRulePortWithinEntryPolicy({
            hostId: nextHostId,
            sourcePort: nextSourcePort,
            tunnelId: nextTunnelId,
            tunnel: selectedTunnelForRule,
          });
          if (ctx.user.role !== "admin") {
            const planRange = await db.getUserPlanPortRange(ctx.user.id, nextHostId, nextTunnelId || undefined);
            if (planRange && !db.isPortAllowedByUserPlanRange(nextSourcePort, planRange)) {
              const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
              throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 区间内`);
            }
          }
          const sourceReservation = await reserveRulePort(nextHostId, nextSourcePort, nextProtocol, excludeRuleIds);
          if (!sourceReservation) throw new RuleSourcePortError(`Port ${nextSourcePort} is already used or being allocated`);
          if (!nextTunnelId) {
            const host = await db.getHostById(nextHostId);
            assertNoDirectSelfForwardLoop({
              host,
              sourcePort: nextSourcePort,
              targetIp: input.targetIp ?? (rule as any).targetIp,
              targetPort: Number(input.targetPort ?? (rule as any).targetPort),
              tunnelId: nextTunnelId,
            });
          }

          let tunnelExitPort: number | null = null;
          if (nextTunnelId && tunnelRuleNeedsExitPort(selectedTunnelForRule)) {
            const tunnel = selectedTunnelForRule;
            const exit = await db.getHostById(tunnel.exitHostId);
            const existingExitPort = Number((rule as any).tunnelExitPort || 0);
            const listenerRepair = usesSharedTunnelPrimaryListener(tunnel)
              ? await ensureTunnelListenerPortPolicy(tunnel, {
                hostId: Number(tunnel.exitHostId),
                syncSharedPrimaryRule: true,
              })
              : null;
            if (usesSharedTunnelPrimaryListener(tunnel) && !listenerRepair) {
              throw new Error("Tunnel exit agent has no available listener port");
            }
            const sharedListenPort = await preferredSharedTunnelListenPort(
              tunnel,
              Number(rule.id),
              input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled),
            );
            let exitReservation: HostPortReservation | null = null;
            if (listenerRepair?.reservation && Number(sharedListenPort || 0) === listenerRepair.port) {
              exitReservation = listenerRepair.reservation;
            } else {
              listenerRepair?.reservation.release();
            }
            if (!exitReservation) {
              exitReservation = await reserveTunnelExitPort({
                hostId: Number(tunnel.exitHostId),
                preferredStart: (exit as any)?.portRangeStart,
                preferredEnd: (exit as any)?.portRangeEnd,
                currentPort: sharedListenPort ?? existingExitPort,
                reservedPorts: [],
                excludeRuleIds,
                allowSameTunnelListener: Number(sharedListenPort || 0) > 0,
                excludeTunnelId: Number(tunnel.id),
                protocol: "both",
              });
            }
            if (!exitReservation) throw new Error("Tunnel exit agent has no available port");
            tunnelExitPortReservationForConversion = exitReservation;
            tunnelExitPort = exitReservation.port;
          }

          const failoverData = normalizeFailoverInput({
            failoverEnabled: false,
            failoverTargets: [],
          }, nextProtocol);
          const data: any = {
            personalGroupIds: input.personalGroupIds,
            ...ruleLimitPatch(input),
            name: input.name ?? (rule as any).name,
            hostId: nextHostId,
            forwardType: nextForwardType,
            protocol: nextProtocol,
            gostMode: "direct",
            gostRelayHost: null,
            gostRelayPort: null,
            tunnelId: nextTunnelId,
            tunnelExitPort,
            forwardGroupId: null,
            forwardGroupRuleId: null,
            forwardGroupMemberId: null,
            isForwardGroupTemplate: false,
            sourcePort: nextSourcePort,
            ...await validateFamilies(input,nextForwardType,null,rule,nextHostId,!!nextTunnelId),
            targetIp: normalizeRuleTargetIp(input.targetIp ?? (rule as any).targetIp, { tunnelId: nextTunnelId }),
            targetPort: Number(input.targetPort ?? (rule as any).targetPort),
            telegramErrorNotifyEnabled: input.telegramErrorNotifyEnabled ?? (rule as any).telegramErrorNotifyEnabled,
            blockHttp: false,
            blockSocks: false,
            blockTls: false,
            ...normalizeProxyProtocolInput({}, nextProtocol, nextForwardType, false, { clearUnsupported: true, tunnelRoute: !!nextTunnelId }),
            ...normalizeTransportTuningInput({}, nextProtocol, nextForwardType, false, {
              clearUnsupported: true,
              tunnelRoute: !!nextTunnelId,
              forwardxTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "forwardx",
            }),
            ...failoverData,
            isEnabled: input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled),
            isRunning: false,
            pendingDelete: false,
          };
          if (dbBool(data.isEnabled)) {
            data.disabledByUser = false;
            data.disabledByTunnel = false;
            data.disabledByGroup = false;
            data.protocolBlockReason = null;
          }

          await db.withDatabaseTransaction(async () => {
            await db.updateForwardRule(input.id, data);
            // Let the mapping reconciler acquire endpoint reservations itself;
            // retaining this primary reservation would make a matching mapping
            // appear busy and can rotate its port unnecessarily.
            tunnelExitPortReservationForConversion?.release();
            tunnelExitPortReservationForConversion = null;
            if (nextTunnelId && selectedTunnelForRule) {
              await db.reconcileForwardRuleTunnelExits({ ...rule, ...data, id: input.id, tunnelId: nextTunnelId, tunnelExitPort }, selectedTunnelForRule);
              await db.updateTunnel(nextTunnelId, { isRunning: false } as any);
            } else {
              await db.clearForwardRuleTunnelExits(input.id);
            }
          }, { retryConflicts: false });
          const retiredChildren = await markTemplateChildrenPendingDelete(
            input.id,
            "forward-group-rule-converted",
            { deferRefresh: true },
          );
          await refreshPendingTemplateChildren(retiredChildren as any[], "forward-group-rule-converted");
          if (nextTunnelId && selectedTunnelForRule) {
            await notifyCommittedTunnel(selectedTunnelForRule, "forward-group-rule-converted");
          } else {
            pushAgentRefresh(nextHostId, "forward-group-rule-converted");
          }
          await db.runForwardGroupFailover(groupId);
          return { success: true, reset: true };
        }
        if (!groupId) throw new Error("转发组不存在");
        const activeGroupId = input.forwardGroupId === undefined ? groupId : Number(input.forwardGroupId || 0);
        if (!activeGroupId) throw new Error("转发组不存在");
        const groupChanged = activeGroupId !== groupId;
        let groupAccess = { isTrafficBillingResource: false };
        if (ctx.user.role !== "admin") {
          groupAccess = await requireForwardGroupUseAccess(ctx, activeGroupId);
          const nextSourcePort = input.sourcePort ?? rule.sourcePort;
          const planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, activeGroupId);
          if (planRange && !db.isPortAllowedByUserPlanRange(nextSourcePort, planRange)) {
            const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
            throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 内`);
          }
        }
        const group = await db.validateForwardGroupRuleConfig(activeGroupId, {
          sourcePort: input.sourcePort ?? rule.sourcePort,
          protocol: input.protocol ?? (rule as any).protocol,
          excludeTemplateRuleId: rule.id,
        });
        const isForwardChain = (group as any).groupMode === "chain";
        const isPortGroup = (group as any).groupMode === "port";
        if (ctx.user.role !== "admin" && (input.isEnabled === true || dbBool((rule as any).isEnabled))) {
          await requireTrafficBillingBalanceForRule(ctx.user.id, groupAccess.isTrafficBillingResource);
        }
        const nextForwardType = lockedForwardTypeForGroup(group, input.forwardType ?? (rule as any).forwardType);
        const groupRouteChanged = groupChanged
          || String(nextForwardType) !== String((rule as any).forwardType);
        if (groupRouteChanged) {
          requireForwardTypeAllowedForActor(ctx.user, nextForwardType);
        }
        const nextProtocol = input.protocol ?? (rule as any).protocol;
        const childRules = await db.getForwardGroupChildRulesForTemplate(input.id);
        await reserveForwardGroupEntryPorts(
          activeGroupId,
          Number(input.sourcePort ?? (rule as any).sourcePort),
          nextProtocol,
          [Number(rule.id), ...(childRules as any[]).map((child: any) => Number(child.id))].filter(Boolean),
        );
        const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
        const groupTunnelSupportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
        const groupSupportsFailover = !isForwardChain && nextProtocol === "tcp" && nextForwardType === "gost" && (!groupIsTunnel || groupTunnelSupportsFailover);
        const nextMainBackupEnabled = groupChanged ? false : (groupSupportsFailover ? input.failoverEnabled ?? (rule as any).failoverEnabled : false);
        requireMainBackupAllowed({
          enabled: nextMainBackupEnabled,
          protocol: nextProtocol,
          forwardType: nextForwardType,
          isTunnelRoute: groupIsTunnel,
          isPortForwardGroup: isPortGroup,
          isAdmin: ctx.user.role === "admin",
        });
        await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: null });
        const activeHostId = await db.getForwardGroupDefaultHostId(activeGroupId);
        if (!isForwardChain && !groupIsTunnel) {
          for (const entryHostId of await db.getForwardGroupRuleEntryHostIds(activeGroupId)) {
            const host = await db.getHostById(entryHostId);
            assertNoDirectSelfForwardLoop({
              host,
              sourcePort: Number(input.sourcePort ?? (rule as any).sourcePort),
              targetIp: input.targetIp ?? (rule as any).targetIp,
              targetPort: Number(input.targetPort ?? (rule as any).targetPort),
              tunnelId: null,
            });
          }
        }
        const data: any = {
          ...input,
          ...(groupChanged || isForwardChain || isPortGroup || !nextMainBackupEnabled ||
            input.failoverEnabled !== undefined ||
            input.failoverStrategy !== undefined ||
            input.failoverTargets !== undefined ||
            input.failoverSeconds !== undefined ||
            input.recoverSeconds !== undefined ||
            input.autoFailback !== undefined
            ? normalizeFailoverInput({
                failoverEnabled: nextMainBackupEnabled,
                failoverStrategy: groupChanged ? "fallback" : input.failoverStrategy ?? (rule as any).failoverStrategy ?? "fallback",
                failoverTargets: nextMainBackupEnabled && !groupChanged ? (input.failoverTargets ?? parseFailoverTargets((rule as any).failoverTargets)) : [],
                failoverSeconds: groupChanged ? 60 : input.failoverSeconds ?? (rule as any).failoverSeconds,
                recoverSeconds: groupChanged ? 120 : input.recoverSeconds ?? (rule as any).recoverSeconds,
                autoFailback: groupChanged ? true : input.autoFailback ?? (rule as any).autoFailback,
              }, nextProtocol)
            : {}),
          ...await validateFamilies(input,nextForwardType,group,groupChanged?{targetIp:rule.targetIp}:rule),
          ...(input.targetIp !== undefined ? { targetIp: normalizeRuleTargetIp(input.targetIp, { tunnelId: !isForwardChain && (group as any).groupType === "tunnel" ? 1 : null }) } : {}),
          forwardType: nextForwardType,
          ...(groupChanged ? normalizeProxyProtocolInput({}, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel" }) : normalizeProxyProtocolInput(
            { ...rule, ...input },
            nextProtocol,
            nextForwardType,
            isForwardChain,
            { clearUnsupported: true, tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel" },
          )),
          ...(groupChanged ? normalizeTransportTuningInput({}, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel", forwardxTunnel: false }) : normalizeTransportTuningInput(
            { ...rule, ...input },
            nextProtocol,
            nextForwardType,
            isForwardChain,
            {
              clearUnsupported: true,
              tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel",
              forwardxTunnel: false,
            },
          )),
          gostMode: "direct",
          gostRelayHost: null,
          gostRelayPort: null,
          tunnelId: null,
          tunnelExitPort: null,
          hostId: activeHostId,
          forwardGroupId: activeGroupId,
          forwardGroupRuleId: null,
          forwardGroupMemberId: null,
          isForwardGroupTemplate: true,
        };
        delete data.id;
        delete data.blockHttp;
        delete data.blockSocks;
        delete data.blockTls;
        const watchedFields = ["listenFamily","targetFamily","rateLimitMbps", "sourcePort", "targetIp", "targetPort", "forwardType", "protocol", "proxyProtocolReceive", "proxyProtocolSend", "proxyProtocolExitReceive", "proxyProtocolExitSend", "proxyProtocolVersion", "tcpFastOpen", "udpOverTcp", "udpOverTcpPort", "failoverEnabled", "failoverStrategy", "failoverTargets", "failoverSeconds", "recoverSeconds", "autoFailback"] as const;
        const keyFieldChanged = watchedFields.some((field) => data[field] !== undefined && data[field] !== (rule as any)[field]);
        if (dbBool(data.isEnabled)) {
          data.disabledByUser = false;
          data.disabledByTunnel = false;
          data.disabledByGroup = false;
          data.protocolBlockReason = null;
        }
        if (keyFieldChanged || groupChanged || data.isEnabled !== undefined) data.isRunning = false;
        if (!groupChanged) {
          await db.withForwardGroupSyncTransaction(
            activeGroupId,
            () => db.updateForwardRule(input.id, data),
            { preserveRuntime: true, templateRuleId: input.id },
          );
        } else {
          if (groupChanged) await markTemplateChildrenPendingDelete(input.id, "forward-group-rule-route-changed");
          await db.updateForwardRule(input.id, data);
          if (groupChanged) {
            await db.syncForwardGroupRules(groupId, { preserveRuntime: true });
            await db.runForwardGroupFailover(groupId, { skipRuleSync: true });
          }
          await db.syncForwardGroupTemplateRule(input.id);
        }
        await db.runForwardGroupFailover(activeGroupId, { skipRuleSync: true });
        return { success: true, reset: keyFieldChanged || groupChanged };
      }

      if (input.forwardGroupId !== undefined && input.forwardGroupId !== null) {
        const groupId = Number(input.forwardGroupId);
        const sourcePort = Number(input.sourcePort ?? (rule as any).sourcePort);
        if (!groupId) throw new Error("请选择转发链或转发组");
        let groupAccess = { isTrafficBillingResource: false };
        if (ctx.user.role !== "admin") {
          groupAccess = await requireForwardGroupUseAccess(ctx, groupId);
          const planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, groupId);
          if (planRange && !db.isPortAllowedByUserPlanRange(sourcePort, planRange)) {
            const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
            throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 内`);
          }
        }
        const group = await db.validateForwardGroupRuleConfig(groupId, {
          sourcePort,
          protocol: input.protocol ?? (rule as any).protocol,
          excludeTemplateRuleId: rule.id,
        });
        const isForwardChain = (group as any).groupMode === "chain";
        const isPortGroup = (group as any).groupMode === "port";
        if (ctx.user.role !== "admin" && (input.isEnabled === true || dbBool((rule as any).isEnabled))) {
          await requireTrafficBillingBalanceForRule(ctx.user.id, groupAccess.isTrafficBillingResource);
        }
        const nextForwardType = lockedForwardTypeForGroup(group, input.forwardType ?? (rule as any).forwardType);
        requireForwardTypeAllowedForActor(ctx.user, nextForwardType);
        const nextProtocol = input.protocol ?? (rule as any).protocol;
        await reserveForwardGroupEntryPorts(groupId, sourcePort, nextProtocol, [Number(rule.id)]);
        const nextMainBackupEnabled = false;
        requireMainBackupAllowed({
          enabled: nextMainBackupEnabled,
          protocol: nextProtocol,
          forwardType: nextForwardType,
          isTunnelRoute: !isForwardChain && (group as any).groupType === "tunnel",
          isAdmin: ctx.user.role === "admin",
        });
        await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: null });
        const hostId = await db.getForwardGroupDefaultHostId(groupId);
        if (!isForwardChain && (group as any).groupType !== "tunnel") {
          for (const entryHostId of await db.getForwardGroupRuleEntryHostIds(groupId)) {
            const host = await db.getHostById(entryHostId);
            assertNoDirectSelfForwardLoop({
              host,
              sourcePort,
              targetIp: input.targetIp ?? (rule as any).targetIp,
              targetPort: Number(input.targetPort ?? (rule as any).targetPort),
              tunnelId: null,
            });
          }
        }
        const data: any = {
          name: input.name ?? (rule as any).name,
          personalGroupIds: input.personalGroupIds,
          ...ruleLimitPatch(input),
          hostId,
          forwardType: nextForwardType,
          protocol: nextProtocol,
          gostMode: "direct",
          gostRelayHost: null,
          gostRelayPort: null,
          tunnelId: null,
          tunnelExitPort: null,
          forwardGroupId: groupId,
          forwardGroupRuleId: null,
          forwardGroupMemberId: null,
          isForwardGroupTemplate: true,
          sourcePort,
          ...await validateFamilies(input,nextForwardType,group,rule),
          targetIp: normalizeRuleTargetIp(input.targetIp ?? (rule as any).targetIp, { tunnelId: !isForwardChain && (group as any).groupType === "tunnel" ? 1 : null }),
          targetPort: Number(input.targetPort ?? (rule as any).targetPort),
          telegramErrorNotifyEnabled: input.telegramErrorNotifyEnabled ?? (rule as any).telegramErrorNotifyEnabled,
          blockHttp: false,
          blockSocks: false,
          blockTls: false,
          ...normalizeProxyProtocolInput(
            {},
            nextProtocol,
            nextForwardType,
            isForwardChain,
            { clearUnsupported: true, tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel" },
          ),
          ...normalizeTransportTuningInput(
            {},
            nextProtocol,
            nextForwardType,
            isForwardChain,
            { clearUnsupported: true, tunnelRoute: !isForwardChain && (group as any).groupType === "tunnel", forwardxTunnel: false },
          ),
          ...normalizeFailoverInput({
            failoverEnabled: false,
            failoverTargets: [],
          }, nextProtocol),
          isEnabled: input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled),
          isRunning: false,
          pendingDelete: false,
        };
        if (dbBool(data.isEnabled)) {
          data.disabledByUser = false;
          data.disabledByTunnel = false;
          data.disabledByGroup = false;
          data.protocolBlockReason = null;
        }
        await db.withForwardGroupSyncTransaction(groupId, async () => {
          await db.updateForwardRule(input.id, data);
          await db.clearForwardRuleTunnelExits(input.id);
        }, { preserveRuntime: true, templateRuleId: input.id });
        if ((rule as any).tunnelId) {
          const oldTunnel = await db.getTunnelById((rule as any).tunnelId);
          await db.updateTunnel((rule as any).tunnelId, { isRunning: false } as any);
          if (oldTunnel) await notifyCommittedTunnel(oldTunnel, "forward-rule-route-changed");
        } else if (Number((rule as any).hostId || 0) > 0) {
          pushAgentRefresh(Number((rule as any).hostId), "forward-rule-route-changed");
        }
        await db.runForwardGroupFailover(groupId, { skipRuleSync: true });
        return { success: true, reset: true };
      }
      // 如果修改了源端口，检查端口区间和占用
      let selectedTunnelForRule: any = null;
      let nextTunnelIdForRule: number | null = null;
      let nextForwardTypeForRule = rule.forwardType;
      let nextHostIdForRule = Number(input.hostId ?? rule.hostId);
      {
        const nextForwardType = input.forwardType ?? rule.forwardType;
        nextForwardTypeForRule = nextForwardType;
        nextTunnelIdForRule = nextForwardType === "gost"
          ? (input.tunnelId !== undefined ? input.tunnelId : (rule as any).tunnelId)
          : null;
        if (nextTunnelIdForRule) {
          const access = await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelIdForRule);
          selectedTunnelForRule = access.tunnel;
           if (!dbBool(selectedTunnelForRule.isEnabled)) throw new Error("Selected tunnel is disabled");
          nextHostIdForRule = Number(selectedTunnelForRule.entryHostId);
          if (ctx.user.role !== "admin" && String(selectedTunnelForRule.mode).toLowerCase() === "forwardx") {
            const owner = await requireForwardAccessReady(ctx.user.id, { allowTrafficBillingRecovery: !!access.isTrafficBillingResource });
            await requireTrafficBillingBalanceForRule(ctx.user.id, !!access.isTrafficBillingResource);
            if (!(owner as any)?.canAddRules) {
              throw new Error("No permission to use custom encrypted tunnels");
            }
          }
        }
      }
      const nextIsTunnelForward = nextForwardTypeForRule === "gost" && Number(nextTunnelIdForRule || 0) > 0;
      const routeChanged = String(nextForwardTypeForRule) !== String((rule as any).forwardType) || Number(nextTunnelIdForRule || 0) !== Number((rule as any).tunnelId || 0);
      const directRouteChanged = routeChanged || Number(nextHostIdForRule) !== Number((rule as any).hostId);
      if (directRouteChanged) {
        requireForwardTypeAllowedForActor(ctx.user, nextForwardTypeForRule);
      }
      await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardTypeForRule, tunnelId: nextTunnelIdForRule }, selectedTunnelForRule);
      const requestedMainBackupEnabled = input.failoverEnabled ?? (rule as any).failoverEnabled;
      const nextProtocolForRule = input.protocol ?? (rule as any).protocol;
      const nextMainBackupEnabled = routeChanged ? false : (nextProtocolForRule === "tcp" && nextForwardTypeForRule === "gost" ? requestedMainBackupEnabled : false);
      requireMainBackupAllowed({
        enabled: nextMainBackupEnabled,
        protocol: nextProtocolForRule,
        forwardType: nextForwardTypeForRule,
        tunnelId: nextTunnelIdForRule,
        tunnelMode: selectedTunnelForRule?.mode,
        isAdmin: ctx.user.role === "admin",
      });
       const nextRuleEnabled = input.isEnabled !== undefined
         ? dbBool(input.isEnabled)
         : dbBool((rule as any).isEnabled);
      if (!nextTunnelIdForRule) {
        const access = await requireHostUseAccess(ctx, nextHostIdForRule);
        if (ctx.user.role !== "admin" && nextRuleEnabled) {
          await requireTrafficBillingBalanceForRule(ctx.user.id, !!access.isTrafficBillingResource);
        }
      }

      if (nextRuleEnabled && ctx.user.role !== "admin") {
        const activeTunnelId = Number(nextTunnelIdForRule || 0);
        const resourceAccess = activeTunnelId
          ? await requireTunnelUseOrTrafficBillingAccess(ctx, activeTunnelId)
          : await requireHostUseAccess(ctx, nextHostIdForRule);
        const owner = await requireForwardAccessReady(ctx.user.id, { allowTrafficBillingRecovery: !!resourceAccess.isTrafficBillingResource });
        await requireTrafficBillingBalanceForRule(ctx.user.id, !!resourceAccess.isTrafficBillingResource);
        if (owner.expiresAt && new Date(owner.expiresAt) <= new Date()) {
          throw new Error("套餐已到期，请续费后再启用规则");
        }
      }

      const nextSourcePortForRule = input.sourcePort ?? rule.sourcePort;
      if (!nextTunnelIdForRule) {
        const host = await db.getHostById(nextHostIdForRule);
        assertNoDirectSelfForwardLoop({
          host,
          sourcePort: nextSourcePortForRule,
          targetIp: input.targetIp ?? (rule as any).targetIp,
          targetPort: Number(input.targetPort ?? (rule as any).targetPort),
          tunnelId: nextTunnelIdForRule,
        });
      }
      const shouldCheckSourcePort = input.sourcePort !== undefined
        || input.protocol !== undefined
        || Number(nextHostIdForRule) !== Number(rule.hostId)
        || Number(nextTunnelIdForRule || 0) !== Number((rule as any).tunnelId || 0);
      if (shouldCheckSourcePort) {
        const host = await db.getHostById(nextHostIdForRule);
        if (host) {
          let effectivePolicy = selectedTunnelForRule
            ? combineHostPortPolicyWithRange(
              host as any,
              (selectedTunnelForRule as any).portRangeStart,
              (selectedTunnelForRule as any).portRangeEnd,
            )
            : portPolicyFrom(host as any);
          if (!isPortAllowedByPolicy(nextSourcePortForRule, effectivePolicy)) {
            throw new RuleSourcePortError(portPolicyErrorMessage(effectivePolicy, "源端口"));
          }
          if (ctx.user.role !== "admin") {
            const planRange = await db.getUserPlanPortRange(ctx.user.id, nextHostIdForRule, nextTunnelIdForRule || undefined);
            if (planRange) {
              effectivePolicy = combinePortPolicies(effectivePolicy, portPolicyFrom({
                portRanges: planRange.ranges,
              }));
            }
            if (planRange && !isPortAllowedByPolicy(nextSourcePortForRule, effectivePolicy)) {
              const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
              throw new RuleSourcePortError(`套餐端口必须在 ${ranges} 区间内`);
            }
          }
          const sourceReservation = await reserveRulePort(nextHostIdForRule, nextSourcePortForRule, nextProtocolForRule, rule.id);
          if (!sourceReservation) {
            throw new RuleSourcePortError(`端口 ${nextSourcePortForRule} 已被其他规则占用`);
          }
        }
      }

      const { id, ...data } = input;
      delete (data as any).blockHttp;
      delete (data as any).blockSocks;
      delete (data as any).blockTls;
      Object.assign(data,await validateFamilies(input,nextForwardTypeForRule,null,rule,nextHostIdForRule,!!nextTunnelIdForRule));
      (data as any).hostId = nextHostIdForRule;
      if (input.targetIp !== undefined) (data as any).targetIp = normalizeRuleTargetIp(input.targetIp, { tunnelId: nextTunnelIdForRule });
      if (
        input.failoverEnabled !== undefined ||
        input.failoverStrategy !== undefined ||
        input.failoverTargets !== undefined ||
        input.failoverSeconds !== undefined ||
        input.recoverSeconds !== undefined ||
        input.autoFailback !== undefined ||
        routeChanged ||
        nextMainBackupEnabled !== requestedMainBackupEnabled
      ) {
        Object.assign(data as any, normalizeFailoverInput({
          failoverEnabled: nextMainBackupEnabled,
          failoverStrategy: routeChanged ? "fallback" : input.failoverStrategy ?? (rule as any).failoverStrategy ?? "fallback",
          failoverTargets: nextMainBackupEnabled && !routeChanged ? (input.failoverTargets ?? parseFailoverTargets((rule as any).failoverTargets)) : [],
          failoverSeconds: routeChanged ? 60 : input.failoverSeconds ?? (rule as any).failoverSeconds,
          recoverSeconds: routeChanged ? 120 : input.recoverSeconds ?? (rule as any).recoverSeconds,
          autoFailback: routeChanged ? true : input.autoFailback ?? (rule as any).autoFailback,
        }, nextProtocolForRule));
      }
      if (
        input.proxyProtocolReceive !== undefined ||
        input.proxyProtocolSend !== undefined ||
        input.proxyProtocolExitReceive !== undefined ||
        input.proxyProtocolExitSend !== undefined ||
        input.proxyProtocolVersion !== undefined ||
        input.tcpFastOpen !== undefined ||
        input.udpOverTcp !== undefined ||
        input.udpOverTcpPort !== undefined ||
        input.protocol !== undefined ||
        input.forwardType !== undefined ||
        input.failoverEnabled !== undefined ||
        routeChanged
      ) {
        const proxySource = routeChanged
          ? {}
          : nextTunnelIdForRule && selectedTunnelForRule
          ? tunnelRuntimeOptionInput(selectedTunnelForRule)
          : {
              proxyProtocolReceive: input.proxyProtocolReceive ?? (rule as any).proxyProtocolReceive,
              proxyProtocolSend: input.proxyProtocolSend ?? (rule as any).proxyProtocolSend,
              proxyProtocolExitReceive: input.proxyProtocolExitReceive ?? (rule as any).proxyProtocolExitReceive,
              proxyProtocolExitSend: input.proxyProtocolExitSend ?? (rule as any).proxyProtocolExitSend,
              proxyProtocolVersion: input.proxyProtocolVersion ?? (rule as any).proxyProtocolVersion,
              failoverEnabled: nextMainBackupEnabled,
            };
        Object.assign(data as any, normalizeProxyProtocolInput({
          ...proxySource,
          failoverEnabled: nextMainBackupEnabled,
        }, input.protocol ?? (rule as any).protocol, nextForwardTypeForRule, false, { clearUnsupported: true, tunnelRoute: !!nextTunnelIdForRule }));
      }
      if (
        input.tcpFastOpen !== undefined ||
        input.udpOverTcp !== undefined ||
        input.udpOverTcpPort !== undefined ||
        input.protocol !== undefined ||
        input.forwardType !== undefined ||
        routeChanged
      ) {
        const transportSource = routeChanged
          ? {}
          : nextTunnelIdForRule && selectedTunnelForRule
          ? tunnelRuntimeOptionInput(selectedTunnelForRule)
          : {
              tcpFastOpen: input.tcpFastOpen ?? (rule as any).tcpFastOpen,
              udpOverTcp: input.udpOverTcp ?? (rule as any).udpOverTcp,
              udpOverTcpPort: input.udpOverTcpPort ?? (rule as any).udpOverTcpPort,
            };
        const transportTuning = normalizeTransportTuningInput(transportSource, input.protocol ?? (rule as any).protocol, nextForwardTypeForRule, false, {
          clearUnsupported: true,
          tunnelRoute: !!nextTunnelIdForRule,
          forwardxTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "forwardx",
        });
        Object.assign(data as any, transportTuning);
      }
      if ((data.forwardType ?? rule.forwardType) !== "gost") {
        (data as any).gostMode = "direct";
        (data as any).gostRelayHost = null;
        (data as any).gostRelayPort = null;
        (data as any).tunnelId = null;
        (data as any).tunnelExitPort = null;
        if ((data.forwardType ?? rule.forwardType) !== "realm") {
          (data as any).proxyProtocolReceive = false;
          (data as any).proxyProtocolSend = false;
        }
        (data as any).proxyProtocolExitReceive = false;
        (data as any).proxyProtocolExitSend = false;
        if (!(data as any).proxyProtocolReceive && !(data as any).proxyProtocolSend) {
          (data as any).proxyProtocolVersion = 1;
        }
      } else {
        (data as any).gostMode = "direct";
        (data as any).gostRelayHost = null;
        (data as any).gostRelayPort = null;
        const nextTunnelId = data.tunnelId !== undefined ? data.tunnelId : (rule as any).tunnelId;
        if (nextTunnelId) {
          const tunnel = selectedTunnelForRule ?? (await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelId)).tunnel;
           if (!dbBool(tunnel.isEnabled)) throw new Error("所选隧道已停用");
          if (Number(tunnel.entryHostId) !== Number(nextHostIdForRule)) {
            throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
          }
          const sameTunnel = Number(nextTunnelId) === Number((rule as any).tunnelId || 0);
          const existingExitPort = Number((rule as any).tunnelExitPort || 0);
          if (!tunnelRuleNeedsExitPort(tunnel)) {
            (data as any).tunnelExitPort = null;
            await db.clearForwardRuleTunnelExits(id);
          } else {
          // Disabling an existing rule is a state change, not a request to
          // move its data-plane listener. In particular, a primary managed
          // GOST rule intentionally shares tunnel.listenPort. Passing
          // `enabled=false` to preferredSharedTunnelListenPort removes that
          // sharing exemption, so a one-port NAT range would report "no
          // available port" (or silently rotate the stored port) merely when
          // the user toggles the rule off.  Keep the old value as the next
          // enable's preference; the enabled path below will revalidate it
          // against the current NAT policy and repair it when necessary.
          const preserveDisabledExitPort = !nextRuleEnabled
            && sameTunnel
            && !routeChanged
            && existingExitPort > 0;
          if (preserveDisabledExitPort) {
            (data as any).tunnelExitPort = existingExitPort;
          } else {
            const exit = await db.getHostById(tunnel.exitHostId);
            // Repair a stale tunnel listener before assigning this rule's exit
            // port. Otherwise the rule could be pointed at a newly allocated
            // NAT port while the tunnel runtime keeps listening on the old one.
            const listenerRepair = usesSharedTunnelPrimaryListener(tunnel)
              ? await ensureTunnelListenerPortPolicy(tunnel, {
                hostId: Number(tunnel.exitHostId),
                syncSharedPrimaryRule: true,
              })
              : null;
            if (usesSharedTunnelPrimaryListener(tunnel) && !listenerRepair) {
              throw new Error("出口 Agent 已无可用隧道监听端口");
            }
            const sharedListenPort = await preferredSharedTunnelListenPort(
              tunnel,
              Number(rule.id),
              nextRuleEnabled,
            );
            let reservation: HostPortReservation | null = null;
            if (listenerRepair?.reservation && Number(sharedListenPort || 0) === listenerRepair.port) {
              reservation = listenerRepair.reservation;
            } else {
              listenerRepair?.reservation.release();
            }
            if (!reservation) {
              reservation = await reserveTunnelExitPort({
                hostId: Number(tunnel.exitHostId),
                preferredStart: (exit as any)?.portRangeStart,
                preferredEnd: (exit as any)?.portRangeEnd,
                currentPort: sharedListenPort ?? (sameTunnel ? existingExitPort : 0),
                excludeRuleIds: [Number(rule.id)],
                allowSameTunnelListener: Number(sharedListenPort || 0) > 0,
                excludeTunnelId: Number(tunnel.id),
                protocol: "both",
              });
            }
            if (!reservation) throw new Error("出口 Agent 已无可用隧道端口");
            tunnelExitPortReservationForUpdate = reservation;
            (data as any).tunnelExitPort = reservation.port;
          }
          }
        } else {
          (data as any).tunnelExitPort = null;
          await db.clearForwardRuleTunnelExits(id);
        }
      }
       if (dbBool(data.isEnabled)) {
        const sourcePort = Number(data.sourcePort ?? rule.sourcePort);
        await assertRulePortWithinEntryPolicy({
          hostId: nextHostIdForRule,
          sourcePort,
          tunnelId: nextTunnelIdForRule,
          tunnel: selectedTunnelForRule,
        });
        if (ctx.user.role !== "admin") {
          await assertRulePortWithinUserPlanRange({
            userId: ctx.user.id,
            hostId: nextHostIdForRule,
            sourcePort,
            tunnelId: nextTunnelIdForRule,
          });
        }
        const sourceReservation = await reserveRulePort(nextHostIdForRule, sourcePort, nextProtocolForRule, rule.id);
        if (!sourceReservation) throw new RuleSourcePortError(`端口 ${sourcePort} 已被占用，请更换端口后再启用`);
        (data as any).disabledByUser = false;
        (data as any).disabledByTunnel = false;
        (data as any).disabledByGroup = false;
        (data as any).protocolBlockReason = null;
      }
      // 关键字段变更时重置 isRunning
      const watchedFields: (keyof typeof data)[] = [
        "rateLimitMbps",
        "sourcePort",
        "listenFamily","targetFamily",
        "targetIp",
        "targetPort",
        "forwardType",
        "protocol",
        "gostMode",
        "gostRelayHost",
        "gostRelayPort",
        "tunnelId",
        "tunnelExitPort",
        "hostId",
        "proxyProtocolReceive",
        "proxyProtocolSend",
        "proxyProtocolExitReceive",
        "proxyProtocolExitSend",
        "proxyProtocolVersion",
        "tcpFastOpen",
        "udpOverTcp",
        "udpOverTcpPort",
        "failoverEnabled",
        "failoverStrategy",
        "failoverTargets",
        "failoverSeconds",
        "recoverSeconds",
        "autoFailback",
      ];
      const keyFieldChanged = watchedFields.some((f) => {
        const v = data[f];
        return v !== undefined && v !== (rule as any)[f];
      });
      const failoverHotUpdate = keyFieldChanged
        && isFailoverHotUpdate(data as any, rule as any, nextHostIdForRule, nextTunnelIdForRule);
      const oldHostIdForRule = Number(rule.hostId);
      const hostChanged = Number(oldHostIdForRule) !== Number(nextHostIdForRule);
      if (keyFieldChanged && !failoverHotUpdate) {
        (data as any).isRunning = false;
      }
      const affectedTunnels = await db.withDatabaseTransaction(async () => {
        await db.updateForwardRule(id, data);
        // The mapping reconciler performs its own per-endpoint reservation. Do
        // not leave the primary reservation held while it runs; release is
        // idempotent and the finalizer below still covers error paths.
        tunnelExitPortReservationForUpdate?.release();
        tunnelExitPortReservationForUpdate = null;
        if ((data.forwardType ?? rule.forwardType) === "gost") {
          const activeTunnelId = Number(nextTunnelIdForRule || 0);
          if (activeTunnelId) {
            const tunnel = selectedTunnelForRule ?? await db.getTunnelById(activeTunnelId);
            if (!tunnel) throw new Error("隧道不存在");
            await db.reconcileForwardRuleTunnelExits(
                { ...rule, ...data, id, tunnelId: activeTunnelId, tunnelExitPort: (data as any).tunnelExitPort ?? (rule as any).tunnelExitPort },
              tunnel,
            );
          } else {
            await db.clearForwardRuleTunnelExits(id);
          }
        } else {
          await db.clearForwardRuleTunnelExits(id);
        }
        const changed = [];
        if (keyFieldChanged && !failoverHotUpdate) {
          const ids = new Set([rule.tunnelId, nextTunnelIdForRule]);
          for (const tunnelId of ids) {
            if (!tunnelId) continue;
            const tunnel = await db.getTunnelById(tunnelId);
            if (!tunnel) continue;
            await db.updateTunnel(tunnelId, { isRunning: false } as any);
            changed.push(tunnel);
          }
        }
        return changed;
      }, { retryConflicts: false });
      if (keyFieldChanged) {
        for (const tunnel of affectedTunnels) await notifyCommittedTunnel(tunnel, "forward-rule-updated", { urgent: true });
        if (hostChanged) {
          pushAgentRefresh(oldHostIdForRule, "forward-rule-updated-old-host", { urgent: true });
          pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-updated-new-host", { urgent: true });
        } else if (!nextTunnelIdForRule) {
          pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-updated", { urgent: true });
        } else if (failoverHotUpdate) {
          const tunnel = await db.getTunnelById(nextTunnelIdForRule);
          if (tunnel) await notifyCommittedTunnel(tunnel, "forward-rule-failover-hot-update");
          else pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-failover-hot-update");
        }
      }
      return { success: true, reset: keyFieldChanged && !failoverHotUpdate, hotUpdated: failoverHotUpdate };
      } finally {
        tunnelExitPortReservationForUpdate?.release();
        tunnelExitPortReservationForConversion?.release();
        releaseHostPortReservations(heldReservations);
      }
    })),
  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => deleteForwardRuleForActor(ctx.user, input.id)),
  deleteBatch: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      const ids = Array.from(new Set(input.ids.map(Number)));
      const results = await mapWithConcurrency(ids, 8, async (id) => {
        try {
          await deleteForwardRuleForActor(ctx.user, id, { reasonPrefix: "batch-forward-rule" });
          return { id, success: true as const };
        } catch (error) {
          return {
            id,
            success: false as const,
            error: error instanceof Error ? error.message : String(error || "删除失败"),
          };
        }
      });
      const deletedIds = results.filter((item) => item.success).map((item) => item.id);
      const failures = results.filter((item): item is Extract<typeof item, { success: false }> => !item.success);
      return {
        success: failures.length === 0,
        requested: ids.length,
        deletedIds,
        failures,
      };
    }),
  toggle: protectedProcedure
    .input(z.object({ id: z.number(), isEnabled: z.boolean() }))
    .mutation(async ({ input, ctx }) => toggleForwardRuleForActor(ctx.user, input.id, input.isEnabled)),
  restart: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => toggleForwardRuleForActor(ctx.user, input.id, true, {
      restartOnly: true,
      reasonPrefix: "forward-rule-restart",
    }))
});
