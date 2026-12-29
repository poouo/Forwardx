import { isValidTargetHost } from "../../shared/ruleTarget";
import { blockedTargetMatcher } from "../blockedForwardTargets";
import { nginxIssuesForRules } from "../nginxTargetIssues";
import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import * as db from "../db";
import { crudRulesRouter } from "./rules.crud";
import { portsRulesRouter } from "./rules.ports";
import { selfTestRulesRouter } from "./rules.selfTest";
import { trafficRulesRouter } from "./rules.traffic";
import { canUseForwardRuleResource, getLinkAccessScope } from "../linkAccessView";
import { isManagedForwardGroupChildRule, RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON } from "../forwardRuleVisibility";
import { assertRuleWritable } from "../../shared/ruleLimits";
import { personalRuleGroupsRouter } from "./rules.groups";
import { ruleGroupFilterSchema, personalRuleGroupChangeFilterSchema, type PersonalRuleGroupChangeFilter } from "../../shared/ruleGroups";
import { getRulePersonalGroupIds, assertPersonalRuleGroups } from "../repositories/ruleGroupRepository";
import { displayQueries } from "../displayQueryCache";
import { ruleTasksRouter } from "./rules.tasks";
import { rulesTopologyRouter } from "./rulesTopology";

async function withRuleResourceAccess<T extends any>(value: T, user: { id: number; role: string }): Promise<T> {
  const [scope, blockedTargets] = await Promise.all([
    user.role === "admin" ? null : getLinkAccessScope(user),
    db.getSetting("blockedForwardTargets"),
  ]);
  const isBlocked = blockedTargetMatcher(blockedTargets);
  const rules: any[] = Array.isArray(value) ? value : value && Array.isArray((value as any).items) ? (value as any).items : value ? [value] : [];
  const ownIds = rules.filter(rule => Number(rule.userId) === user.id).map(rule => Number(rule.id));
  const groups = new Map<number, number[]>();
  for (let offset = 0; offset < ownIds.length; offset += 400) {
    for (const [id, ids] of await getRulePersonalGroupIds(user.id, ownIds.slice(offset, offset + 400))) groups.set(id, ids);
  }
  const nginxIssues = nginxIssuesForRules(rules);
  const decorate = (rule: any) => {
    const result = { ...rule, personalGroupIds: groups.get(Number(rule.id)) || [] };
    if (rule.targetIp && !isValidTargetHost(rule.targetIp)) result.nginxTargetIssue = "invalid";
    else if (rule.isEnabled && nginxIssues.has(rule.id)) result.nginxTargetIssue = nginxIssues.get(rule.id);
    if (scope) {
      result.resourceAccessAllowed = canUseForwardRuleResource(rule, scope);
      if (result.resourceAccessAllowed && result.protocolBlockReason === RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON) {
        result.protocolBlockReason = null;
      }
    }
    if (!result.protocolBlockReason && isBlocked(rule)) {
      result.protocolBlockReason = "转发目标或备用目标已被管理员限制";
    }
    return result;
  };
  if (Array.isArray(value)) return value.map(decorate) as T;
  if (value && Array.isArray((value as any).items)) {
    return { ...value, items: (value as any).items.map(decorate) } as T;
  }
  return (value ? decorate(value) : value) as T;
}


type RuleListCategory = "all" | "local" | "tunnel" | "chain" | "group";
type RuleResourceType = "local" | "tunnel" | "chain" | "group";
type RuleListFilters = {
  personalGroupId?: number | null;
  personalGroupChange?: PersonalRuleGroupChangeFilter;
  userId?: number;
  scope?: "self" | "all";
  entryHostId?: number | null;
  resourceType?: RuleResourceType | null;
  resourceId?: number | null;
  category: RuleListCategory;
  search: string;
};

async function getRuleListRepositoryInput(
  input: RuleListFilters,
  user: { id: number; role: string },
) {
  const isAdmin = user.role === "admin";
  const accessScope = isAdmin ? null : await getLinkAccessScope(user);
  const ownerUserId = isAdmin
    ? input.scope === "all"
      ? undefined
      : input.userId ?? user.id
    : user.id;
  return {
    ownerUserId,
    personalGroupId: input.personalGroupId,
    personalGroupChange: input.personalGroupChange,
    personalGroupOwnerId: user.id,
    searchVisibleHostIds: accessScope
      ? Array.from(accessScope.useHostIds || accessScope.hostIds)
      : undefined,
    searchVisibleTunnelIds: accessScope
      ? Array.from(accessScope.useTunnelIds || accessScope.tunnelIds)
      : undefined,
    searchVisibleForwardGroupIds: accessScope
      ? Array.from(accessScope.useGroupIds || accessScope.groupIds)
      : undefined,
    entryHostId: input.entryHostId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    category: input.category,
    search: input.search,
  };
}

export const rulesRouter = router({
  list: protectedProcedure
    .input(z.object({
      hostId: z.number().optional(),
      userId: z.number().optional(),
      scope: z.enum(["self", "all"]).optional(),
      tunnelId: z.number().nullable().optional(),
    }).optional())
    .query(async ({ input, ctx }) => {
      const isAdmin = ctx.user.role === "admin";
      const requestedUserId = isAdmin
        ? input?.scope === "all"
          ? undefined
          : input?.userId ?? ctx.user.id
        : ctx.user.id;
      const rules = await db.getForwardRules(requestedUserId, input?.hostId);
      const filtered = input?.tunnelId === undefined
        ? rules
        : input.tunnelId === null
          ? rules.filter((rule: any) => !rule.tunnelId)
          : rules.filter((rule: any) => Number(rule.tunnelId || 0) === Number(input.tunnelId));
      return withRuleResourceAccess(filtered, ctx.user);
    }),
  listPage: protectedProcedure
    .input(z.object({
      personalGroupId: ruleGroupFilterSchema,
      personalGroupChange: personalRuleGroupChangeFilterSchema.optional(),
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(12),
      userId: z.number().optional(),
      scope: z.enum(["self", "all"]).optional(),
      entryHostId: z.number().int().positive().nullable().optional(),
      resourceType: z.enum(["local", "tunnel", "chain", "group"]).nullable().optional(),
      resourceId: z.number().int().positive().nullable().optional(),
      category: z.enum(["all", "local", "tunnel", "chain", "group"]).default("all"),
      search: z.string().trim().max(200).optional().default(""),
    }))
    .query(async ({ input, ctx }) => {
      if (input.personalGroupChange) await assertPersonalRuleGroups(ctx.user.id, input.personalGroupChange.groupIds);
      const repositoryInput = await getRuleListRepositoryInput(input, ctx.user);
      const query = { ...repositoryInput, page: input.page, pageSize: input.pageSize };
      const page = await displayQueries.get(ctx.user, "rules.page", query,
        () => db.getForwardRulesPage(query), { ttlMs: 2000, staleMs: 0 });
      return withRuleResourceAccess(page, ctx.user);
    }),
  mapItems: protectedProcedure
    .input(z.object({
      personalGroupId: ruleGroupFilterSchema,
      cursor: z.number().int().min(0).optional(),
      limit: z.number().int().min(20).max(250).default(100),
      userId: z.number().optional(),
      scope: z.enum(["self", "all"]).optional(),
      entryHostId: z.number().int().positive().nullable().optional(),
      resourceType: z.enum(["local", "tunnel", "chain", "group"]).nullable().optional(),
      resourceId: z.number().int().positive().nullable().optional(),
      category: z.enum(["all", "local", "tunnel", "chain", "group"]).default("all"),
      search: z.string().trim().max(200).optional().default(""),
    }))
    .query(async ({ input, ctx }) => {
      const repositoryInput = await getRuleListRepositoryInput(input, ctx.user);
      const batch = await db.getForwardRuleMapBatch(repositoryInput, input.cursor || 0, input.limit);
      return withRuleResourceAccess(batch, ctx.user);
    }),
  listSummary: protectedProcedure
    .input(z.object({
      personalGroupId: ruleGroupFilterSchema,
      userId: z.number().optional(),
      scope: z.enum(["self", "all"]).optional(),
      entryHostId: z.number().int().positive().nullable().optional(),
      resourceType: z.enum(["local", "tunnel", "chain", "group"]).nullable().optional(),
      resourceId: z.number().int().positive().nullable().optional(),
      category: z.enum(["all", "local", "tunnel", "chain", "group"]).default("all"),
      search: z.string().trim().max(200).optional().default(""),
    }))
    .query(async ({ input, ctx }) => {
      const repositoryInput = await getRuleListRepositoryInput(input, ctx.user);
      return displayQueries.get(ctx.user, "rules.summary", repositoryInput, async () => {
        const selection = await db.getForwardRuleSummarySelection(repositoryInput);
        const [totalRows, dailyRows] = selection.ruleIds.length > 0
          ? await Promise.all([
            db.getTrafficCounterSummaryByRule({
              userId: ctx.user.role === "admin" ? undefined : ctx.user.id,
              ruleIds: selection.ruleIds,
            }),
            db.getTrafficSummaryByRule({
              userId: ctx.user.role === "admin" ? undefined : ctx.user.id,
              ruleIds: selection.ruleIds,
              since: new Date(Date.now() - 24 * 60 * 60 * 1000),
              includeLatency: false,
            }),
          ])
          : [[], []];
        const sumRows = (rows: any[]) => rows.reduce((total, row) => ({
          bytesIn: total.bytesIn + Math.max(0, Number(row?.bytesIn) || 0),
          bytesOut: total.bytesOut + Math.max(0, Number(row?.bytesOut) || 0),
          connections: total.connections + Math.max(0, Number(row?.connections) || 0),
        }), { bytesIn: 0, bytesOut: 0, connections: 0 });
        return {
          totalItems: selection.totalItems,
          activeItems: selection.activeItems,
          totalTraffic: sumRows(totalRows as any[]),
          dailyTraffic: sumRows(dailyRows as any[]),
        };
      });
    }),
  getById: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.id);
      if (!rule) return null;
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) return null;
      if (ctx.user.role !== "admin" && isManagedForwardGroupChildRule(rule)) return null;
      return withRuleResourceAccess(rule, ctx.user);
    }),
  reorder: protectedProcedure
    .input(z.object({
      category: z.enum(["local", "tunnel", "chain", "group"]),
      ids: z.array(z.number().int().positive()).min(1),
      startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
    }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.role !== "admin") {
        // Validate the entire batch before the first write.
        for (const id of input.ids) {
          const rule = await db.getForwardRuleById(id);
          if (!rule) throw new Error("规则不存在");
          assertRuleWritable(ctx.user, rule);
        }
      }
      await db.reorderForwardRules(input.category, input.ids, ctx.user.role === "admin" ? undefined : ctx.user.id, input.startIndex);
      return { success: true };
    }),
  ...portsRulesRouter._def.procedures,
  ...personalRuleGroupsRouter._def.procedures,
  ...crudRulesRouter._def.procedures,
  ...ruleTasksRouter._def.procedures,
  ...rulesTopologyRouter._def.procedures,
  ...trafficRulesRouter._def.procedures,
  ...selfTestRulesRouter._def.procedures,
});
