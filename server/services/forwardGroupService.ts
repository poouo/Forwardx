import {checkFamilyBackend,effectiveFamilies,ruleFamilies,type Family} from "../forwardFamily";
import * as db from "../db";
import { notificationSettings } from "../notificationSettings";
import { getDdnsSettings } from "../ddns";
import { type ForwardGroupRecordType } from "../../shared/forwardGroupDdns";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { randomUUID } from "node:crypto";
import { ENV } from "../env";
import { normalizeTrafficMultiplier } from "../../shared/trafficMultiplier";
import { normalizeForwardRuleProtocol, type ForwardRuleProtocol } from "../../shared/forwardTypes";
import { normalizeExitGroupStrategy, type ExitGroupStrategy } from "../../shared/exitStrategy";
import { MAX_FORWARD_GROUP_MEMBERS } from "../../shared/forwardGroup";
import { portForwardToolPreflight, missingPortForwardToolMessage } from "../portForwardToolPreflight";

export type ForwardGroupMode = "port" | "failover" | "chain" | "entry" | "exit";
export type ForwardGroupType = "host" | "tunnel";

export type ForwardGroupMemberRequest = {
  memberType: ForwardGroupType;
  hostId?: number | null;
  tunnelId?: number | null;
  connectHost?: string | null;
  priority?: number;
  isEnabled?: boolean;
};

export type ForwardGroupInput = {
  name: string;
  remark?: string | null;
  groupMode?: ForwardGroupMode;
  exitStrategy?: ExitGroupStrategy;
  entryGroupId?: number | null;
  exitGroupId?: number | null;
  groupType: ForwardGroupType;
  protocol?: ForwardRuleProtocol;
  forwardType?: "iptables" | "nftables" | "realm" | "socat" | "gost" | "nginx";
  listenFamily?:Family; targetFamily?:Family;
  allowProxyProtocolOverride?: boolean;
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolExitReceive?: boolean;
  proxyProtocolExitSend?: boolean;
  proxyProtocolVersion?: number;
  failoverEnabled?: boolean;
  failoverStrategy?: "fallback" | "round_robin" | "random" | "ip_hash";
  failoverTargets?: Array<{ targetIp?: string; targetPort?: number }>;
  domain?: string | null;
  recordType?: ForwardGroupRecordType;
  failoverSeconds: number;
  recoverSeconds: number;
  rateLimitMbps?: number;
  trafficMultiplier?: number;
  chinaHealthCheckEnabled?: boolean;
  chinaHealthCheckTarget?: string | null;
  telegramSwitchNotifyEnabled?: boolean;
  ddnsAutoResolveEnabled?: boolean;
  autoFailback: boolean;
  isEnabled: boolean;
  members: ForwardGroupMemberRequest[];
};

export function normalizeForwardGroupMembers(
  groupMode: ForwardGroupMode,
  groupType: ForwardGroupType,
  members: ForwardGroupMemberRequest[],
  options: { externalEntry?: boolean; externalExit?: boolean } = {},
) {
  const isCollectionGroup = groupMode === "entry" || groupMode === "exit";
  const effectiveGroupType = groupMode === "port" || groupMode === "chain" || isCollectionGroup ? "host" : groupType;
  const minChainMembers = (options.externalEntry ? 1 : 2) - (options.externalExit ? 1 : 0);
  if (groupMode === "port" && !options.externalEntry && members.length !== 1) {
    throw new Error("端口转发需要配置 1 台所属主机");
  }
  if (groupMode === "port" && options.externalEntry && (members.length < 1 || members.length > MAX_FORWARD_GROUP_MEMBERS)) {
    throw new Error(`入口组需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
  }
  if (groupMode === "chain" && options.externalExit && members.length >= MAX_FORWARD_GROUP_MEMBERS) {
    throw new Error("出口组占用一跳，请减少中转主机");
  }
  if (groupMode === "chain" && (members.length < minChainMembers || members.length > MAX_FORWARD_GROUP_MEMBERS)) {
    if (options.externalEntry) throw new Error(`转发链需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
    throw new Error(`转发链需要配置 2-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
  }
  if (isCollectionGroup && (members.length < 1 || members.length > MAX_FORWARD_GROUP_MEMBERS)) {
    throw new Error(groupMode === "entry"
      ? `入口组需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`
      : `出口组需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
  }
  const seen = new Set<string>();
  return members.map((member, index) => {
    if (member.memberType !== effectiveGroupType) {
      throw new Error(groupMode === "chain" ? "转发链仅支持主机成员" : isCollectionGroup ? "入口组/出口组仅支持主机成员" : "成员类型必须与转发组类型一致");
    }
    const id = effectiveGroupType === "host" ? Number(member.hostId || 0) : Number(member.tunnelId || 0);
    if (!id) throw new Error(effectiveGroupType === "host" ? "请选择成员主机" : "请选择成员隧道");
    const key = `${effectiveGroupType}:${id}`;
    if (seen.has(key)) throw new Error("成员不能重复");
    seen.add(key);
    return {
      memberType: effectiveGroupType,
      hostId: effectiveGroupType === "host" ? id : null,
      tunnelId: effectiveGroupType === "tunnel" ? id : null,
      connectHost: groupMode === "chain" || groupMode === "exit" ? String(member.connectHost || "").trim() || null : null,
      priority: member.priority ?? index,
      isEnabled: (groupMode === "port" && !options.externalEntry) || groupMode === "chain" ? true : member.isEnabled ?? true,
    };
  });
}

function memberPrioritySignature(members: ForwardGroupMemberRequest[]) {
  return members
    .map((member, index) => ({
      key: `${member.memberType}:${member.memberType === "host" ? Number(member.hostId || 0) : Number(member.tunnelId || 0)}`,
      enabled: member.isEnabled !== false,
      priority: Number(member.priority ?? index),
    }))
    .sort((a, b) => a.priority - b.priority)
    .map((member) => `${member.key}:${member.enabled ? 1 : 0}`)
    .join("|");
}

function memberRuntimeSignature(members: ForwardGroupMemberRequest[]) {
  return members
    .map((member, index) => ({
      key: `${member.memberType}:${member.memberType === "host" ? Number(member.hostId || 0) : Number(member.tunnelId || 0)}`,
      enabled: member.isEnabled !== false && Number(member.isEnabled as any) !== 0,
      priority: Number(member.priority ?? index),
      connectHost: String(member.connectHost || "").trim(),
    }))
    .sort((a, b) => a.priority - b.priority)
    .map((member) => `${member.key}:${member.enabled ? 1 : 0}:${member.connectHost}`)
    .join("|");
}

async function assertEntryGroupReference(entryGroupId: number | null, userId?: number, requireEnabled = true) {
  if (!entryGroupId) return null;
  const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
  if (!entryGroup || String(entryGroup.groupMode || "") !== "entry") throw new Error("入口组不存在或类型不正确");
  if (userId && Number(entryGroup.userId) !== Number(userId)) throw new Error("无权使用该入口组");
  if (requireEnabled && !entryGroup.isEnabled) throw new Error("入口组未启用");
  if (!String(entryGroup.domain || "").trim()) throw new Error("入口组未配置入口域名");
  return entryGroup;
}

async function assertDdnsServiceConfiguredForEntryGroup(ddnsAutoResolveEnabled: boolean) {
  if (!ddnsAutoResolveEnabled) return;
  const settings = await getDdnsSettings();
  if (!settings.enabled || settings.provider === "disabled") {
    throw new Error("入口组已开启自动解析，请先在系统设置中配置并启用 DDNS 服务商");
  }
}

async function assertTelegramSwitchNotifyReady(enabled: boolean) {
  if (!enabled) return;
  const settings = await db.getAllSettings();
  if (!notificationSettings(settings).active) {
    throw new Error("请先在系统设置中配置并启用所选通知渠道，再开启切换告警");
  }
}

async function normalizeForwardGroupInput(input: ForwardGroupInput, userId?: number) {
  const rawMode = input.groupMode;
  const groupMode: ForwardGroupMode = rawMode === "port" || rawMode === "chain" || rawMode === "entry" || rawMode === "exit" ? rawMode : "failover";
  const isCollectionGroup = groupMode === "entry" || groupMode === "exit";
  const groupType: ForwardGroupType = groupMode === "port" || groupMode === "chain" || isCollectionGroup ? "host" : input.groupType;
  const entryGroupId = groupMode === "chain" || groupMode === "port" ? Number(input.entryGroupId || 0) || null : null;
  const exitGroupId = groupMode === "chain" ? input.exitGroupId ?? null : null;
  const entryGroup = await assertEntryGroupReference(entryGroupId, userId, input.isEnabled !== false);
  if (exitGroupId) {
    const exitGroup = await db.getForwardGroupById(exitGroupId);
    if (!exitGroup || exitGroup.groupMode !== "exit" || Number(exitGroup.userId) !== Number(userId)) {
      throw new Error("出口组不存在或无权使用该出口组");
    }
    if (input.isEnabled !== false && !exitGroup.isEnabled) throw new Error("请先启用关联的出口组");
  }
  const domain = groupMode === "entry" || groupMode === "failover" ? input.domain?.trim() || null : null;
  if (groupMode === "entry" && !domain) throw new Error("入口组需要指定入口域名");
  const ddnsAutoResolveEnabled = groupMode === "entry" ? input.ddnsAutoResolveEnabled !== false : true;
  if (groupMode === "entry") await assertDdnsServiceConfiguredForEntryGroup(ddnsAutoResolveEnabled);
  // Materialize independent member identities on the resource. This keeps
  // existing authorization, traffic and Agent rule identities unchanged.
  const memberInput = groupMode === "port" && entryGroup
    ? entryGroup.members.map((member: any) => ({ memberType: "host", hostId: member.hostId, priority: member.priority, isEnabled: !!member.isEnabled }))
    : input.members;
  const members = normalizeForwardGroupMembers(groupMode, groupType, memberInput, {
    externalEntry: !!entryGroupId, externalExit: !!exitGroupId,
  });
  if (groupMode === "exit" && input.isEnabled !== false && !members.some((member) => member.isEnabled !== false)) {
    throw new Error("Enabled exit group must contain at least one enabled host");
  }
  const chinaHealthCheckEnabled = (groupMode === "failover" || groupMode === "entry") && !!input.chinaHealthCheckEnabled;
  const rawChinaHealthTarget = chinaHealthCheckEnabled ? String(input.chinaHealthCheckTarget || "").trim() : "";
  const chinaHealthCheckTarget = chinaHealthCheckEnabled && rawChinaHealthTarget
    ? db.normalizeChinaHealthTarget(rawChinaHealthTarget).text
    : null;
  const telegramSwitchNotifyEnabled = (groupMode === "failover" || groupMode === "entry") && !!input.telegramSwitchNotifyEnabled;
  await assertTelegramSwitchNotifyReady(telegramSwitchNotifyEnabled);
  const recordType = groupMode === "chain" || groupMode === "exit" ? "A" : input.recordType || "A";
  await db.validateForwardGroupRecordMembers({ groupMode, groupType, recordType }, members as any);
  const runtimeConfigSupported = groupMode === "port" || groupMode === "chain" || groupMode === "failover";
  const protocol = runtimeConfigSupported ? normalizeForwardRuleProtocol(input.protocol, "both") : "both";
  const runtimeTcpOptionsSupported = runtimeConfigSupported && protocol !== "udp";
  const forwardType = runtimeConfigSupported ? (input.forwardType || "iptables") : groupType === "tunnel" ? "gost" : "iptables";
  if (groupMode === "port" && input.isEnabled !== false) {
    const hosts = (await Promise.all(members.filter((member) => member.isEnabled !== false).map((member) => db.getHostById(Number(member.hostId))))).filter(Boolean);
    checkFamilyBackend(input,forwardType,hosts);
    const message = missingPortForwardToolMessage(portForwardToolPreflight(hosts, forwardType), forwardType);
    if (message) throw new Error(message);
  }
  const runtimeProxyProtocolSupported = runtimeTcpOptionsSupported && (forwardType === "gost" || forwardType === "realm");
  const commonData = {
    name: input.name,
    remark: isCollectionGroup ? null : input.remark?.trim() || null,
    groupMode,
    exitStrategy: groupMode === "exit" ? normalizeExitGroupStrategy(input.exitStrategy) : "round_robin",
    entryGroupId,
    exitGroupId,
    groupType,
    protocol,
    forwardType,
    ...effectiveFamilies(groupMode==="port"?input:{}),
    // New groups opt into group-level runtime inheritance. Existing rows are
    // backfilled with false by the schema migration and become opted in only
    // after an explicit administrator save.
    failoverRuntimeInheritanceEnabled: true,
    allowProxyProtocolOverride: runtimeProxyProtocolSupported && groupMode !== "chain" && groupType === "host" && !!input.allowProxyProtocolOverride,
    proxyProtocolReceive: runtimeProxyProtocolSupported && !!input.proxyProtocolReceive,
    proxyProtocolSend: runtimeProxyProtocolSupported && !!input.proxyProtocolSend,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: runtimeProxyProtocolSupported && Number(input.proxyProtocolVersion) === 2 ? 2 : 1,
    // Realm 2.9.x no longer implements network.fast_open/zero_copy. Keep the
    // columns in the schema for old data, but normalize new group data off.
    tcpFastOpen: false,
    udpOverTcp: false,
    udpOverTcpPort: null,
    failoverEnabled: false,
    failoverStrategy: "fallback",
    failoverTargets: null,
    domain,
    recordType,
    rateLimitMbps: runtimeConfigSupported ? Math.max(0, Math.floor(Number(input.rateLimitMbps) || 0)) : 0,
    trafficMultiplier: runtimeConfigSupported ? normalizeTrafficMultiplier(input.trafficMultiplier) : 100,
    failoverSeconds: input.failoverSeconds,
    recoverSeconds: input.recoverSeconds,
    chinaHealthCheckEnabled,
    chinaHealthCheckTarget,
    telegramSwitchNotifyEnabled,
    ddnsAutoResolveEnabled,
    autoFailback: input.autoFailback,
    isEnabled: input.isEnabled,
  };
  return {
    data: {
      ...commonData,
      ...(userId ? { userId } : {}),
    },
    createData: {
      ...commonData,
      sourcePort: 1,
      protocol,
      targetIp: "0.0.0.0",
      targetPort: 1,
      userId,
    },
    members,
  };
}
export async function createForwardGroupFromInput(input: ForwardGroupInput, userId: number) {
  const normalized = await normalizeForwardGroupInput(input, userId);
  const id = await db.createForwardGroup(normalized.createData as any, normalized.members as any);
  if (normalized.data.groupMode === "chain" || normalized.data.groupMode === "port") await db.syncForwardGroupRules(id);
  else await db.runForwardGroupFailover(id, { manual: true });
  return id;
}

export async function updateForwardGroupFromInput(id: number, input: ForwardGroupInput) {
  const existing = await db.getForwardGroupById(id) as any;
  if (!existing) throw new Error("转发资源不存在");
  // Older clients can echo materialized members without the new reference.
  // Only an explicit null should convert a pooled chain back to a linear one.
  if (existing.exitGroupId && input.groupMode === "chain" && input.exitGroupId === undefined) {
    const exits = new Set(existing.members.filter((m: any) => m.isChainExit).map((m: any) => Number(m.hostId)));
    input = { ...input, exitGroupId: existing.exitGroupId, members: input.members.filter(m => !exits.has(Number(m.hostId))) };
  }
  const normalized = await normalizeForwardGroupInput(input, Number(existing.userId));
  if (existing.groupMode !== normalized.data.groupMode && (existing.groupMode === "entry" || existing.groupMode === "exit")) {
    throw new Error("不能变更入口组或出口组的类型");
  }
  if(normalized.data.groupMode==="port" && (existing.targetFamily!==normalized.data.targetFamily || existing.forwardType!==normalized.data.forwardType)) {
    const rules=await db.getForwardGroupTemplateRules(id);
    for(const rule of rules){
      checkFamilyBackend(effectiveFamilies(normalized.data,rule),normalized.data.forwardType);
      await ruleFamilies({},normalized.data,rule);
    }
  }
  const desiredEnabled = !!normalized.data.isEnabled;
  const enabledChanged = !!existing.isEnabled !== desiredEnabled;
  const memberPriorityChanged = memberPrioritySignature((existing?.members || []) as ForwardGroupMemberRequest[])
    !== memberPrioritySignature(normalized.members as ForwardGroupMemberRequest[]);
  const membersChanged = Number(existing.entryGroupId || 0) !== Number(normalized.data.entryGroupId || 0)
    || Number(existing.exitGroupId || 0) !== Number(normalized.data.exitGroupId || 0)
    || memberRuntimeSignature((existing?.members || []).filter((member: any) => !member.isChainExit) as ForwardGroupMemberRequest[])
    !== memberRuntimeSignature(normalized.members as ForwardGroupMemberRequest[]);
  const rateLimitChanged = Number(existing?.rateLimitMbps || 0) !== Number(normalized.data.rateLimitMbps || 0);
  const previousHostIds = ((existing?.members || []) as ForwardGroupMemberRequest[])
    .filter((member) => member.memberType === "host")
    .map((member) => Number(member.hostId || 0))
    .filter((hostId) => Number.isFinite(hostId) && hostId > 0);
  const entryDomainChanged = normalized.data.groupMode === "entry"
    && String(existing?.domain || "").trim() !== String(normalized.data.domain || "").trim();
  const exitStrategyChanged = normalized.data.groupMode === "exit"
    && normalizeExitGroupStrategy(existing?.exitStrategy) !== normalizeExitGroupStrategy(normalized.data.exitStrategy);
  const shouldResetChinaHealth = !normalized.data.chinaHealthCheckEnabled
    || !!existing?.chinaHealthCheckEnabled !== !!normalized.data.chinaHealthCheckEnabled
    || String(existing?.chinaHealthCheckTarget || "") !== String(normalized.data.chinaHealthCheckTarget || "");
  const persistConfiguration = async (options: { deferRefresh?: boolean; skipMemberSync?: boolean } = {}) => {
    await db.updateForwardGroup(id, {
      ...normalized.data,
      isEnabled: enabledChanged ? !!existing.isEnabled : desiredEnabled,
    } as any, { skipSync: true });
    if (membersChanged) {
      await db.replaceForwardGroupMembers(id, normalized.members as any, {
        skipSync: enabledChanged || options.skipMemberSync,
        deferRefresh: options.deferRefresh,
      });
    }
    if (shouldResetChinaHealth) await db.resetForwardGroupChinaHealth(id);
  };
  if ((normalized.data.groupMode === "chain" || normalized.data.groupMode === "port") && !enabledChanged) {
    await db.withForwardGroupSyncTransaction(
      id,
      () => persistConfiguration({ deferRefresh: true, skipMemberSync: true }),
      { preserveRuntime: true },
    );
    if (normalized.data.groupMode === "port" && rateLimitChanged) {
      await db.refreshForwardGroupRuntime(id, "forward-group-rate-limit-updated");
    }
    return db.getForwardGroupById(id);
  }
  const collection = normalized.data.groupMode === "entry" || normalized.data.groupMode === "exit";
  const syncedChains = collection && (membersChanged || exitStrategyChanged)
    && await db.updateLinkedChainCollection(id, () => persistConfiguration({ deferRefresh: true, skipMemberSync: true }));
  if (!syncedChains) await persistConfiguration();
  if (syncedChains && !enabledChanged) {
    await db.runForwardGroupFailover(id, { manual: true, forceSync: membersChanged });
    await db.refreshForwardGroupReferences(id, {
      reason: `${normalized.data.groupMode}-group-updated`, previousHostIds,
      // Entry groups may also be shared with ordinary chains and port groups.
      syncDependentChains: normalized.data.groupMode === "entry",
    });
    return db.getForwardGroupById(id);
  }
  if (enabledChanged) {
    await db.setForwardGroupEnabled(id, desiredEnabled);
    if (membersChanged && (normalized.data.groupMode === "entry" || normalized.data.groupMode === "exit")) {
      await db.refreshForwardGroupReferences(id, {
        reason: `${normalized.data.groupMode}-group-members-and-state-updated`,
        previousHostIds,
      });
    } else if (exitStrategyChanged) {
      await db.refreshForwardGroupReferences(id, { reason: "exit-group-strategy-updated" });
    }
    return db.getForwardGroupById(id);
  }
  if (normalized.data.groupMode === "chain" || normalized.data.groupMode === "port") {
    if (!membersChanged) await db.syncForwardGroupRules(id, { preserveRuntime: true });
  } else if (normalized.data.groupMode === "entry" || normalized.data.groupMode === "exit") {
    if (!membersChanged) await db.runForwardGroupFailover(id, { manual: true });
    if (!membersChanged && entryDomainChanged) {
      await db.refreshForwardGroupReferences(id, { reason: "entry-group-domain-updated" });
    } else if (!membersChanged && exitStrategyChanged) {
      await db.refreshForwardGroupReferences(id, { reason: "exit-group-strategy-updated" });
    }
  } else {
    await db.runForwardGroupFailover(id, {
      forcePriority: memberPriorityChanged,
      forceSync: memberPriorityChanged,
      manual: true,
    });
  }
  if (rateLimitChanged && (normalized.data.groupMode === "port" || normalized.data.groupMode === "failover")) {
    await db.refreshForwardGroupRuntime(id, "forward-group-rate-limit-updated");
  }
  return db.getForwardGroupById(id);
}

export async function getForwardGroupDeleteImpact(groupId: number) {
  const templateRules = ((await db.getForwardGroupTemplateRules(groupId)) as any[])
    .filter((rule) => !rule.pendingDelete);
  const childRules = ((await db.getForwardGroupChildRules(groupId)) as any[])
    .filter((rule) => !rule.pendingDelete);
  return {
    templateRuleCount: templateRules.length,
    childRuleCount: childRules.length,
    forwardRuleCount: templateRules.length + childRules.length,
    forwardRules: [...templateRules, ...childRules].slice(0, 8).map((rule) => ({
      id: Number(rule.id),
      name: String(rule.name || `规则 #${rule.id}`),
      sourcePort: Number(rule.sourcePort || 0),
      targetIp: String(rule.targetIp || ""),
      targetPort: Number(rule.targetPort || 0),
      managed: !rule.isForwardGroupTemplate,
    })),
  };
}

export async function deleteForwardGroupWithImpact(id: number, confirmRules?: boolean) {
  const group = await db.getForwardGroupById(id);
  if (!group) throw new Error("转发组不存在");
  const impact = await getForwardGroupDeleteImpact(id);
  if (impact.forwardRuleCount > 0 && !confirmRules) {
    throw new Error(`此转发组仍有关联转发规则 ${impact.forwardRuleCount} 条，请确认后再删除`);
  }
  await db.deleteForwardGroup(id);
  return { success: true };
}

export async function runForwardGroupChainSelfTest(groupId: number) {
  const group = await db.getForwardGroupById(groupId) as any;
  if (!group) throw new Error("转发链不存在");
  if (String(group.groupMode || "failover") !== "chain") throw new Error("仅转发链支持链路自测");

  const probes = await db.getForwardGroupChainProbes(groupId, { includeFinalTarget: false, method: "ping" });
  if (probes.length === 0) throw new Error("转发链没有可测试的有效链路");

  const batchId = `fc-${randomUUID()}`;
  const testHostIds = new Set<number>();
  let queued = 0;
  await db.withDatabaseTransaction(async () => {
    for (const probe of probes) {
      const message = JSON.stringify({
        kind: "forward-chain",
        groupId,
        entryIp: probe.targetIp,
        entrySourcePort: probe.targetPort,
        targetIp: probe.targetIp,
        targetPort: probe.targetPort,
        method: probe.method,
        hopLabel: probe.hopLabel,
        exitHostId: probe.exitHostId,
        routeLabel: probe.routeLabel,
        batchId,
        runtimeDependent: probe.runtimeDependent,
      });
      await db.createForwardTest({
        ruleId: 0,
        hostId: probe.fromHostId,
        userId: Number(group.userId),
        status: "pending",
        listenOk: false,
        targetReachable: false,
        forwardOk: false,
        message,
        batchId,
      } as any);
      testHostIds.add(probe.fromHostId);
      queued += 1;
    }
  });
  appendPanelLog("info", `[SelfTest] forward-chain=${groupId} batch=${batchId} queued segments=${queued} sourceHosts=${testHostIds.size}`);
  for (const hostId of testHostIds) {
    pushAgentRefresh(hostId, "forward-chain-selftest", { urgent: true });
  }
  return { success: false, pending: true, queued };
}
