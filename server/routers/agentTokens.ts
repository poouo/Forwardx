import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { maskToken } from "./helpers";
import { configureAgentDiscovery } from "../agentDiscovery";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { hostAgentPanelUrlOverride } from "../../shared/agentPanelUrl";
import { randomBytes } from "node:crypto";
import { createAgentToken } from "../repositories/tokenRepository";

function ruleOwnerSummary(owners: Array<{ userId: number; username: string | null; name: string | null; ruleCount: number }>) {
  const visibleOwners = owners.slice(0, 5);
  const labels = visibleOwners.map((owner) => {
    const username = owner.username || `用户 ID ${owner.userId}`;
    const label = owner.name && owner.name !== username ? `${owner.name}（${username}）` : username;
    return `用户 ${label}：${owner.ruleCount} 条`;
  });
  const hiddenRuleCount = owners.slice(visibleOwners.length)
    .reduce((total, owner) => total + owner.ruleCount, 0);
  if (hiddenRuleCount > 0) labels.push(`其他用户 ${hiddenRuleCount} 条`);
  return labels.join("、");
}

export const agentTokensRouter = router({
  list: adminProcedure.query(async () => {
    const tokens = await db.getAgentTokens();
    return tokens.filter((token: any) => !token.discoveryRegistrationId || token.host).map((token: any) => ({
      ...token,
      discoveryRegistrationId: undefined,
      token: maskToken(token.token),
    }));
  }),
  configureDiscovery: adminProcedure
    .input(z.object({ enabled: z.boolean().optional(), rotate: z.boolean().optional() }))
    .mutation(({ ctx, input }) => configureAgentDiscovery(ctx.user.id, input)),
  createOpenWrtToken: adminProcedure
    .input(z.object({ description: z.string().trim().max(200).optional() }).optional())
    .mutation(async ({ ctx, input }) => {
      const token = randomBytes(32).toString("hex");
      const id = await createAgentToken({
        token,
        userId: ctx.user.id,
        description: input?.description?.trim() || "OpenWrt Agent",
        registrationMode: "single",
        maxRegistrations: 1,
      });
      return { id, token };
    }),
  update: adminProcedure
    .input(z.object({ id: z.number().int().positive(), description: z.string().max(200).nullable().optional() }))
    .mutation(async ({ input }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      await db.updateAgentTokenDescription(input.id, input.description?.trim() || null);
      return { success: true };
    }),
  reorder: adminProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(2000) }))
    .mutation(async ({ input }) => {
      await db.reorderAgentTokens(input.ids);
      return { success: true };
    }),
  delete: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      let releasedPendingCleanup = 0;
      const hostIds = new Set<number>();
      if (token.hostId) hostIds.add(Number(token.hostId));
      if (token.token) {
        const boundHosts = await db.getHostsByAgentToken(token.token);
        for (const boundHost of boundHosts) if (boundHost?.id) hostIds.add(Number(boundHost.id));
      }
      for (const hostId of hostIds) {
        const blockers = await db.getHostRuleDeleteBlockers(hostId);
        if (blockers.ruleCount > 0) {
          const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.ruleOwners) : "";
          const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
          throw new Error(`该 Token 关联主机下还有 ${blockers.ruleCount} 条未删除的转发规则${ownerHint}。请先删除这些规则后再删除 Token`);
        }
        if (blockers.managedRuleCount > 0) {
          const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.managedRuleOwners) : "";
          const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
          throw new Error(`该 Token 关联主机仍被 ${blockers.managedRuleCount} 条未删除的转发组/转发链规则引用${ownerHint}。请先移除引用后再删除 Token`);
        }
        releasedPendingCleanup += await db.releaseHostPendingRuleCleanup(hostId);
      }
      await db.deleteAgentToken(input.id);
      let removedHosts = 0;
      for (const hostId of hostIds) {
        if (await db.deleteHostIfUnreferenced(hostId)) removedHosts += 1;
      }
      return { success: true, releasedPendingCleanup, removedHosts };
    }),
  getInstallToken: adminProcedure
    .input(z.object({ id: z.number().optional(), token: z.string().optional() }))
    .query(async ({ input }) => {
      if (!input.id && !input.token) throw new Error("缺少 Token 参数");
      const token = input.id
        ? await db.getAgentTokenById(input.id)
        : await db.getAgentTokenByToken(input.token!);
      if (!token) throw new Error("Token 不存在");
      const host = token.hostId ? await db.getHostById(token.hostId) : await db.getHostByAgentToken(token.token);
      return { token: token.token, agentPanelUrl: hostAgentPanelUrlOverride(host), boundHost: host ? { id: host.id, name: host.name, isOnline: isHostStatusOnline(host) } : null };
    }),
});
