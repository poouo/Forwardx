import { protectedProcedure, router } from "../_core/trpc";
import { effectiveFamilies, familyTarget } from "../forwardFamily";
import { z } from "zod";
import * as db from "../db";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { planManualTunnelProbes } from "../tunnelManualProbe";
import { queueRuleTunnelProbeBatch } from "../ruleTunnelManualProbe";
import { requireRuleProtocolEnabled } from "../forwardProtocolSettings";
import { randomUUID } from "node:crypto";
import { linkProbeMethodForRule } from "@shared/latencyProbe";
import { ruleLatencySeriesQueryCache as selfTestQueryCache } from "../ruleLatencyQueryCache";
import { latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyChartBucketSeconds } from "../../shared/latencyHistory";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";

export const selfTestRulesRouter = router({
  probeStatistics: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) throw new Error("无权查看此规则");
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : selfTestQueryCache).get(`ruleProbeStatistics:${ctx.user.id}:${input.ruleId}:${window.cacheKey}`,
        window.cacheOptions,
        () => db.getTcpingProbeStatisticsByRule(input.ruleId, window.since, window.until));
    }),
  tcpingSeries: protectedProcedure
      .input(z.object({
        ruleId: z.number(),
        ...latencyHistoryWindowInput,
      }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        throw new Error("无权查看此规则");
      }
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : selfTestQueryCache).get(
        `tcpingSeries:${ctx.user.id}:${input.ruleId}:${window.cacheKey}`,
        window.cacheOptions,
        () => db.getTcpingSeriesByRule(input.ruleId, { ...window, bucketSeconds: latencyChartBucketSeconds(window.hours) }),
      );
    }),

  startSelfTest: protectedProcedure
    .input(z.object({ ruleId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        throw new Error("无权操作此规则");
      }
      await requireRuleProtocolEnabled(rule);
      let hostId = rule.hostId;
      let runtimeRule: any = rule;
      let message: string | null = null;
      let requestMessage: string | null = null;
      if ((rule as any).isForwardGroupTemplate && (rule as any).forwardGroupId) {
        const group = await db.getForwardGroupById(Number((rule as any).forwardGroupId)) as any;
        if (group?.groupMode === "port") {
          if (!group.isEnabled) throw new Error("转发组不存在或已停用");
          if (Number(group.entryGroupId) > 0) {
            const entryGroup = await db.getForwardGroupById(Number(group.entryGroupId));
            if (!entryGroup?.isEnabled) throw new Error("入口组不存在或已停用");
          }
          const enabled = (value: unknown) => value === true || Number(value) === 1;
          const members = (group.members || []).filter((member: any) => member.memberType === "host" && enabled(member.isEnabled));
          if (!members.length) throw new Error("端口转发没有可测试的入口");
          const children = await db.getForwardGroupChildRulesForTemplate(Number(rule.id)) as any[];
          // Resolve once, outside the transaction. Keep the configured target in
          // the snapshot so the trial can detect a later change to the rule.
          const { targetFamily } = effectiveFamilies(group, rule);
          const resolvedTargetIp = targetFamily ? await familyTarget(rule.targetIp, targetFamily) : undefined;
          const batchId = `pe-${randomUUID()}`;
          const testHostIds = new Set<number>();
          let firstTestId = 0;
          await db.withDatabaseTransaction(async () => {
            for (const member of members) {
              const entryHostId = Number(member.hostId);
              const sourceHost = await db.getHostById(entryHostId);
              const liveness = await db.resolveMemberAgentLiveness(member);
              const child = children.find(child => Number(child.forwardGroupMemberId) === Number(member.id)
                && Number(child.hostId) === entryHostId && !enabled(child.pendingDelete) && enabled(child.isEnabled));
              const error = liveness.trafficExcluded ? "入口主机流量达量，已暂停参与转发"
                : !liveness.available ? "入口主机离线，无法执行探测" : !child || child.targetIp !== rule.targetIp || (child.targetFamily ?? null) !== targetFamily
                  ? "入口规则尚未同步，请检查节点运行详情" : null;
              if (child) await requireRuleProtocolEnabled(child);
              const snapshot = child || rule;
              const requestMessage = JSON.stringify({ kind: "forward-group", groupId: group.id, memberId: member.id,
                runtimeRuleId: child?.id || 0, forwardType: snapshot.forwardType, sourcePort: snapshot.sourcePort,
                targetIp: snapshot.targetIp, resolvedTargetIp: snapshot.targetIp === rule.targetIp ? resolvedTargetIp : undefined,
                targetPort: snapshot.targetPort, method: linkProbeMethodForRule(snapshot),
                sourceLabel: sourceHost?.name || `主机 #${entryHostId}`, targetLabel: rule.name });
              const id = await db.createForwardTest({ruleId: rule.id, hostId: entryHostId, userId: rule.userId,
                batchId, requestMessage, message: error, status: error ? "failed" : "pending",
                listenOk:false, targetReachable:false, forwardOk:false});
              if (!firstTestId) firstTestId = Number(id);
              if (!error) testHostIds.add(entryHostId);
            }
          });
          for (const id of testHostIds) pushAgentRefresh(id, "port-entry-selftest", {urgent:true});
          appendPanelLog("info", `[SelfTest] rule=${rule.id} port-group=${group.id} batch=${batchId} entries=${members.length} dispatchedHosts=${testHostIds.size}`);
          return {id:firstTestId,queued:members.length,batchId};
        }
        if (String(group?.groupMode || "failover") === "chain") {
          await db.syncForwardGroupRules(Number(group.id));
          const probes = await db.getForwardGroupChainProbes(Number(group.id), { includeFinalTarget: true, templateRule: rule });
          const chainLatencyMode = probes.some((probe) => probe.method === "tcp")
            && ["iptables", "nftables"].includes(String(group.forwardType || "").trim().toLowerCase())
            ? Number(group.entryGroupId || 0) > 0
              ? "multi-source-remaining-path"
              : "remaining-path"
            : "sum";
          if (probes.length === 0) throw new Error("转发链没有可测试的有效链路");
          const batchId = `fc-${randomUUID()}`;
          const testHostIds = new Set<number>();
          let firstTestId = 0;
          let queued = 0;
          await db.withDatabaseTransaction(async () => {
            for (const probe of probes) {
              const probeMessage = JSON.stringify({
                kind: "forward-chain",
                groupId: group.id,
                ruleId: rule.id,
                entryIp: probe.targetIp,
                entrySourcePort: probe.targetPort,
                targetIp: probe.targetIp,
                targetPort: probe.targetPort,
                method: probe.method,
                hopLabel: probe.hopLabel,
                exitHostId: probe.exitHostId,
                routeLabel: probe.routeLabel,
                batchId,
                latencyMode: chainLatencyMode,
                runtimeDependent: probe.runtimeDependent,
              });
              const testId = await db.createForwardTest({
                ruleId: rule.id,
                hostId: probe.fromHostId,
                userId: rule.userId,
                status: "pending",
                listenOk: false,
                targetReachable: false,
                forwardOk: false,
                requestMessage: probeMessage,
                batchId,
              });
              if (!firstTestId) firstTestId = Number(testId);
              testHostIds.add(probe.fromHostId);
              queued += 1;
            }
          });
          appendPanelLog("info", `[SelfTest] rule=${rule.id} forward-chain=${group.id} batch=${batchId} queued segments=${queued} sourceHosts=${testHostIds.size}`);
          for (const hostId of testHostIds) {
            pushAgentRefresh(hostId, "forward-chain-rule-selftest", { urgent: true });
          }
          return { id: firstTestId, queued };
        }
        const selected = await db.getForwardGroupRuleForSelfTest(rule, group);
        runtimeRule = selected.rule;
        await requireRuleProtocolEnabled(runtimeRule);
        hostId = runtimeRule.hostId;
        const sourceHost = await db.getHostById(hostId);
        // Persist the selected listener/target at click time. Both Agent pull
        // paths must execute the same test even if failover occurs afterward.
        requestMessage = JSON.stringify({
          kind: "forward-group",
          groupId: selected.groupId,
          memberId: selected.memberId,
          runtimeRuleId: runtimeRule.id,
          forwardType: runtimeRule.forwardType,
          sourcePort: runtimeRule.sourcePort,
          targetIp: runtimeRule.targetIp,
          targetPort: runtimeRule.targetPort,
          method: linkProbeMethodForRule(runtimeRule),
          sourceLabel: sourceHost?.name || `主机 #${hostId}`,
          targetLabel: rule.name,
        });
      }
      if (runtimeRule.tunnelId) {
        const tunnel = await db.getTunnelById(runtimeRule.tunnelId);
        if (!tunnel) throw new Error("隧道不存在");
        const targetIp = runtimeRule.targetIp;
        if (!targetIp) throw new Error("目标地址不可用，请检查规则目标地址");
        const [hops, exits, entryGroup] = await Promise.all([
          db.getTunnelHops(Number(tunnel.id)), db.getTunnelExitNodes(Number(tunnel.id)),
          tunnel.entryGroupId ? db.getForwardGroupById(Number(tunnel.entryGroupId)) : null,
        ]);
        const enabled = (value: unknown) => value === true || Number(value) === 1;
        const entryHostIds = [...new Set<number>(enabled(entryGroup?.isEnabled) && entryGroup?.groupMode === "entry"
          ? (entryGroup.members || []).filter((member: any) => member.memberType === "host"
            && (member.isEnabled == null || enabled(member.isEnabled))).map((member: any) => Number(member.hostId)).filter((id: number) => id > 0)
          : [])];
        if (!entryHostIds.length) entryHostIds.push(Number(tunnel.entryHostId));
        const hostIds = [...new Set([...entryHostIds, Number(tunnel.exitHostId),
          ...hops.map((hop: any) => Number(hop.hostId)), ...exits.map((exit: any) => Number(exit.hostId))])];
        const hostRows = await Promise.all(hostIds.map(id => db.getHostById(id)));
        const hosts = new Map(hostIds.map((id, index) => [id, hostRows[index]]));
        const probes = planManualTunnelProbes({ tunnel, hops, exits, entryHostIds, hosts });
        const queued = await queueRuleTunnelProbeBatch({ ...runtimeRule, id: rule.id, userId: rule.userId }, tunnel, probes, hosts);
        for (const id of queued.hostIds) pushAgentRefresh(id, "forward-selftest-via-tunnel", { urgent: true });
        return { id: queued.id, queued: queued.queued };
      }
      const id = await db.createForwardTest({
        ruleId: rule.id,
        hostId,
        userId: rule.userId,
        status: "pending",
        listenOk: false,
        targetReachable: false,
        forwardOk: false,
        requestMessage,
        message,
      });
      pushAgentRefresh(hostId, "forward-selftest", { urgent: true });
      if (!runtimeRule.tunnelId) {
        appendPanelLog("info", `[SelfTest] rule=${rule.id} queued direct test=${id} from host=${hostId} to target=${rule.targetIp}:${rule.targetPort}`);
      }
      return { id };
    }),

  entryTrial: protectedProcedure.input(z.object({ruleId:z.number().int().positive(), batchId:z.string().max(64).optional()}))
    .query(async ({input,ctx})=>{
      const rule=await db.getForwardRuleById(input.ruleId);
      if(!rule || (rule.userId!==ctx.user.id && ctx.user.role!=="admin") || !rule.isForwardGroupTemplate || !rule.forwardGroupId)
        throw new Error("请选择有权限的端口资源规则");
      const group=await db.getForwardGroupById(rule.forwardGroupId) as any;
      if(group?.groupMode!=="port" || !group.isEnabled || !rule.isEnabled) throw new Error("试运行需要已启用的普通端口资源和规则");
      const children=await db.getForwardGroupChildRulesForTemplate(rule.id);
      const members=(group.members || []).filter((m:any)=>m.isEnabled && m.hostId);
      if(!members.length) throw new Error("没有启用的入口");
      let details:any[]=[];
      if(input.batchId){
        const batch=await db.getLatestForwardTest(rule.id) as any;
        if(!input.batchId.startsWith("pe-") || batch?.batchId!==input.batchId) throw new Error("自测批次已变化，请核对后继续");
        details=JSON.parse(batch.message).details;
      }
      const entries=members.map((m:any)=>{
        const child=children.find((c:any)=>c.hostId===m.hostId && c.forwardGroupMemberId===m.id && c.isEnabled && !c.pendingDelete);
        const matches=child?.isRunning && (child.targetFamily ?? null) === effectiveFamilies(group, rule).targetFamily && child.targetIp===rule.targetIp && child.targetPort===rule.targetPort && child.sourcePort===rule.sourcePort;
        const detail=details.find(d=>d.fromHostId===m.hostId && d.runtimeRuleId===child?.id && d.sourcePort===child?.sourcePort && d.targetIp===child?.targetIp && d.targetPort===child?.targetPort);
        const ready=matches && (!input.batchId || detail?.success);
        return {hostId:Number(m.hostId),ready:!!ready,failed:!!input.batchId && (!detail || (!detail.pending && !detail.success)),
          reason:ready?"":!matches?"等待规则确认":detail?.pending?"等待入口自测":detail?.message || "入口自测失败或配置已改变"};
      });
      return {entries,sourcePort:rule.sourcePort,targetIp:rule.targetIp,targetPort:rule.targetPort};
    }),
  latestTest: protectedProcedure
    .input(z.object({ ruleId: z.number(), includeActive: z.boolean().optional().default(true) }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) return null;
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        return null;
      }
      const t = await db.getLatestForwardTest(input.ruleId, { includeActive: input.includeActive });
      return t || null;
    })
});
