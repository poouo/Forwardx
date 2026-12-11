import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import * as db from "../db";
import { getLinkAccessScope, visibleForwardGroupMemberIds } from "../linkAccessView";
import { buildRuleTopologyPayload, canViewRuleTopology } from "../topologyPayload";
import { canAccessTunnelRecord, attachTunnelEndpointHosts } from "./tunnels";

type ForwardGroupMember = {
  id: number;
  memberType: string;
  hostId?: number | null;
  tunnelId?: number | null;
};

export const rulesTopologyRouter = router({
  topology: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const user = ctx.user;
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule || !canViewRuleTopology(user, rule)) return null;
      const scope = await getLinkAccessScope(user);
      if (user.role !== "admin" && !scope) return null;

      const [rawTunnel, group, entryHost, summaries] = await Promise.all([
        rule.tunnelId ? db.getTunnelById(rule.tunnelId) : null,
        rule.forwardGroupId && (!scope || scope.groupIds.has(rule.forwardGroupId)) ? db.getForwardGroupById(rule.forwardGroupId) : null,
        rule.hostId && (!scope || scope.hostIds.has(rule.hostId)) ? db.getHostById(rule.hostId) : null,
        db.getTrafficSummaryByRule({
          userId: user.role === "admin" ? undefined : user.id,
          ruleIds: [rule.id],
          since: new Date(Date.now() - 24 * 60 * 60 * 1000),
          includeLatency: true,
        }),
      ]);
      const [tunnel] = rawTunnel && await canAccessTunnelRecord(rawTunnel, user)
        ? await attachTunnelEndpointHosts([rawTunnel], { includeLatencySeries: false })
        : [];
      const visibleMemberIds = new Set(visibleForwardGroupMemberIds(group, scope));
      const groupMembers: ForwardGroupMember[] = group?.members ?? [];
      const members = groupMembers.filter((member) => visibleMemberIds.has(Number(member.id)));
      const hostIds = members.flatMap((member) => member.memberType === "host" && member.hostId ? [Number(member.hostId)] : []);
      const tunnelIds = members.flatMap((member) => member.memberType === "tunnel" && member.tunnelId ? [Number(member.tunnelId)] : []);
      const [memberHosts, memberTunnels] = await Promise.all([
        hostIds.length ? db.getHostsByIds(hostIds) : [],
        tunnelIds.length ? db.getTunnelsByIds(tunnelIds) : [],
      ]);
      const hostById = new Map(memberHosts.map((host) => [Number(host.id), host]));
      const tunnelById = new Map(memberTunnels.map((memberTunnel) => [Number(memberTunnel.id), memberTunnel]));
      const hydratedGroup = group ? { ...group, members: members.map((member) => ({
        ...member,
        host: hostById.get(Number(member.hostId)) ?? null,
        tunnel: tunnelById.get(Number(member.tunnelId)) ?? null,
      })) } : null;
      const summary = summaries.find((row) => Number(row.ruleId) === rule.id);
      const payload = buildRuleTopologyPayload({
        user, rule, tunnel, group: hydratedGroup, scope, summary,
      });
      return payload && { ...payload, entryHostName: entryHost?.name ?? null, entryIsOnline: entryHost?.isOnline ?? null };
    }),
});
