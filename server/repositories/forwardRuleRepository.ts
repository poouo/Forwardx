import { TRPCError } from "@trpc/server";
import { blockedTargetMatcher } from "../blockedForwardTargets";
import { getSetting } from "./settingsRepository";
﻿import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { forwardGroupMembers, forwardGroups, forwardRuleTunnelExits, forwardRules, InsertForwardRule, tunnels, ruleGroupMembers } from "../../drizzle/schema";
import { afterDatabaseCommit, executeRaw, getDatabaseKind, getDb, insertAndGetId, nowDate, withDatabaseTransaction } from "../dbRuntime";
import { queryRaw } from "../dbRuntime";
import { boolLiteral, boolValue, inList, quoteIdentifier } from "../dbCompat";
import { describePortPolicy, isPortAllowedByPolicy, portPolicyFrom, portPolicyHasRestriction, type PortPolicySource } from "../portPolicy";
import { sqlBool } from "./repositoryUtils";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { assertRuleStock } from "./productStockRepository";
import { replacePersonalRuleGroups, withPersonalRuleGroupLock } from "./ruleGroupRepository";
import type { PersonalRuleGroupChangeFilter } from "../../shared/ruleGroups";

async function invalidateRuleDashboardSummaries(rule: any) {
  if (!rule) return;
  const ids = [Number(rule.userId || 0)];
  if (rule.forwardGroupRuleId) {
    const parent = await getForwardRuleById(Number(rule.forwardGroupRuleId));
    if (parent?.isForwardGroupTemplate && parent.forwardGroupId === rule.forwardGroupId) ids.push(Number(parent.userId));
  }
  await afterDatabaseCommit(() => dashboardSummaries.clear(ids.filter((id) => id > 0)));
}

// ==================== Forward Rule Queries ====================

export type ForwardRuleSortCategory = "local" | "tunnel" | "chain" | "group";

function forwardRuleCategoryFromRow(row: any): ForwardRuleSortCategory {
  const groupMode = String(row?.groupMode || "").toLowerCase();
  if (groupMode === "port") return "local";
  if (groupMode === "chain") return "chain";
  if (Number(row?.forwardGroupId || 0) > 0) return "group";
  if (Number(row?.tunnelId || 0) > 0) return "tunnel";
  return "local";
}

function forwardRuleCategorySql(ruleAlias = "r", groupAlias = "g") {
  const q = quoteIdentifier;
  return `CASE
    WHEN ${groupAlias}.${q("groupMode")} = 'port' THEN 'local'
    WHEN ${groupAlias}.${q("groupMode")} = 'chain' THEN 'chain'
    WHEN ${ruleAlias}.${q("forwardGroupId")} IS NOT NULL AND ${ruleAlias}.${q("forwardGroupId")} <> 0 THEN 'group'
    WHEN ${ruleAlias}.${q("tunnelId")} IS NOT NULL AND ${ruleAlias}.${q("tunnelId")} <> 0 THEN 'tunnel'
    ELSE 'local'
  END`;
}

async function forwardRuleCategoryForPayload(rule: Partial<InsertForwardRule>): Promise<ForwardRuleSortCategory> {
  const groupId = Number((rule as any).forwardGroupId || 0);
  if (groupId > 0) {
    const q = quoteIdentifier;
    const rows = await queryRaw<{ groupMode: string }>(
      `SELECT ${q("groupMode")} AS ${q("groupMode")} FROM ${q("forward_groups")} WHERE ${q("id")} = ? LIMIT 1`,
      [groupId],
    ).catch(() => []);
    const mode = String(rows[0]?.groupMode || "").toLowerCase();
    if (mode === "port") return "local";
    if (mode === "chain") return "chain";
    return "group";
  }
  return Number((rule as any).tunnelId || 0) > 0 ? "tunnel" : "local";
}

async function nextForwardRuleSortOrder(userId: number, category: ForwardRuleSortCategory) {
  const q = quoteIdentifier;
  const rows = await queryRaw<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(r.${q("sortOrder")}), -1) + 1 AS ${q("nextSortOrder")}
       FROM ${q("forward_rules")} r
       LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
      WHERE r.${q("userId")} = ?
        AND r.${q("pendingDelete")} = ?
        AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("id")} NOT IN (
          SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL
        )
        AND ${forwardRuleCategorySql("r", "g")} = ?`,
    [userId, boolValue(false), category],
  ).catch(() => []);
  const value = Number(rows[0]?.nextSortOrder || 0);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function getForwardRules(userId?: number, hostId?: number) {
  const db = await getDb();
  if (!db) return [];
  const conds: any[] = [
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`COALESCE(${forwardRules.forwardGroupRuleId}, 0) = 0`,
    sql`${forwardRules.id} NOT IN (SELECT ${forwardGroupMembers.ruleId} FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} IS NOT NULL)`,
  ];
  if (userId) conds.push(eq(forwardRules.userId, userId));
  if (hostId) conds.push(eq(forwardRules.hostId, hostId));
  return db.select().from(forwardRules).where(and(...conds)).orderBy(sql`${forwardRules.sortOrder} ASC`, desc(forwardRules.createdAt), desc(forwardRules.id));
}


export type ForwardRuleListCategory = "all" | "local" | "tunnel" | "chain" | "group";
/**
 * A concrete link resource selected by the Rules page's two-level filter.
 * `local` refers to a saved port-forward group (groupMode=port), while
 * `tunnel`, `chain`, and `group` refer to their corresponding root resource.
 */
export type ForwardRuleResourceType = "local" | "tunnel" | "chain" | "group";

export type ForwardRuleListQuery = PageRequest & {
  ownerUserId?: number;
  personalGroupId?: number | null;
  personalGroupOwnerId?: number;
  personalGroupChange?: PersonalRuleGroupChangeFilter;
  /** Root resources whose related metadata may participate in user search. */
  searchVisibleHostIds?: number[];
  searchVisibleTunnelIds?: number[];
  searchVisibleForwardGroupIds?: number[];
  entryHostId?: number | null;
  resourceType?: ForwardRuleResourceType | null;
  resourceId?: number | null;
  category: ForwardRuleListCategory;
  search?: string;
};

type ForwardRuleFilterControls = {
  includeEntryHost?: boolean;
  includeResource?: boolean;
  includeSearch?: boolean;
  includeCategory?: boolean;
};

type ForwardRuleSqlFilter = {
  fromSql: string;
  whereSql: string;
  params: any[];
  categorySql: string;
};

function escapeForwardRuleSearchToken(value: string) {
  return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

function ruleColumn(alias: string, column: string) {
  return alias + "." + quoteIdentifier(column);
}

function forwardRuleListCategorySql() {
  const groupMode = ruleColumn("g", "groupMode");
  return [
    "CASE",
    "  WHEN " + groupMode + " = 'port' THEN 'local'",
    "  WHEN " + groupMode + " = 'chain' THEN 'chain'",
    "  WHEN " + ruleColumn("g", "id") + " IS NOT NULL THEN 'group'",
    "  WHEN " + ruleColumn("r", "forwardType") + " = 'gost'",
    "    AND COALESCE(" + ruleColumn("r", "tunnelId") + ", 0) <> 0 THEN 'tunnel'",
    "  ELSE 'local'",
    "END",
  ].join("\n");
}

function forwardRuleEntryHostSql() {
  return [
    "COALESCE(",
    "  CASE WHEN " + ruleColumn("g", "id") + " IS NOT NULL THEN (",
    "    SELECT COALESCE(" + ruleColumn("gm_entry", "hostId") + ", " + ruleColumn("mt_entry", "entryHostId") + ")",
    "      FROM " + quoteIdentifier("forward_group_members") + " gm_entry",
    "      LEFT JOIN " + quoteIdentifier("tunnels") + " mt_entry",
    "        ON " + ruleColumn("mt_entry", "id") + " = " + ruleColumn("gm_entry", "tunnelId"),
    "     WHERE " + ruleColumn("gm_entry", "groupId") + " = " + ruleColumn("g", "id"),
    "       AND " + ruleColumn("gm_entry", "isEnabled") + " = " + boolLiteral(true),
    "       AND (COALESCE(" + ruleColumn("gm_entry", "hostId") + ", 0) <> 0",
    "         OR COALESCE(" + ruleColumn("gm_entry", "tunnelId") + ", 0) <> 0)",
    "     ORDER BY " + ruleColumn("gm_entry", "priority") + " ASC, " + ruleColumn("gm_entry", "id") + " ASC",
    "     LIMIT 1",
    "  ) END,",
    "  " + ruleColumn("t", "entryHostId") + ",",
    "  " + ruleColumn("r", "hostId"),
    ")",
  ].join("\n");
}

function forwardRuleEntryHostFilter(input: ForwardRuleListQuery, entryHostId: number) {
  const hasScopedResources = input.searchVisibleHostIds !== undefined
    || input.searchVisibleTunnelIds !== undefined
    || input.searchVisibleForwardGroupIds !== undefined;
  if (!hasScopedResources) {
    return { sql: forwardRuleEntryHostSql() + " = ?", params: [entryHostId] };
  }

  const clauses: string[] = [];
  const params: any[] = [];
  const addVisibleRoot = (
    rootExpression: string,
    visibleIds: number[] | undefined,
    entryExpression: string,
    rootConditions: string[],
  ) => {
    const conditions = [...rootConditions];
    if (visibleIds !== undefined) {
      const ids = normalizeForwardRuleIds(visibleIds);
      if (ids.length === 0) return;
      const visible = inList(ids);
      conditions.push(rootExpression + " IN " + visible.sql);
      params.push(...visible.params);
    }
    conditions.push(entryExpression + " = ?");
    params.push(entryHostId);
    clauses.push("(" + conditions.join(" AND ") + ")");
  };

  addVisibleRoot(
    ruleColumn("r", "forwardGroupId"),
    input.searchVisibleForwardGroupIds,
    forwardRuleEntryHostSql(),
    ["COALESCE(" + ruleColumn("r", "forwardGroupId") + ", 0) <> 0", ruleColumn("g", "id") + " IS NOT NULL"],
  );
  addVisibleRoot(
    ruleColumn("r", "tunnelId"),
    input.searchVisibleTunnelIds,
    ruleColumn("t", "entryHostId"),
    [
      "COALESCE(" + ruleColumn("r", "forwardGroupId") + ", 0) = 0",
      "COALESCE(" + ruleColumn("r", "tunnelId") + ", 0) <> 0",
      ruleColumn("t", "id") + " IS NOT NULL",
    ],
  );
  addVisibleRoot(
    ruleColumn("r", "hostId"),
    input.searchVisibleHostIds,
    ruleColumn("r", "hostId"),
    [
      "COALESCE(" + ruleColumn("r", "forwardGroupId") + ", 0) = 0",
      "COALESCE(" + ruleColumn("r", "tunnelId") + ", 0) = 0",
    ],
  );

  return {
    sql: clauses.length > 0 ? "(" + clauses.join(" OR ") + ")" : "1 = 0",
    params,
  };
}

function forwardRuleListFromSql() {
  return [
    "FROM " + quoteIdentifier("forward_rules") + " r",
    "LEFT JOIN " + quoteIdentifier("forward_groups") + " g",
    "  ON " + ruleColumn("g", "id") + " = " + ruleColumn("r", "forwardGroupId"),
    "LEFT JOIN " + quoteIdentifier("tunnels") + " t",
    "  ON " + ruleColumn("t", "id") + " = " + ruleColumn("r", "tunnelId"),
    "LEFT JOIN " + quoteIdentifier("users") + " u",
    "  ON " + ruleColumn("u", "id") + " = " + ruleColumn("r", "userId"),
  ].join("\n");
}

function pushForwardRuleLike(clauses: string[], params: any[], expression: string, pattern: string) {
  clauses.push("LOWER(COALESCE(" + expression + ", '')) LIKE ? ESCAPE '!'");
  params.push(pattern);
}

function normalizeForwardRuleIds(values: unknown[] | undefined) {
  return Array.from(new Set((values || [])
    .map((value) => Math.floor(Number(value)))
    .filter((value) => Number.isInteger(value) && value > 0)));
}

function pushScopedForwardRuleSearch(
  clauses: string[],
  params: any[],
  idExpression: string,
  visibleIds: number[] | undefined,
  scopedClauses: string[],
  scopedParams: any[],
) {
  if (scopedClauses.length === 0) return;
  if (visibleIds === undefined) {
    clauses.push("(" + scopedClauses.join(" OR ") + ")");
    params.push(...scopedParams);
    return;
  }
  const ids = normalizeForwardRuleIds(visibleIds);
  if (ids.length === 0) return;
  const visible = inList(ids);
  clauses.push("(" + idExpression + " IN " + visible.sql + " AND (" + scopedClauses.join(" OR ") + "))");
  params.push(...visible.params, ...scopedParams);
}

function buildForwardRuleSqlFilter(
  input: ForwardRuleListQuery,
  controls: ForwardRuleFilterControls = {},
): ForwardRuleSqlFilter {
  const includeEntryHost = controls.includeEntryHost !== false;
  const includeResource = controls.includeResource !== false;
  const includeSearch = controls.includeSearch !== false;
  const includeCategory = controls.includeCategory !== false;
  const categorySql = forwardRuleListCategorySql();
  const conditions = [
    "COALESCE(" + ruleColumn("r", "pendingDelete") + ", " + boolLiteral(false) + ") = " + boolLiteral(false),
    "COALESCE(" + ruleColumn("r", "forwardGroupRuleId") + ", 0) = 0",
    "NOT EXISTS (SELECT 1 FROM " + quoteIdentifier("forward_group_members") + " linked_member"
      + " WHERE " + ruleColumn("linked_member", "ruleId") + " = " + ruleColumn("r", "id") + ")",
  ];
  const params: any[] = [];

  const ownerUserId = Math.floor(Number(input.ownerUserId || 0));
  if (ownerUserId > 0) {
    conditions.push(ruleColumn("r", "userId") + " = ?");
    params.push(ownerUserId);
  }

  if (input.personalGroupId != null) {
    // A personal filter must never expose another owner's rules, even if an
    // administrator requests all users alongside a guessed group ID.
    const personalOwner = Number(input.personalGroupOwnerId || 0);
    if (personalOwner <= 0) conditions.push("1 = 0");
    else {
      conditions.push(ruleColumn("r", "userId") + " = ?");
      params.push(personalOwner);
      const membership = "SELECT 1 FROM " + quoteIdentifier("rule_group_members") + " pm INNER JOIN " + quoteIdentifier("rule_groups") + " pg ON " + ruleColumn("pg", "id") + " = " + ruleColumn("pm", "groupId") + " AND " + ruleColumn("pg", "userId") + " = " + ruleColumn("pm", "userId") + " WHERE " + ruleColumn("pm", "ruleId") + " = " + ruleColumn("r", "id") + " AND " + ruleColumn("pm", "userId") + " = ?";
      conditions.push((input.personalGroupId === 0 ? "NOT EXISTS (" : "EXISTS (") + membership + (input.personalGroupId === 0 ? ")" : " AND " + ruleColumn("pm", "groupId") + " = ?)") );
      params.push(personalOwner);
      if (input.personalGroupId !== 0) params.push(input.personalGroupId);
    }
  }

  if (input.personalGroupChange) {
    const personalOwner = Number(input.personalGroupOwnerId || 0);
    const groupIds = normalizeForwardRuleIds(input.personalGroupChange.groupIds);
    if (personalOwner <= 0 || !groupIds.length) conditions.push("1 = 0");
    else {
      // Apply eligibility before pagination so sparse memberships do not
      // produce empty pages or inaccurate totals. Scope both sides to self.
      conditions.push(ruleColumn("r", "userId") + " = ?");
      params.push(personalOwner);
      const selected = inList(groupIds);
      const membership = " FROM " + quoteIdentifier("rule_group_members") + " pm INNER JOIN " + quoteIdentifier("rule_groups") + " pg ON " + ruleColumn("pg", "id") + " = " + ruleColumn("pm", "groupId") + " AND " + ruleColumn("pg", "userId") + " = " + ruleColumn("pm", "userId") + " WHERE " + ruleColumn("pm", "ruleId") + " = " + ruleColumn("r", "id") + " AND " + ruleColumn("pm", "userId") + " = ? AND " + ruleColumn("pm", "groupId") + " IN " + selected.sql;
      if (input.personalGroupChange.mode === "remove") {
        conditions.push("EXISTS (SELECT 1" + membership + ")");
        params.push(personalOwner, ...selected.params);
      } else {
        conditions.push("(SELECT COUNT(DISTINCT " + ruleColumn("pm", "groupId") + ")" + membership + ") < ?");
        params.push(personalOwner, ...selected.params, groupIds.length);
      }
    }
  }

  if (includeEntryHost && Number(input.entryHostId || 0) > 0) {
    const entryHostFilter = forwardRuleEntryHostFilter(input, Number(input.entryHostId));
    conditions.push(entryHostFilter.sql);
    params.push(...entryHostFilter.params);
  }

  const resourceId = Math.floor(Number(input.resourceId || 0));
  const resourceType = input.resourceType || null;
  if (includeResource && resourceType) {
    if (!["local", "tunnel", "chain", "group"].includes(resourceType)) {
      conditions.push("1 = 0");
    } else if (resourceId <= 0) {
      // A type-only selection is the first level of the two-level picker.
      conditions.push(categorySql + " = ?");
      params.push(resourceType);
    } else {
      // Keep the resource predicate explicit instead of relying only on the
      // category CASE expression.  This prevents an id collision between a
      // host, tunnel, and forward group from selecting an unrelated rule.
      const resourceColumn = ruleColumn("r", "forwardGroupId");
      if (resourceType === "tunnel") {
        conditions.push(
          "(" + ruleColumn("r", "tunnelId") + " = ? AND "
          + "COALESCE(" + ruleColumn("r", "forwardGroupId") + ", 0) = 0)",
        );
        params.push(resourceId);
      } else {
        const expectedGroupMode = resourceType === "local" ? "port" : resourceType === "chain" ? "chain" : "failover";
        const groupModeColumn = ruleColumn("g", "groupMode");
        const groupModePredicate = expectedGroupMode === "failover"
          // Older rows may have a NULL/legacy groupMode; the application
          // normalizer treats those values as failover groups.
          ? "(" + groupModeColumn + " = 'failover' OR " + groupModeColumn + " IS NULL"
            + " OR " + groupModeColumn + " NOT IN ('port', 'chain', 'entry', 'exit'))"
          : groupModeColumn + " = ?";
        conditions.push(
          "(" + resourceColumn + " = ? AND " + groupModePredicate + ")",
        );
        params.push(resourceId);
        if (expectedGroupMode !== "failover") params.push(expectedGroupMode);
      }
    }
  }
  const tokens = includeSearch
    ? String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  for (const token of tokens) {
    const pattern = "%" + escapeForwardRuleSearchToken(token) + "%";
    const tokenClauses: string[] = [];
    const tokenParams: any[] = [];

    for (const expression of [
      ruleColumn("r", "name"),
      ruleColumn("r", "forwardType"),
      ruleColumn("r", "protocol"),
      ruleColumn("r", "gostMode"),
      ruleColumn("r", "gostRelayHost"),
      ruleColumn("r", "targetIp"),
      ruleColumn("r", "protocolBlockReason"),
      ruleColumn("r", "failoverStrategy"),
      ruleColumn("r", "failoverTargets"),
      ruleColumn("u", "username"),
      ruleColumn("u", "name"),
      ruleColumn("u", "email"),
      ruleColumn("u", "displayRemark"),
    ]) {
      pushForwardRuleLike(tokenClauses, tokenParams, expression, pattern);
    }

    const groupClauses: string[] = [];
    const groupParams: any[] = [];
    for (const expression of [
      ruleColumn("g", "name"),
      ruleColumn("g", "remark"),
      ruleColumn("g", "groupType"),
      ruleColumn("g", "groupMode"),
      ruleColumn("g", "forwardType"),
      ruleColumn("g", "domain"),
      ruleColumn("g", "recordType"),
      ruleColumn("g", "targetIp"),
      ruleColumn("g", "lastDdnsValue"),
      ruleColumn("g", "lastStatus"),
      ruleColumn("g", "lastMessage"),
    ]) {
      pushForwardRuleLike(groupClauses, groupParams, expression, pattern);
    }
    pushScopedForwardRuleSearch(
      tokenClauses,
      tokenParams,
      ruleColumn("g", "id"),
      input.searchVisibleForwardGroupIds,
      groupClauses,
      groupParams,
    );

    const tunnelClauses: string[] = [];
    const tunnelParams: any[] = [];
    for (const expression of [
      ruleColumn("t", "name"),
      ruleColumn("t", "mode"),
      ruleColumn("t", "forwardxVersion"),
      ruleColumn("t", "networkType"),
      ruleColumn("t", "connectHost"),
      ruleColumn("t", "certDomain"),
    ]) {
      pushForwardRuleLike(tunnelClauses, tunnelParams, expression, pattern);
    }
    pushScopedForwardRuleSearch(
      tokenClauses,
      tokenParams,
      ruleColumn("t", "id"),
      input.searchVisibleTunnelIds,
      tunnelClauses,
      tunnelParams,
    );

    const entryGroupClauses: string[] = [];
    const entryGroupParams: any[] = [];
    for (const expression of [
      ruleColumn("entry_group", "name"),
      ruleColumn("entry_group", "remark"),
      ruleColumn("entry_group", "domain"),
    ]) {
      pushForwardRuleLike(entryGroupClauses, entryGroupParams, expression, pattern);
    }
    pushScopedForwardRuleSearch(
      tokenClauses,
      tokenParams,
      ruleColumn("g", "id"),
      input.searchVisibleForwardGroupIds,
      ["EXISTS (SELECT 1 FROM " + quoteIdentifier("forward_groups") + " entry_group"
        + " WHERE " + ruleColumn("entry_group", "id") + " = " + ruleColumn("g", "entryGroupId")
        + " AND (" + entryGroupClauses.join(" OR ") + "))"],
      entryGroupParams,
    );

    const directHostClauses: string[] = [];
    const directHostParams: any[] = [];
    for (const expression of [
      ruleColumn("direct_host", "name"),
      ruleColumn("direct_host", "ip"),
      ruleColumn("direct_host", "ipv4"),
      ruleColumn("direct_host", "ipv6"),
      ruleColumn("direct_host", "entryIp"),
      ruleColumn("direct_host", "tunnelEntryIp"),
    ]) {
      pushForwardRuleLike(directHostClauses, directHostParams, expression, pattern);
    }
    const directHostRouteClauses: string[] = [];
    const directHostRouteParams: any[] = [];
    if (input.searchVisibleHostIds === undefined && input.searchVisibleTunnelIds === undefined) {
      directHostRouteClauses.push(
        ruleColumn("direct_host", "id") + " IN ("
        + ruleColumn("r", "hostId") + ", " + ruleColumn("t", "entryHostId") + ", " + ruleColumn("t", "exitHostId") + ")",
      );
    } else {
      const hostIds = normalizeForwardRuleIds(input.searchVisibleHostIds);
      if (hostIds.length > 0) {
        const visibleHosts = inList(hostIds);
        directHostRouteClauses.push(
          "(" + ruleColumn("g", "id") + " IS NULL AND " + ruleColumn("t", "id") + " IS NULL"
          + " AND " + ruleColumn("r", "hostId") + " IN " + visibleHosts.sql
          + " AND " + ruleColumn("direct_host", "id") + " = " + ruleColumn("r", "hostId") + ")",
        );
        directHostRouteParams.push(...visibleHosts.params);
      }
      const tunnelIds = normalizeForwardRuleIds(input.searchVisibleTunnelIds);
      if (tunnelIds.length > 0) {
        const visibleTunnels = inList(tunnelIds);
        directHostRouteClauses.push(
          "(" + ruleColumn("t", "id") + " IN " + visibleTunnels.sql
          + " AND " + ruleColumn("direct_host", "id") + " IN ("
          + ruleColumn("t", "entryHostId") + ", " + ruleColumn("t", "exitHostId") + "))",
        );
        directHostRouteParams.push(...visibleTunnels.params);
      }
    }
    if (directHostRouteClauses.length > 0) {
      tokenClauses.push(
        "EXISTS (SELECT 1 FROM " + quoteIdentifier("hosts") + " direct_host"
        + " WHERE (" + directHostRouteClauses.join(" OR ") + ")"
        + " AND (" + directHostClauses.join(" OR ") + "))",
      );
      tokenParams.push(...directHostRouteParams, ...directHostParams);
    }

    const memberClauses: string[] = [];
    const memberParams: any[] = [];
    for (const expression of [
      ruleColumn("group_member", "connectHost"),
      ruleColumn("member_host", "name"),
      ruleColumn("member_host", "ip"),
      ruleColumn("member_host", "ipv4"),
      ruleColumn("member_host", "ipv6"),
      ruleColumn("member_tunnel", "name"),
      ruleColumn("member_tunnel", "mode"),
      ruleColumn("member_tunnel", "connectHost"),
      ruleColumn("member_entry_host", "name"),
      ruleColumn("member_entry_host", "ip"),
      ruleColumn("member_exit_host", "name"),
      ruleColumn("member_exit_host", "ip"),
    ]) {
      pushForwardRuleLike(memberClauses, memberParams, expression, pattern);
    }
    pushScopedForwardRuleSearch(
      tokenClauses,
      tokenParams,
      ruleColumn("g", "id"),
      input.searchVisibleForwardGroupIds,
      ["EXISTS (SELECT 1 FROM " + quoteIdentifier("forward_group_members") + " group_member"
        + " LEFT JOIN " + quoteIdentifier("hosts") + " member_host"
        + " ON " + ruleColumn("member_host", "id") + " = " + ruleColumn("group_member", "hostId")
        + " LEFT JOIN " + quoteIdentifier("tunnels") + " member_tunnel"
        + " ON " + ruleColumn("member_tunnel", "id") + " = " + ruleColumn("group_member", "tunnelId")
        + " LEFT JOIN " + quoteIdentifier("hosts") + " member_entry_host"
        + " ON " + ruleColumn("member_entry_host", "id") + " = " + ruleColumn("member_tunnel", "entryHostId")
        + " LEFT JOIN " + quoteIdentifier("hosts") + " member_exit_host"
        + " ON " + ruleColumn("member_exit_host", "id") + " = " + ruleColumn("member_tunnel", "exitHostId")
        + " WHERE " + ruleColumn("group_member", "groupId") + " = " + ruleColumn("g", "id")
        + " AND (" + memberClauses.join(" OR ") + "))"],
      memberParams,
    );

    const numeric = /^\d+$/.test(token) ? Number(token) : 0;
    if (Number.isSafeInteger(numeric) && numeric > 0) {
      for (const expression of [
        ruleColumn("r", "id"),
        ruleColumn("r", "hostId"),
        ruleColumn("r", "userId"),
        ruleColumn("r", "sourcePort"),
        ruleColumn("r", "targetPort"),
        ruleColumn("r", "gostRelayPort"),
        ruleColumn("r", "tunnelId"),
        ruleColumn("r", "forwardGroupId"),
      ]) {
        tokenClauses.push(expression + " = ?");
        tokenParams.push(numeric);
      }
      pushScopedForwardRuleSearch(
        tokenClauses,
        tokenParams,
        ruleColumn("g", "id"),
        input.searchVisibleForwardGroupIds,
        [
          ruleColumn("g", "id") + " = ?",
          ruleColumn("g", "sourcePort") + " = ?",
          ruleColumn("g", "targetPort") + " = ?",
        ],
        [numeric, numeric, numeric],
      );
      pushScopedForwardRuleSearch(
        tokenClauses,
        tokenParams,
        ruleColumn("t", "id"),
        input.searchVisibleTunnelIds,
        [
          ruleColumn("t", "id") + " = ?",
          ruleColumn("t", "listenPort") + " = ?",
          ruleColumn("t", "mimicPort") + " = ?",
        ],
        [numeric, numeric, numeric],
      );
    }

    const categoryLabels: Array<[Exclude<ForwardRuleListCategory, "all">, string]> = [
      ["local", "端口转发 本地转发 local port"],
      ["tunnel", "隧道转发 tunnel"],
      ["chain", "转发链 端口转发链 chain"],
      ["group", "转发组 group"],
    ];
    for (const [category, labels] of categoryLabels) {
      if (!labels.toLowerCase().includes(token)) continue;
      tokenClauses.push(categorySql + " = ?");
      tokenParams.push(category);
    }

    conditions.push("(" + tokenClauses.join(" OR ") + ")");
    params.push(...tokenParams);
  }

  if (includeCategory && input.category !== "all") {
    conditions.push(categorySql + " = ?");
    params.push(input.category);
  }

  return {
    fromSql: forwardRuleListFromSql(),
    whereSql: conditions.join("\n  AND "),
    params,
    categorySql,
  };
}

export async function getForwardRulesByIds(ruleIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set(ruleIds
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)));
  const rows: any[] = [];
  for (let index = 0; index < ids.length; index += 400) {
    rows.push(...await db.select().from(forwardRules).where(inArray(forwardRules.id, ids.slice(index, index + 400))));
  }
  return rows;
}

export async function getForwardRuleTrafficContextsByIds(ruleIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set(ruleIds
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];

  const rows: any[] = [];
  for (let index = 0; index < ids.length; index += 400) {
    rows.push(...await db
      .select({
        id: forwardRules.id,
        hostId: forwardRules.hostId,
        name: forwardRules.name,
        sourcePort: forwardRules.sourcePort,
        tunnelId: forwardRules.tunnelId,
        forwardGroupId: forwardRules.forwardGroupId,
        forwardGroupRuleId: forwardRules.forwardGroupRuleId,
        forwardGroupMemberId: forwardRules.forwardGroupMemberId,
        userId: forwardRules.userId,
        isEnabled: forwardRules.isEnabled,
        isRunning: forwardRules.isRunning,
        pendingDelete: forwardRules.pendingDelete,
        trafficLimit: forwardRules.trafficLimit,
        quotaUsedIn: forwardRules.quotaUsedIn,
        adminManaged: forwardRules.adminManaged,
        rateLimitMbps: forwardRules.rateLimitMbps,
        maxConnections: forwardRules.maxConnections,
        maxIPs: forwardRules.maxIPs,
        expiresAt: forwardRules.expiresAt,
        ruleLimitReason: forwardRules.ruleLimitReason,
        trafficTunnelId: tunnels.id,
        trafficTunnelEntryHostId: tunnels.entryHostId,
        trafficTunnelEntryGroupId: tunnels.entryGroupId,
        trafficTunnelExitHostId: tunnels.exitHostId,
        trafficTunnelMode: tunnels.mode,
        trafficTunnelMultiplier: tunnels.trafficMultiplier,
        trafficTunnelLoadBalanceEnabled: tunnels.loadBalanceEnabled,
        trafficTunnelLoadBalanceStrategy: tunnels.loadBalanceStrategy,
        trafficGroupId: forwardGroups.id,
        trafficGroupMode: forwardGroups.groupMode,
        trafficGroupMultiplier: forwardGroups.trafficMultiplier,
      })
      .from(forwardRules)
      .leftJoin(tunnels, eq(tunnels.id, forwardRules.tunnelId))
      .leftJoin(forwardGroups, eq(forwardGroups.id, forwardRules.forwardGroupId))
      .where(inArray(forwardRules.id, ids.slice(index, index + 400))));
  }

  const groupIds = Array.from(new Set(rows
    .map((row) => Number(row.trafficGroupId || 0))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const parentRuleIds = Array.from(new Set(rows
    .map((row) => Number(row.forwardGroupRuleId || 0))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const parentByRuleId = new Map<number, { userId: number; groupId: number; isTemplate: boolean; name: string; sourcePort: number }>();
  for (let index = 0; index < parentRuleIds.length; index += 400) {
    const parents = await db
      .select({
        id: forwardRules.id,
        userId: forwardRules.userId,
        name: forwardRules.name,
        sourcePort: forwardRules.sourcePort,
        groupId: forwardRules.forwardGroupId,
        isTemplate: forwardRules.isForwardGroupTemplate,
      })
      .from(forwardRules)
      .where(inArray(forwardRules.id, parentRuleIds.slice(index, index + 400)));
    for (const parent of parents as any[]) {
      parentByRuleId.set(Number(parent.id), {
        userId: Number(parent.userId),
        name: String(parent.name || ""),
        sourcePort: Number(parent.sourcePort),
        groupId: Number(parent.groupId || 0),
        isTemplate: parent.isTemplate === true || parent.isTemplate === 1 || parent.isTemplate === "1",
      });
    }
  }
  const membersByGroupId = new Map<number, any[]>();
  for (let index = 0; index < groupIds.length; index += 400) {
    const members = await db
      .select({
        id: forwardGroupMembers.id,
        groupId: forwardGroupMembers.groupId,
        hostId: forwardGroupMembers.hostId,
        isChainExit: forwardGroupMembers.isChainExit,
        isEnabled: forwardGroupMembers.isEnabled,
        priority: forwardGroupMembers.priority,
      })
      .from(forwardGroupMembers)
      .where(and(
        inArray(forwardGroupMembers.groupId, groupIds.slice(index, index + 400)),
        eq(forwardGroupMembers.isEnabled, true),
      ));
    for (const member of members as any[]) {
      const groupId = Number(member.groupId || 0);
      const groupMembers = membersByGroupId.get(groupId) || [];
      groupMembers.push(member);
      membersByGroupId.set(groupId, groupMembers);
    }
  }
  for (const members of membersByGroupId.values()) {
    members.sort((a, b) => Number(a.priority) - Number(b.priority));
  }

  return rows.map((row) => {
    const parent = parentByRuleId.get(Number(row.forwardGroupRuleId || 0));
    const inheritedUserId = parent?.isTemplate
      && parent.groupId > 0
      && parent.groupId === Number(row.forwardGroupId || 0)
      ? parent.userId
      : Number(row.userId);
    return {
      logicalRuleName: parent?.isTemplate && parent.groupId > 0 && parent.groupId === Number(row.forwardGroupId || 0)
        ? parent.name : row.name,
      rule: {
        id: row.id,
        name: row.name,
        sourcePort: row.sourcePort,
        quotaSourcePort: parent?.isTemplate && parent.groupId > 0 && parent.groupId === Number(row.forwardGroupId || 0)
          ? parent.sourcePort : row.sourcePort,
        hostId: row.hostId,
        tunnelId: row.tunnelId,
        forwardGroupId: row.forwardGroupId,
        forwardGroupRuleId: row.forwardGroupRuleId,
        forwardGroupMemberId: row.forwardGroupMemberId,
        // Managed group children inherit ownership from the visible template.
        // Older restores and preserved runtimes can retain a stale child userId.
        userId: inheritedUserId,
        isEnabled: row.isEnabled,
        isRunning: row.isRunning,
        pendingDelete: row.pendingDelete,
        trafficLimit: row.trafficLimit,
        quotaUsedIn: row.quotaUsedIn,
        adminManaged: row.adminManaged,
        rateLimitMbps: row.rateLimitMbps,
        maxConnections: row.maxConnections,
        maxIPs: row.maxIPs,
        expiresAt: row.expiresAt,
        ruleLimitReason: row.ruleLimitReason,
      },
      tunnel: Number(row.trafficTunnelId || 0) > 0 ? {
        id: row.trafficTunnelId,
        entryHostId: row.trafficTunnelEntryHostId,
        entryGroupId: row.trafficTunnelEntryGroupId,
        exitHostId: row.trafficTunnelExitHostId,
        mode: row.trafficTunnelMode,
        trafficMultiplier: row.trafficTunnelMultiplier,
        loadBalanceEnabled: row.trafficTunnelLoadBalanceEnabled,
        loadBalanceStrategy: row.trafficTunnelLoadBalanceStrategy,
      } : null,
      group: Number(row.trafficGroupId || 0) > 0 ? {
        id: row.trafficGroupId,
        groupMode: row.trafficGroupMode,
        trafficMultiplier: row.trafficGroupMultiplier,
        members: membersByGroupId.get(Number(row.trafficGroupId)) || [],
      } : null,
    };
  });
}

async function hydrateForwardRuleListIds(ids: number[]) {
  if (ids.length === 0) return [];
  const rows = await getForwardRulesByIds(ids);
  const byId = new Map((rows as any[]).map((row: any) => [Number(row.id), row]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

function emptyForwardRuleCategoryCounts() {
  return { all: 0, local: 0, tunnel: 0, chain: 0, group: 0 };
}

export async function getForwardRulesPage(input: ForwardRuleListQuery) {
  const db = await getDb();
  if (!db) {
    return {
      ...pageResult([], 0, input),
      scopeTotalItems: 0,
      activeItems: 0,
      categoryCounts: emptyForwardRuleCategoryCounts(),
    };
  }
  const scopeFilter = buildForwardRuleSqlFilter(input, {
    includeEntryHost: false,
    includeSearch: false,
    includeCategory: false,
  });
  // Tab badges describe the full owner/search scope, not the currently
  // selected route. The two-level picker also applies a category predicate
  // through resourceType, so excluding only input.category is insufficient.
  const categoryFilter = buildForwardRuleSqlFilter(input, { includeCategory: false, includeResource: false });
  const filtered = buildForwardRuleSqlFilter(input);
  const [scopeRows, totalRows, categoryRows] = await Promise.all([
    queryRaw<{ totalItems: number }>(
      "SELECT COUNT(*) AS " + quoteIdentifier("totalItems") + "\n"
        + scopeFilter.fromSql + "\nWHERE " + scopeFilter.whereSql,
      scopeFilter.params,
    ),
    queryRaw<{ totalItems: number; activeItems: number }>(
      "SELECT COUNT(*) AS " + quoteIdentifier("totalItems")
        + ", COALESCE(SUM(CASE WHEN " + ruleColumn("r", "isEnabled") + " = " + boolLiteral(true)
        + " THEN 1 ELSE 0 END), 0) AS " + quoteIdentifier("activeItems") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql,
      filtered.params,
    ),
    queryRaw<{ category: string; count: number }>(
      "SELECT " + categoryFilter.categorySql + " AS " + quoteIdentifier("category")
        + ", COUNT(*) AS " + quoteIdentifier("count") + "\n"
        + categoryFilter.fromSql + "\nWHERE " + categoryFilter.whereSql
        + "\nGROUP BY " + categoryFilter.categorySql,
      categoryFilter.params,
    ),
  ]);
  const totalItems = Number(totalRows[0]?.totalItems || 0);
  const activeItems = Number(totalRows[0]?.activeItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  const categoryOrder = input.category === "all" ? filtered.categorySql + " ASC, " : "";
  const idRows = totalItems > 0
    ? await queryRaw<{ id: number }>(
      "SELECT " + ruleColumn("r", "id") + " AS " + quoteIdentifier("id") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql
        + "\nORDER BY " + categoryOrder + ruleColumn("r", "sortOrder") + " ASC, "
        + ruleColumn("r", "createdAt") + " DESC, " + ruleColumn("r", "id") + " DESC"
        + "\nLIMIT ? OFFSET ?",
      [...filtered.params, window.pageSize, window.offset],
    )
    : [];
  const ids = idRows.map((row) => Number(row.id)).filter((id) => id > 0);
  const items = await hydrateForwardRuleListIds(ids);
  const categoryCounts = emptyForwardRuleCategoryCounts();
  for (const row of categoryRows) {
    const category = String(row.category || "") as Exclude<ForwardRuleListCategory, "all">;
    if (!(category in categoryCounts)) continue;
    categoryCounts[category] = Number(row.count || 0);
  }
  categoryCounts.all = categoryCounts.local + categoryCounts.tunnel + categoryCounts.chain + categoryCounts.group;
  return {
    ...pageResult(items, totalItems, window),
    scopeTotalItems: Number(scopeRows[0]?.totalItems || 0),
    activeItems,
    categoryCounts,
  };
}

export async function getForwardRuleMapBatch(
  input: ForwardRuleListQuery,
  cursor: number,
  limit: number,
) {
  const filtered = buildForwardRuleSqlFilter(input);
  const normalizedCursor = Math.max(0, Math.floor(Number(cursor) || 0));
  const normalizedLimit = Math.min(250, Math.max(1, Math.floor(Number(limit) || 100)));
  const [totalRows, idRows] = await Promise.all([
    queryRaw<{ totalItems: number }>(
      "SELECT COUNT(*) AS " + quoteIdentifier("totalItems") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql,
      filtered.params,
    ),
    queryRaw<{ id: number }>(
      "SELECT " + ruleColumn("r", "id") + " AS " + quoteIdentifier("id") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql
        + "\nORDER BY " + (input.category === "all" ? filtered.categorySql + " ASC, " : "")
        + ruleColumn("r", "sortOrder") + " ASC, " + ruleColumn("r", "createdAt") + " DESC, "
        + ruleColumn("r", "id") + " DESC\nLIMIT ? OFFSET ?",
      [...filtered.params, normalizedLimit, normalizedCursor],
    ),
  ]);
  const totalItems = Number(totalRows[0]?.totalItems || 0);
  const ids = normalizedCursor < totalItems
    ? idRows.map((row) => Number(row.id)).filter((id) => id > 0)
    : [];
  const items = await hydrateForwardRuleListIds(ids);
  return {
    items,
    totalItems,
    nextCursor: idRows.length > 0 && normalizedCursor + idRows.length < totalItems
      ? normalizedCursor + idRows.length
      : undefined,
  };
}

export async function getForwardRuleSummarySelection(input: ForwardRuleListQuery) {
  const filtered = buildForwardRuleSqlFilter(input);
  const [summaryRows, idRows] = await Promise.all([
    queryRaw<{ totalItems: number; activeItems: number }>(
      "SELECT COUNT(*) AS " + quoteIdentifier("totalItems")
        + ", COALESCE(SUM(CASE WHEN " + ruleColumn("r", "isEnabled") + " = " + boolLiteral(true)
        + " THEN 1 ELSE 0 END), 0) AS " + quoteIdentifier("activeItems") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql,
      filtered.params,
    ),
    queryRaw<{ id: number }>(
      "SELECT " + ruleColumn("r", "id") + " AS " + quoteIdentifier("id") + "\n"
        + filtered.fromSql + "\nWHERE " + filtered.whereSql,
      filtered.params,
    ),
  ]);
  return {
    totalItems: Number(summaryRows[0]?.totalItems || 0),
    activeItems: Number(summaryRows[0]?.activeItems || 0),
    ruleIds: idRows.map((row) => Number(row.id)).filter((id) => id > 0),
  };
}

export async function getForwardRulesForUserSync(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(sql`${forwardRules.sortOrder} ASC`, desc(forwardRules.createdAt), desc(forwardRules.id));
}

export async function getForwardRulesForAgent(hostId?: number) {
  const db = await getDb();
  if (!db) return [];
  const conds: any[] = [
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`(COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)} OR ${forwardRules.isRunning} = ${sqlBool(true)})`,
  ];
  if (hostId) {
    conds.push(sql`(
      ${forwardRules.hostId} = ${hostId}
      OR ${forwardRules.tunnelId} IN (
        SELECT ${tunnels.id}
        FROM ${tunnels}
        WHERE ${tunnels.entryGroupId} IN (
          SELECT ${forwardGroups.id}
          FROM ${forwardGroups}
          INNER JOIN ${forwardGroupMembers} ON ${forwardGroupMembers.groupId} = ${forwardGroups.id}
          WHERE ${forwardGroups.groupMode} = 'entry'
            AND ${forwardGroups.isEnabled} = ${sqlBool(true)}
            AND ${forwardGroupMembers.memberType} = 'host'
            AND ${forwardGroupMembers.hostId} = ${hostId}
            AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}
        )
      )
    )`);
    return db.select().from(forwardRules).where(and(...conds)).orderBy(desc(forwardRules.createdAt));
  }
  return db.select().from(forwardRules).where(and(...conds)).orderBy(desc(forwardRules.createdAt));
}

export async function getForwardRulesForAgentScope(hostId: number, tunnelIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set(tunnelIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  const scope = ids.length > 0
    ? sql`(${forwardRules.hostId} = ${hostId} OR ${forwardRules.tunnelId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))`
    : eq(forwardRules.hostId, hostId);
  return db.select().from(forwardRules).where(and(
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`(COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)} OR ${forwardRules.isRunning} = ${sqlBool(true)})`,
    scope,
  )).orderBy(desc(forwardRules.createdAt));
}

export async function repairConflictingProtocolPortRules() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(forwardRules).where(and(
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    eq(forwardRules.isEnabled, true),
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(forwardRules.hostId, forwardRules.sourcePort, forwardRules.id);
  const byPort = new Map<string, any[]>();
  for (const row of rows as any[]) {
    const key = `${Number(row.hostId)}:${Number(row.sourcePort)}`;
    const items = byPort.get(key) || [];
    items.push(row);
    byPort.set(key, items);
  }
  const repaired: Array<{ keptRuleId: number; disabledRuleId: number; hostId: number; sourcePort: number }> = [];
  for (const items of byPort.values()) {
    if (items.length <= 1) continue;
    const [kept, ...duplicates] = items.sort((left, right) => Number(left.id) - Number(right.id));
    for (const duplicate of duplicates) {
      await db.update(forwardRules).set({
        isEnabled: false,
        isRunning: false,
        protocolBlockReason: `同一主机端口只能由一条规则管理；与规则 #${kept.id} 冲突，请合并为 TCP + UDP 后重新启用`,
        updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, Number(duplicate.id)));
      repaired.push({
        keptRuleId: Number(kept.id),
        disabledRuleId: Number(duplicate.id),
        hostId: Number(duplicate.hostId),
        sourcePort: Number(duplicate.sourcePort),
      });
    }
  }
  return repaired;
}

export async function getForwardRuleById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(forwardRules).where(eq(forwardRules.id, id)).limit(1);
  return r[0];
}

export async function getForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRules).where(eq(forwardRules.tunnelId, tunnelId)).orderBy(desc(forwardRules.createdAt));
}

export async function getForwardGroupTemplateRules(groupId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(forwardRules)
    .where(and(
      eq(forwardRules.forwardGroupId, groupId),
      sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(true)}`,
      sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    ))
    .orderBy(desc(forwardRules.createdAt));
}

export async function getForwardGroupChildRules(groupId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(forwardRules)
    .where(and(
      eq(forwardRules.forwardGroupId, groupId),
      sql`${forwardRules.forwardGroupRuleId} IS NOT NULL`,
    ))
    .orderBy(desc(forwardRules.createdAt));
}

/** Snapshot only the listening exit ports, once per chain and heartbeat. */
export async function chainExitListenersByTemplate(groupId: number, memberIds: number[]) {
  const db = await getDb();
  const listeners = new Map<number, any[]>();
  if (!db || !memberIds.length) return listeners;
  const rows = await db.select({
    forwardGroupRuleId: forwardRules.forwardGroupRuleId,
    forwardGroupMemberId: forwardRules.forwardGroupMemberId,
    hostId: forwardRules.hostId,
    sourcePort: forwardRules.sourcePort,
  }).from(forwardRules).where(and(
    eq(forwardRules.forwardGroupId, groupId),
    inArray(forwardRules.forwardGroupMemberId, memberIds),
    eq(forwardRules.isEnabled, true), eq(forwardRules.isRunning, true), eq(forwardRules.pendingDelete, false),
  ));
  for (const row of rows) {
    const id = Number(row.forwardGroupRuleId);
    const targets = listeners.get(id) || [];
    targets.push(row);
    listeners.set(id, targets);
  }
  return listeners;
}

export async function getForwardGroupChildRulesForTemplate(templateRuleId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(forwardRules)
    .where(eq(forwardRules.forwardGroupRuleId, templateRuleId))
    .orderBy(desc(forwardRules.createdAt));
}

export async function getForwardGroupChildRulesForMember(memberId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(forwardRules)
    .where(and(
      eq(forwardRules.forwardGroupMemberId, memberId),
      sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    ))
    .orderBy(desc(forwardRules.createdAt));
}

const FORWARD_RULE_PORT_FIELDS = ["sourcePort", "targetPort", "gostRelayPort", "tunnelExitPort", "udpOverTcpPort"] as const;

/** SQLite keeps 80.5 in an INTEGER column as REAL, and a Go Agent that meets a
 * fractional port rejects the whole desired state of its host. Every writer
 * (panel, Telegram bot, AI tools, imports) passes through this guard. */
export function assertIntegerForwardRulePorts(data: Record<string, unknown>) {
  for (const field of FORWARD_RULE_PORT_FIELDS) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`端口必须是 0-65535 之间的整数：${field}`);
  }
}

async function assertTargetAllowed(rule: Partial<InsertForwardRule>) {
  if (blockedTargetMatcher(await getSetting("blockedForwardTargets"))(rule)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "转发目标或备用目标已被管理员限制" });
  }
}

export async function createForwardRule(rule: InsertForwardRule & { personalGroupIds?: number[] }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const payload = { ...(rule as any) };
  assertIntegerForwardRulePorts(payload);
  await assertTargetAllowed(payload);
  const personalGroupIds = payload.personalGroupIds;
  delete payload.personalGroupIds;
  if (payload.sortOrder === undefined && !payload.forwardGroupRuleId && !payload.forwardGroupMemberId) {
    payload.sortOrder = await nextForwardRuleSortOrder(Number(payload.userId || 0), await forwardRuleCategoryForPayload(payload));
  }
  const insert = async () => {
    // Serialize rule creation with account deletion so a request already in flight cannot leave an orphan.
    const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
    const [owner] = await queryRaw(`SELECT ${quoteIdentifier("id")} FROM ${quoteIdentifier("users")} WHERE ${quoteIdentifier("id")} = ?${lock}`, [payload.userId]);
    if (!owner) throw new Error("用户不存在");
    await assertRuleStock(payload);
    return insertAndGetId("forward_rules", payload);
  };
  const id = personalGroupIds !== undefined && !payload.forwardGroupRuleId && !payload.forwardGroupMemberId
    ? await withPersonalRuleGroupLock(Number(payload.userId), () => withDatabaseTransaction(async () => {
      const id = await insert();
      await replacePersonalRuleGroups(Number(payload.userId), id, personalGroupIds);
      return id;
    }))
    : await withDatabaseTransaction(insert);
  const created = await getForwardRuleById(id).catch(() => undefined);
  await invalidateRuleDashboardSummaries(created);
  await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((created as any)?.hostId || 0), action: "create", after: created });
  return id;
}

export async function reorderForwardRules(category: ForwardRuleSortCategory, ids: number[], userId?: number, startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const orderedIds = ids.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const idList = inList(orderedIds);
  const q = quoteIdentifier;
  const params: any[] = [...idList.params, boolValue(false)];
  let userWhere = "";
  if (userId) {
    userWhere = ` AND r.${q("userId")} = ?`;
    params.push(userId);
  }
  const rows = await queryRaw<any>(
    `SELECT
        r.${q("id")} AS ${q("id")},
        r.${q("userId")} AS ${q("userId")},
        r.${q("tunnelId")} AS ${q("tunnelId")},
        r.${q("forwardGroupId")} AS ${q("forwardGroupId")},
        g.${q("groupMode")} AS ${q("groupMode")}
       FROM ${q("forward_rules")} r
       LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
      WHERE r.${q("id")} IN ${idList.sql}
        AND r.${q("pendingDelete")} = ?
        AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("id")} NOT IN (
          SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL
        )
        ${userWhere}`,
    params,
  );
  if (rows.length !== orderedIds.length) throw new Error("排序中包含不存在或无权访问的规则");
  if (rows.some((row: any) => forwardRuleCategoryFromRow(row) !== category)) throw new Error("排序规则类型不一致");
  const normalizedStartIndex = Math.max(0, Math.floor(Number(startIndex) || 0));
  for (const [index, id] of orderedIds.entries()) {
    await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [normalizedStartIndex + index, id]);
  }
}

export async function updateForwardRule(id: number, input: Partial<InsertForwardRule> & { personalGroupIds?: number[] }) {
  const db = await getDb();
  if (!db) return;
  const { personalGroupIds, ...data } = input;
  assertIntegerForwardRulePorts(data as Record<string, unknown>);
  const audit = shouldAuditConfigPatch(data as any);
  const before = audit ? await getForwardRuleById(id).catch(() => undefined) : undefined;
  if (data.targetIp !== undefined || data.targetPort !== undefined || data.failoverTargets !== undefined || data.failoverEnabled === true) {
    await assertTargetAllowed({ ...(before ?? await getForwardRuleById(id)), ...data });
  }
  const save = async () => (await getDb())!.update(forwardRules).set({ ...data, updatedAt: nowDate() }).where(eq(forwardRules.id, id));
  const stockKeys = ["userId", "hostId", "tunnelId", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "pendingDelete"] as const;
  const changesStock = stockKeys.some((key) => Object.hasOwn(data, key));
  const write = async () => changesStock ? withDatabaseTransaction(async () => {
    const expected = await getForwardRuleById(id);
    if (!expected) return;
    // Acquire product locks before rule locks, consistently with creates.
    await assertRuleStock({ ...expected, ...data }, expected);
    const q = quoteIdentifier;
    const [current] = await queryRaw<any>(`SELECT * FROM ${q("forward_rules")} WHERE ${q("id")} = ?${getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE"}`, [id]);
    // A stale MySQL snapshot must not turn a concurrent resource move into
    // an unchecked overwrite. No writes have happened yet; safely retry.
    if (!current || stockKeys.some(key => Number(current[key] || 0) !== Number((expected as any)[key] || 0))) throw new Error("规则已变更，请刷新后重试");
    return save();
  }) : save();
  if (personalGroupIds !== undefined) {
    const owner = before || await getForwardRuleById(id);
    if (!owner) throw new Error("规则不存在");
    await withPersonalRuleGroupLock(Number(owner.userId), () => withDatabaseTransaction(async () => {
      await write();
      await replacePersonalRuleGroups(Number(owner.userId), id, personalGroupIds);
    }));
  } else await write();
  if (audit && before) {
    const after = await getForwardRuleById(id).catch(() => undefined);
    await invalidateRuleDashboardSummaries(before);
    await invalidateRuleDashboardSummaries(after);
    await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((after as any)?.hostId || (before as any)?.hostId || 0), action: "update", before, after });
  }
}

export async function resetForwardRulesForUserSync(userId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({
    isRunning: false,
    updatedAt: nowDate(),
  }).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
    eq(forwardRules.isForwardGroupTemplate, false),
  ));
}

export async function deleteForwardRule(id: number) {
  const db = await getDb();
  if (!db) return;
  const before = await getForwardRuleById(id).catch(() => undefined);
  await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
  await db.update(forwardRules).set({
    isEnabled: false,
    isRunning: false,
    pendingDelete: true,
    updatedAt: nowDate(),
  }).where(eq(forwardRules.id, id));
  await invalidateRuleDashboardSummaries(before);
  if (before) await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((before as any).hostId || 0), action: "delete", before });
}

export async function markForwardRulePendingDelete(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
  await db.update(forwardRules).set({
    isEnabled: false,
    // Templates never own an Agent listener and cannot acknowledge removal.
    isRunning: sql`CASE WHEN COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(true)} THEN ${sqlBool(false)} ELSE ${sqlBool(true)} END`,
    pendingDelete: true,
    runtimeDiagnostic: null,
    updatedAt: nowDate(),
  }).where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, false)));
}

/** Repair historical template tombstones without releasing real Agent cleanup. */
export async function settlePendingForwardGroupTemplates(hostId?: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(and(
    eq(forwardRules.isForwardGroupTemplate, true),
    eq(forwardRules.pendingDelete, true),
    eq(forwardRules.isRunning, true),
    ...(hostId ? [eq(forwardRules.hostId, hostId)] : []),
  ));
}

export async function finalizeForwardRuleDelete(id: number) {
  return withDatabaseTransaction(() => finalizeForwardRuleDeleteInTransaction(id));
}

export function ruleRemovalConfirmedHosts(diagnostic: string | null | undefined): number[] {
  if (!diagnostic) return [];
  try {
    const hosts = JSON.parse(diagnostic)?.removedFromHosts;
    return Array.isArray(hosts) ? hosts.filter(Number.isSafeInteger) : [];
  } catch {
    return [];
  }
}

// A tunnel can listen on several entry hosts. Keep partial acknowledgements
// on the pending row so panel restarts and concurrent reports are safe.
export async function acknowledgeRuleRemoval(id: number, hostId: number, entryHostIds: number[]) {
  if (!entryHostIds.includes(hostId)) return;
  if (entryHostIds.length === 1) return finalizeForwardRuleDelete(id);
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    if (getDatabaseKind() !== "sqlite") {
      await queryRaw(`SELECT ${quoteIdentifier("id")} FROM ${quoteIdentifier("forward_rules")} WHERE ${quoteIdentifier("id")} = ? FOR UPDATE`, [id]);
    }
    const rule = await getForwardRuleById(id);
    if (!rule?.pendingDelete) return;
    const confirmed = new Set(ruleRemovalConfirmedHosts(rule.runtimeDiagnostic));
    confirmed.add(hostId);
    if (entryHostIds.every(entry => confirmed.has(entry))) {
      await finalizeForwardRuleDeleteInTransaction(id);
      return;
    }
    await db.update(forwardRules).set({
      runtimeDiagnostic: JSON.stringify({ removedFromHosts: [...confirmed] }),
    }).where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, true)));
  });
}

async function finalizeForwardRuleDeleteInTransaction(id: number) {
  const db = await getDb();
  if (!db) return;
  const before = await getForwardRuleById(id);
  if (!before?.pendingDelete) return;
  // Serialize membership cleanup with personal-group writes, including when
  // the owner has already been removed. SQLite's transaction is exclusive.
  if (getDatabaseKind() !== "sqlite") await queryRaw(`SELECT ${quoteIdentifier("id")} FROM ${quoteIdentifier("users")} WHERE ${quoteIdentifier("id")} = ? FOR UPDATE`, [before.userId]);
  // A removed parallel entry still owns historical counters. Keep its disabled
  // tombstone as an accounting link until the logical rule is removed; it has
  // no live listener and must never be re-applied or reserve a port.
  const retained = await queryRaw<{ id: number }>(`SELECT child.${quoteIdentifier("id")} AS ${quoteIdentifier("id")}
    FROM ${quoteIdentifier("forward_rules")} child
    JOIN ${quoteIdentifier("forward_rules")} parent ON parent.${quoteIdentifier("id")} = child.${quoteIdentifier("forwardGroupRuleId")}
    JOIN ${quoteIdentifier("forward_groups")} g ON g.${quoteIdentifier("id")} = child.${quoteIdentifier("forwardGroupId")}
    WHERE child.${quoteIdentifier("id")} = ? AND parent.${quoteIdentifier("pendingDelete")} = ${boolLiteral(false)}
      AND parent.${quoteIdentifier("isForwardGroupTemplate")} = ${boolLiteral(true)}
      AND parent.${quoteIdentifier("forwardGroupId")} = g.${quoteIdentifier("id")}
      AND g.${quoteIdentifier("groupMode")} = 'port' LIMIT 1`, [id]);
  if (retained.length) return;
  await db.delete(ruleGroupMembers).where(eq(ruleGroupMembers.ruleId, id));
  await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
  await executeRaw(`DELETE FROM ${quoteIdentifier("resource_traffic_baselines")} WHERE ${quoteIdentifier("ruleId")} = ?`, [id]);
  await db.update(forwardGroupMembers).set({
    ruleId: null,
    updatedAt: nowDate(),
  } as any).where(eq(forwardGroupMembers.ruleId, id));
  await db.delete(forwardRules).where(and(
    eq(forwardRules.id, id),
    eq(forwardRules.pendingDelete, true),
  ));
}

export async function purgeSettledPendingForwardRuleDeletes() {
  const db = await getDb();
  if (!db) return 0;
  await settlePendingForwardGroupTemplates();
  const rows = await db
    .select({ id: forwardRules.id })
    .from(forwardRules)
    .where(and(
      eq(forwardRules.pendingDelete, true),
      eq(forwardRules.isRunning, false),
      sql.raw(`NOT EXISTS (SELECT 1 FROM ${quoteIdentifier("forward_rules")} parent
        JOIN ${quoteIdentifier("forward_groups")} g ON g.${quoteIdentifier("id")} = parent.${quoteIdentifier("forwardGroupId")}
        WHERE parent.${quoteIdentifier("id")} = ${quoteIdentifier("forward_rules")}.${quoteIdentifier("forwardGroupRuleId")}
          AND parent.${quoteIdentifier("pendingDelete")} = ${boolLiteral(false)}
          AND parent.${quoteIdentifier("isForwardGroupTemplate")} = ${boolLiteral(true)}
          AND g.${quoteIdentifier("id")} = ${quoteIdentifier("forward_rules")}.${quoteIdentifier("forwardGroupId")}
          AND g.${quoteIdentifier("groupMode")} = 'port')`),
    ));
  let count = 0;
  for (const row of rows as any[]) {
    const id = Number(row?.id || 0);
    if (id <= 0) continue;
    await finalizeForwardRuleDelete(id);
    count += 1;
  }
  return count;
}

export async function markOrphanedForwardGroupTemplatesPendingDelete(hostId?: number) {
  const db = await getDb();
  if (!db) return 0;
  const conds: any[] = [
    eq(forwardRules.isForwardGroupTemplate, true),
    eq(forwardRules.pendingDelete, false),
    sql`(${forwardRules.forwardGroupId} IS NULL OR NOT EXISTS (
      SELECT 1 FROM ${forwardGroups} WHERE ${forwardGroups.id} = ${forwardRules.forwardGroupId}
    ))`,
  ];
  if (hostId) conds.push(eq(forwardRules.hostId, hostId));
  const templates = await db.select({ id: forwardRules.id }).from(forwardRules).where(and(...conds));
  let count = 0;
  for (const template of templates as any[]) {
    const id = Number(template.id || 0);
    if (id <= 0) continue;
    await withKeyedTaskLock(`rule:${id}`, async () => {
      const currentRows = await db.select({
        id: forwardRules.id,
        forwardGroupId: forwardRules.forwardGroupId,
        isForwardGroupTemplate: forwardRules.isForwardGroupTemplate,
        pendingDelete: forwardRules.pendingDelete,
      }).from(forwardRules).where(eq(forwardRules.id, id)).limit(1);
      const current = currentRows[0];
      if (!current || boolValue((current as any).pendingDelete) || !boolValue((current as any).isForwardGroupTemplate)) return;
      const currentGroupId = Number((current as any).forwardGroupId || 0);
      if (currentGroupId > 0) {
        const groups = await db.select({ id: forwardGroups.id })
          .from(forwardGroups)
          .where(eq(forwardGroups.id, currentGroupId))
          .limit(1);
        if (groups.length > 0) return;
      }
      const children = await db
        .select({ id: forwardRules.id, pendingDelete: forwardRules.pendingDelete })
        .from(forwardRules)
        .where(eq(forwardRules.forwardGroupRuleId, id));
      if ((children as any[]).some((child: any) => !boolValue(child.pendingDelete))) return;
      await deleteForwardRule(id);
      count += 1;
    });
  }
  return count;
}

export async function toggleForwardRule(id: number, isEnabled: boolean) {
  const db = await getDb();
  if (!db) return;
  const before = await getForwardRuleById(id).catch(() => undefined);
  await db.update(forwardRules).set({
    isEnabled,
    disabledByTunnel: false,
    disabledByGroup: false,
    disabledByUser: false,
    ...(isEnabled ? { isRunning: false, protocolBlockReason: null } : {}),
    updatedAt: nowDate(),
  } as any).where(eq(forwardRules.id, id));
  if (before) {
    const after = await getForwardRuleById(id).catch(() => undefined);
    await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((after as any)?.hostId || (before as any).hostId || 0), action: "update", before, after });
  }
}

export async function updateRuleRunningStatus(id: number, isRunning: boolean, runtimeDiagnostic?: string | null) {
  const db = await getDb();
  if (!db) return;
  // A delayed apply result must never settle a deletion, including one
  // requested between the status route's identity check and this write.
  await db.update(forwardRules).set({ isRunning, ...(runtimeDiagnostic !== undefined ? {runtimeDiagnostic} : {}), updatedAt: nowDate() })
    .where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, false)));
}

export async function markForwardRulesNotRunning(ids: number[]) {
  const db = await getDb();
  if (!db) return 0;
  const ruleIds = Array.from(new Set(ids
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ruleIds.length === 0) return 0;
  await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() })
    .where(and(inArray(forwardRules.id, ruleIds), eq(forwardRules.pendingDelete, false)));
  return ruleIds.length;
}

export async function markForwardRulesRunning(ids: number[]) {
  const db = await getDb();
  if (!db) return 0;
  const ruleIds = Array.from(new Set(ids
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ruleIds.length === 0) return 0;
  await db.update(forwardRules).set({ isRunning: true, updatedAt: nowDate() }).where(and(
    inArray(forwardRules.id, ruleIds),
    eq(forwardRules.pendingDelete, false),
  ));
  return ruleIds.length;
}

export async function disableForwardRuleByProtocolBlock(id: number, reason: string) {
  const db = await getDb();
  if (!db) return;
  const message = String(reason || "Protocol blocked").slice(0, 300);
  await db.update(forwardRules).set({
    isEnabled: false,
    isRunning: false,
    protocolBlockReason: message,
    updatedAt: nowDate(),
  } as any).where(eq(forwardRules.id, id));
}

export async function disableForwardRulesOutsideHostPortRange(
  hostId: number,
  policySource?: PortPolicySource | null,
  reason?: string,
) {
  const id = Number(hostId);
  const policy = portPolicyFrom(policySource);
  if (!Number.isFinite(id) || id <= 0 || !portPolicyHasRestriction(policy)) return 0;
  const rows = await getForwardRulesForAgent(id);
  const affected = rows.filter((rule: any) => {
    const port = Number(rule?.sourcePort || 0);
    return port > 0 && !isPortAllowedByPolicy(port, policy);
  });
  if (affected.length === 0) return 0;
  const message = String(reason || `入口端口不在当前主机允许范围 ${describePortPolicy(policy)} 内，请修改端口后再启用。`).slice(0, 300);
  const now = Math.floor(Date.now() / 1000);
  const ids = affected.map((rule: any) => Number(rule.id)).filter((ruleId: number) => Number.isInteger(ruleId) && ruleId > 0);
  if (ids.length === 0) return 0;
  await executeRaw(
    `UPDATE ${quoteIdentifier("forward_rules")}
     SET ${quoteIdentifier("isEnabled")} = ?,
         ${quoteIdentifier("isRunning")} = ?,
         ${quoteIdentifier("protocolBlockReason")} = ?,
         ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("id")} IN ${inList(ids).sql}`,
    [boolValue(false), boolValue(false), message, now, ...ids],
  );
  return affected.length;
}

