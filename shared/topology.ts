import { isReverseTunnel, tunnelConnectionLabel } from "./tunnelDirection";
import { forwardGroupRouteMembers } from "./forwardGroup";

/**
 * Shared topology model for forwarding rules.
 *
 * Pure functions only: rule -> path resolution, tunnel relay marking,
 * layered layout and latency labels. No DOM, no tRPC,
 * no database access — so both the server payload builders and the
 * client renderer can use the same code, and it is unit-testable with
 * plain `node --import tsx --test`.
 *
 * The graph is a layered DAG drawn left-to-right (top-to-bottom on
 * small screens). Nodes carry a `layer` (column); edges connect
 * adjacent layers. Nothing here persists layout: positions are derived
 * deterministically on every render.
 */

export type TopoNodeKind =
  | "source"
  | "host"
  | "tunnel"
  | "group"
  | "target"
  | "relay";

export type TopoStatus = "ok" | "error" | "disabled" | "unknown";

export type TopoNode = {
  id: string;
  kind: TopoNodeKind;
  /** Column in the layered layout, 0-based. */
  layer: number;
  label: string;
  sublabel?: string;
  status: TopoStatus;
  /** Latest measured latency for this node/segment, ms. */
  latencyMs?: number | null;
  /** Primary (live) path member; backup members render dashed. */
  isPrimary?: boolean;
  isBackup?: boolean;
  hostId?: number;
  tunnelId?: number;
  groupId?: number;
  /** Human-readable role of the node inside this path, e.g. "入口". */
  role?: string;
};

export type TopoEdge = {
  id: string;
  from: string;
  to: string;
  label?: string;
  status: TopoStatus;
  dashed?: boolean;
  latencyMs?: number | null;
};

export type TopoGraph = {
  nodes: TopoNode[];
  edges: TopoEdge[];
};

export type TopoPositionedNode = TopoNode & { x: number; y: number };
export type TopoPositionedEdge = TopoEdge & { path: string; labelX: number; labelY: number };

export const TOPO_NODE_WIDTH = 196;
export const TOPO_NODE_HEIGHT = 74;
export const TOPO_COLUMN_GAP = 108;
export const TOPO_ROW_GAP = 38;
const TOPO_VERTICAL_LAYER_GAP = 52;

/** Latency rating thresholds, mirroring LatencyRating (<60 / <150 / <220 / <300). */
export function latencyStatus(latencyMs: number | null | undefined): TopoStatus {
  if (latencyMs === null || latencyMs === undefined || !Number.isFinite(latencyMs)) return "unknown";
  if (latencyMs < 0) return "unknown";
  return latencyMs < 300 ? "ok" : "error";
}

export function formatLatencyMs(latencyMs: number | null | undefined): string {
  if (latencyMs === null || latencyMs === undefined || !Number.isFinite(latencyMs)) return "暂无数据";
  return `${Math.round(latencyMs * 10) / 10} ms`;
}

/**
 * Deterministic layered layout. Nodes are grouped by `layer` (columns);
 * within a column they stack top-to-bottom in array order. Edges are
 * rendered as horizontal cubic curves between node centres.
 */
export function layoutTopologyGraph(
  graph: TopoGraph,
  opts: { direction?: "horizontal" | "vertical" } = {},
): { nodes: TopoPositionedNode[]; edges: TopoPositionedEdge[]; width: number; height: number } {
  const direction = opts.direction || "horizontal";
  const columns = new Map<number, TopoNode[]>();
  for (const node of graph.nodes) {
    const list = columns.get(node.layer) || [];
    list.push(node);
    columns.set(node.layer, list);
  }
  const layers = [...columns.keys()].sort((a, b) => a - b);
  const positioned = new Map<string, TopoPositionedNode>();
  let width = 0;
  let height = 0;
  const widestLayer = Math.max(0, ...[...columns.values()].map((column) => column.length));
  for (const [layerIndex, layer] of layers.entries()) {
    const column = columns.get(layer) || [];
    const offset = (widestLayer - column.length) / 2;
    column.forEach((node, index) => {
      const x = direction === "horizontal"
        ? layerIndex * (TOPO_NODE_WIDTH + TOPO_COLUMN_GAP)
        : (index + offset) * (TOPO_NODE_WIDTH + TOPO_ROW_GAP);
      const y = direction === "horizontal"
        ? (index + offset) * (TOPO_NODE_HEIGHT + TOPO_ROW_GAP)
        : layerIndex * (TOPO_NODE_HEIGHT + TOPO_VERTICAL_LAYER_GAP);
      positioned.set(node.id, { ...node, x, y });
      width = Math.max(width, x + TOPO_NODE_WIDTH);
      height = Math.max(height, y + TOPO_NODE_HEIGHT);
    });
  }
  const edges: TopoPositionedEdge[] = graph.edges
    .map((edge) => {
      const from = positioned.get(edge.from);
      const to = positioned.get(edge.to);
      if (!from || !to) return null;
      const horizontal = direction === "horizontal";
      const fromAxis = horizontal ? from.x : from.y;
      const toAxis = horizontal ? to.x : to.y;
      const sharedLayer = fromAxis === toAxis;
      const x1 = from.x + (horizontal ? (toAxis >= fromAxis ? TOPO_NODE_WIDTH : 0) : TOPO_NODE_WIDTH / 2);
      const y1 = from.y + (horizontal ? TOPO_NODE_HEIGHT / 2 : (toAxis >= fromAxis ? TOPO_NODE_HEIGHT : 0));
      const x2 = to.x + (horizontal ? (toAxis <= fromAxis ? TOPO_NODE_WIDTH : 0) : TOPO_NODE_WIDTH / 2);
      const y2 = to.y + (horizontal ? TOPO_NODE_HEIGHT / 2 : (toAxis <= fromAxis ? TOPO_NODE_HEIGHT : 0));
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const bend = sharedLayer ? 38 : 0;
      return {
        ...edge,
        path: horizontal
          ? `M ${x1} ${y1} C ${mx + bend} ${y1}, ${mx + bend} ${y2}, ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${my + bend}, ${x2} ${my + bend}, ${x2} ${y2}`,
        labelX: mx + (horizontal ? bend * 0.75 : 0),
        labelY: my + (horizontal ? 0 : bend * 0.75),
      };
    })
    .filter((edge): edge is TopoPositionedEdge => edge !== null);
  return { nodes: [...positioned.values()], edges, width, height };
}

/** A managed forward-group child rule must never be drawn on its own. */
export function isManagedForwardGroupChildRule(rule: {
  forwardGroupRuleId?: number | null;
  forwardGroupMemberId?: number | null;
}): boolean {
  return Number(rule?.forwardGroupRuleId || 0) > 0 || Number(rule?.forwardGroupMemberId || 0) > 0;
}

export function ruleDisabledReason(rule: {
  isEnabled?: boolean | null;
  disabledByUser?: boolean | null;
  disabledByTunnel?: boolean | null;
  disabledByGroup?: boolean | null;
  protocolBlockReason?: string | null;
}): string | null {
  if (rule?.disabledByUser) return "用户已停用";
  if (rule?.disabledByTunnel) return "隧道已停用";
  if (rule?.disabledByGroup) return "转发组已停用";
  if (rule?.protocolBlockReason) return String(rule.protocolBlockReason);
  if (rule?.isEnabled === false) return "规则已停用";
  return null;
}

export function ruleIsRunning(rule: { isEnabled?: boolean | null; isRunning?: boolean | null }): boolean {
  return !!rule?.isEnabled && !!rule?.isRunning;
}

export type TunnelRelayMark = { hostId: number; role: "primary" | "backup"; hopIndex: number };

/**
 * Relay marking for a tunnel hop list (full hop list including entry and
 * exit hosts). Relays are the interior hops. In chain mode every relay is
 * on the live path; in failover mode only the first relay is primary and
 * the rest are backup candidates.
 */
export function markTunnelRelays(
  hopHostIds: number[],
  relayMode: string,
): TunnelRelayMark[] {
  const relays = hopHostIds.slice(1, -1);
  return relays.map((hostId, index) => ({
    hostId,
    hopIndex: index + 1,
    role: relayMode === "failover" && index > 0 ? "backup" : "primary",
  }));
}

export type RulePathInput = {
  rule: {
    id: number;
    name?: string | null;
    hostId: number;
    sourcePort: number;
    protocol?: string | null;
    forwardType?: string | null;
    tunnelId?: number | null;
    tunnelExitPort?: number | null;
    forwardGroupId?: number | null;
    targetIp: string;
    targetPort: number;
    gostMode?: string | null;
    gostRelayHost?: string | null;
    gostRelayPort?: number | null;
    failoverEnabled?: boolean | null;
    failoverTargets?: Array<{ targetIp: string; targetPort: number }> | null;
    failoverStrategy?: string | null;
  };
  entryHostName?: string | null;
  entryIsOnline?: boolean | null;
  tunnel?: TunnelTopologyInput | null;
  /** The tunnel exists on the rule but the viewer may not see it. */
  tunnelHidden?: boolean;
  group?: {
    id: number;
    name?: string | null;
    groupMode?: string | null;
    activeMemberId?: number | null;
    members?: Array<{
      id: number;
      memberType?: string | null;
      isChainExit?: boolean | null;
      hostId?: number | null;
      tunnelId?: number | null;
      priority?: number | null;
      isEnabled?: boolean | null;
      lastLatencyMs?: number | null;
      host?: { id: number; name?: string | null; isOnline?: boolean | null } | null;
      tunnel?: { id: number; name?: string | null } | null;
    }>;
  } | null;
  tunnelExits?: Array<{ exitHostId: number; tunnelExitPort?: number | null; exitSeq?: number | null }>;
  targetLatencyMs?: number | null;
  targetIsTimeout?: boolean;
};

/**
 * Resolve a forward rule into ordered path segments for the single-rule
 * graph. Exactly one of the middle branches is produced:
 * tunnel | chain | group | local. The target is always the last segment
 * in the path.
 */
export function resolveRulePath(input: RulePathInput): Array<{
  kind: "entry" | "tunnel" | "chain" | "group" | "local" | "target" | "tunnel-hidden";
  label: string;
  sublabel?: string;
  status: TopoStatus;
  latencyMs?: number | null;
  tunnelPath?: TopoGraph & { exitIds: string[] };
  groupMode?: string;
  alternateTargets?: Array<{ label: string; backup: boolean }>;
  /** Ordered members for group branches. */
  members?: Array<{ id: string; label: string; isPrimary: boolean; isBackup: boolean; isChainExit?: boolean; latencyMs?: number | null; hostId?: number; tunnelId?: number }>;
  tunnelId?: number;
  groupId?: number;
  hostId?: number;
}> {
  const { rule } = input;
  const segments: ReturnType<typeof resolveRulePath> = [];
  segments.push({
    kind: "entry",
    label: input.entryHostName || `主机 #${rule.hostId}`,
    sublabel: `:${rule.sourcePort} · ${String(rule.protocol || "both").toUpperCase()}`,
    status: input.entryIsOnline === false ? "error" : input.entryIsOnline === true ? "ok" : "unknown",
    hostId: rule.hostId,
  });
  if (rule.tunnelId) {
    if (input.tunnelHidden || !input.tunnel) {
      segments.push({
        kind: "tunnel-hidden",
        label: "隧道",
        sublabel: "无权查看此隧道",
        status: "unknown",
        tunnelId: Number(rule.tunnelId),
      });
    } else {
      const tunnel = input.tunnel;
      segments.push({
        kind: "tunnel",
        label: tunnel.name || `隧道 #${tunnel.id}`,
        sublabel: isReverseTunnel(tunnel) ? tunnelConnectionLabel(tunnel) : undefined,
        status: tunnel.latestLatencyIsTimeout ? "error" : latencyStatus(tunnel.latestLatencyMs),
        latencyMs: tunnel.latestLatencyMs ?? null,
        tunnelId: tunnel.id,
        tunnelPath: tunnelToGraph({ tunnel }),
      });
    }
  } else if (rule.forwardGroupId && !input.group) {
    segments.push({ kind: "group", label: "转发组", sublabel: "暂无数据", status: "unknown" });
  } else if (rule.forwardGroupId && input.group) {
    const group = input.group;
    const mode = String(group.groupMode || "failover");
    const ordered: NonNullable<typeof group.members> = forwardGroupRouteMembers(group);
    const members = ordered.map((member) => {
      const isActive = Number(group.activeMemberId || 0) > 0 && Number(member.id) === Number(group.activeMemberId);
      const isPrimary = mode === "chain" || mode === "port" || isActive
        || (Number(group.activeMemberId || 0) === 0 && ordered[0] === member);
      return {
        id: `group-member-${member.id}`,
        label: member.host?.name || member.tunnel?.name || `成员 #${member.id}`,
        isPrimary,
        isBackup: !isPrimary,
        ...(member.isChainExit ? { isChainExit: true } : {}),
        latencyMs: member.lastLatencyMs ?? null,
        hostId: member.hostId ? Number(member.hostId) : undefined,
        tunnelId: member.tunnelId ? Number(member.tunnelId) : undefined,
      };
    });
    segments.push({
      kind: mode === "chain" ? "chain" : "group",
      label: group.name || `转发组 #${group.id}`,
      sublabel: mode === "chain" ? "转发链" : mode === "port" ? "端口组" : mode === "entry" ? "入口组" : mode === "exit" ? "出口组" : "故障转移组",
      status: "unknown",
      groupId: group.id,
      groupMode: mode,
      members,
    });
  } else {
    const relay = rule.gostRelayHost && rule.gostRelayPort
      ? `${rule.gostRelayHost}:${rule.gostRelayPort}`
      : null;
    segments.push({
      kind: "local",
      label: rule.forwardType ? `${String(rule.forwardType).toUpperCase()} 直连` : "本地直连",
      sublabel: relay ? `中继 ${relay}` : undefined,
      status: "unknown",
    });
  }
  const formatTarget = (ip: string, port: number) => `${ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip}:${port}`;
  const primaryTarget = formatTarget(rule.targetIp, rule.targetPort);
  const alternateTargets = rule.failoverEnabled ? (rule.failoverTargets ?? [])
    .map((target) => formatTarget(target.targetIp, target.targetPort))
    .filter((label) => label !== primaryTarget) : [];
  const balanceTargets = ["round_robin", "random", "ip_hash"].includes(rule.failoverStrategy ?? "");
  segments.push({
    kind: "target",
    label: primaryTarget,
    sublabel: "目标服务",
    status: input.targetIsTimeout ? "error" : latencyStatus(input.targetLatencyMs),
    latencyMs: input.targetLatencyMs ?? null,
    alternateTargets: [...new Set(alternateTargets)].map((label) => ({ label, backup: !balanceTargets })),
  });
  return segments;
}

/** Join the selected rule's entry, configured branches and destination. */
export function ruleSegmentsToGraph(segments: ReturnType<typeof resolveRulePath>): TopoGraph {
  const nodes: TopoNode[] = [{
    id: "source", kind: "source", layer: 0,
    label: "客户端", sublabel: "互联网", status: "unknown", role: "客户端",
  }];
  const edges: TopoEdge[] = [];
  let frontier = nodes.slice();
  let layer = 1;

  const isPortGroup = segments.some((segment) => segment.groupMode === "port");
  const connect = (from: TopoNode, to: TopoNode, sample?: Pick<TopoEdge, "status" | "latencyMs" | "dashed">) => {
    edges.push({
      id: `e-${from.id}-${to.id}`, from: from.id, to: to.id,
      status: sample?.status ?? "unknown", latencyMs: sample?.latencyMs,
      dashed: sample?.dashed || from.isBackup || to.isBackup || from.kind === "source",
    });
  };
  const push = (node: TopoNode, sample?: Parameters<typeof connect>[2]) => {
    nodes.push(node);
    for (const from of frontier) connect(from, node, sample);
    frontier = [node];
  };

  for (const segment of segments) {
    const info = { label: segment.label, sublabel: segment.sublabel, status: segment.status, latencyMs: segment.latencyMs };
    switch (segment.kind) {
      case "entry":
        if (!isPortGroup) push({ ...info, id: "entry", kind: "host", layer: layer++, role: "入口", hostId: segment.hostId });
        break;
      case "tunnel": {
        const path = segment.tunnelPath;
        const hops = path?.nodes ?? [];
        if (!path || !hops.length) {
          push({ ...info, id: "tunnel", kind: "tunnel", layer: layer++, role: "中转" }, segment);
          break;
        }

        const connected = new Map<string, TopoNode>();
        const ruleEntry = frontier[0];
        const sharedEntry = hops[0].role === "入口" && hops[0].hostId === ruleEntry.hostId;
        const layerOffset = layer - (sharedEntry ? 1 : 0);
        for (const hop of hops) {
          if (sharedEntry && hop === hops[0]) {
            connected.set(hop.id, ruleEntry);
            continue;
          }
          const node = { ...hop, id: `tunnel-${hop.id}`, layer: hop.layer + layerOffset };
          nodes.push(node);
          connected.set(hop.id, node);
        }
        const incoming = new Set(path.edges.map((edge) => edge.to));
        for (const hop of hops) {
          const to = connected.get(hop.id)!;
          if (!incoming.has(hop.id) && to !== ruleEntry) connect(ruleEntry, to);
        }
        for (const edge of path.edges) {
          const from = connected.get(edge.from);
          const to = connected.get(edge.to);
          if (from && to) connect(from, to, edge);
        }
        frontier = path.exitIds.map((id) => connected.get(id)!);
        layer = Math.max(...hops.map((node) => node.layer)) + layerOffset + 1;
        break;
      }
      case "tunnel-hidden":
        push({ ...info, id: "tunnel-hidden", kind: "tunnel", layer: layer++, role: "中转" });
        break;
      case "chain":
      case "group": {
        push({ ...info, id: `group-${segment.groupId ?? 0}`, kind: "group", layer: layer++, role: isPortGroup ? "入口组" : "中转" });
        const branches = frontier.slice();
        const members: TopoNode[] = [];
        for (const member of segment.members ?? []) {
          if (member.isChainExit) {
            const node: TopoNode = { ...member, kind: "host", layer, role: "出口", sublabel: "出口", status: latencyStatus(member.latencyMs) };
            nodes.push(node);
            for (const from of frontier) connect(from, node);
            members.push(node);
            continue;
          }
          const node: TopoNode = {
            ...member, kind: member.tunnelId ? "tunnel" : "host", layer,
            role: isPortGroup ? "入口" : "中转",
            sublabel: isPortGroup ? "入口" : member.isBackup ? "备用" : "主用",
            status: latencyStatus(member.latencyMs),
          };
          push(node);
          if (segment.kind === "group") members.push(node);
          if (segment.kind === "chain") layer += 1;
          else frontier = branches;
        }
        if (members.length) {
          frontier = members;
          layer += 1;
        }
        break;
      }
      case "local":
        push({ ...info, id: "local", kind: "relay", layer: layer++, role: "中转" });
        break;
      case "target": {
        const inputs = frontier.slice();
        push({ ...info, id: "target", kind: "target", layer, role: "目标" },
          inputs.length === 1 && !segment.alternateTargets?.length ? segment : undefined);
        for (const [index, target] of (segment.alternateTargets ?? []).entries()) {
          frontier = inputs;
          push({ id: `target-${index + 1}`, kind: "target", layer, role: "目标", label: target.label,
            sublabel: target.backup ? "备用目标" : "目标服务", status: "unknown", isBackup: target.backup });
        }
        break;
      }
    }
  }
  return { nodes, edges };
}

type TunnelTopologyInput = {
  id: number;
  name?: string | null;
  relayMode?: string | null;
  connectionDirection?: string | null;
  loadBalanceEnabled?: boolean | null;
  loadBalanceStrategy?: string | null;
  entryHost?: { id: number; name?: string | null; isOnline?: boolean | null } | null;
  exitHost?: { id: number; name?: string | null; isOnline?: boolean | null } | null;
  entryGroup?: { id: number; name?: string | null; members?: Array<{ id: number; hostId?: number | null; host?: { id: number; name?: string | null; isOnline?: boolean | null } | null }> } | null;
  exitGroup?: { id: number; name?: string | null; members?: Array<{ id: number; hostId?: number | null; host?: { id: number; name?: string | null; isOnline?: boolean | null } | null }> } | null;
  hopHostIds?: number[];
  pathLimited?: boolean;
  hopHosts?: Array<{ id: number; name?: string | null; isOnline?: boolean | null }>;
  loadBalanceExits?: Array<{ id: number; hostId: number; host?: { id: number; name?: string | null; isOnline?: boolean | null } | null; listenPort?: number | null }>;
  latestLatencyMs?: number | null;
  latestLatencyIsTimeout?: boolean | null;
};

/** Build the tunnel section in the direction of forwarded traffic. */
export function tunnelToGraph({ tunnel }: { tunnel: TunnelTopologyInput }): TopoGraph & { exitIds: string[] } {
  const nodes: TopoNode[] = [];
  const edges: TopoEdge[] = [];
  const status: TopoStatus = tunnel.latestLatencyIsTimeout ? "error" : latencyStatus(tunnel.latestLatencyMs);
  const hostName = (host?: { id: number; name?: string | null } | null) => host?.name || `主机 #${host?.id ?? 0}`;
  let layer = 0;
  let previousIds: string[] = [];
  const connect = (fromIds: string[], node: TopoNode, dashed = false) => {
    nodes.push(node);
    for (const fromId of fromIds) {
      edges.push({ id: `e-${fromId}-${node.id}`, from: fromId, to: node.id, status: "unknown", dashed });
    }
    return [node.id];
  };
  if (tunnel.entryGroup) {
    previousIds = connect([], {
      id: `entry-group-${tunnel.entryGroup.id}`, kind: "group", layer: layer++,
      label: tunnel.entryGroup.name || `入口组 #${tunnel.entryGroup.id}`,
      sublabel: "入口组", status: "unknown", groupId: tunnel.entryGroup.id, role: "入口组",
    });
  } else if (tunnel.entryHost) {
    previousIds = connect([], {
      id: `host-${tunnel.entryHost.id}`, kind: "host", layer: layer++,
      label: hostName(tunnel.entryHost), sublabel: "入口",
      status: tunnel.entryHost.isOnline === false ? "error" : "unknown",
      hostId: tunnel.entryHost.id, role: "入口",
    });
  }
  const hopIds = tunnel.hopHostIds && tunnel.hopHostIds.length >= 2 ? tunnel.hopHostIds : [];
  const marks = markTunnelRelays(hopIds, String(tunnel.relayMode || "chain"));
  const hopHosts = new Map((tunnel.hopHosts || []).map((host) => [Number(host.id), host]));
  if (tunnel.pathLimited) {
    previousIds = connect(previousIds, {
      id: "hidden-relays", kind: "relay", layer: layer++, label: "部分路径不可见", status: "unknown", role: "中转",
    }, true);
  } else {
    const relayNode = (mark: TunnelRelayMark, relayLayer: number): TopoNode => {
      const host = hopHosts.get(mark.hostId);
      return {
        id: "relay-" + mark.hostId + "-" + mark.hopIndex, kind: "relay", layer: relayLayer,
        label: host?.name || "主机 #" + mark.hostId,
        sublabel: mark.role === "backup" ? "备用中继" : "中继",
        status: host?.isOnline === false ? "error" : "unknown",
        isPrimary: mark.role === "primary", isBackup: mark.role === "backup",
        hostId: mark.hostId, role: "中继",
      };
    };
    if (marks.some((mark) => mark.role === "backup")) {
      const relayInputs = previousIds;
      const relayLayer = layer++;
      previousIds = marks.flatMap((mark) => connect(relayInputs, relayNode(mark, relayLayer), mark.role === "backup"));
    } else {
      for (const mark of marks) previousIds = connect(previousIds, relayNode(mark, layer++));
    }
  }
  const exits = (tunnel.loadBalanceExits || []).filter((exit) => Number(exit.hostId) > 0);
  if (exits.length > 0) {
    const exitLayer = layer;
    const exitIds: string[] = [];
    for (const exit of exits) {
      const id = `exit-${exit.hostId}-${exit.id}`;
      nodes.push({
        id, kind: "host", layer: exitLayer,
        label: exit.host?.name || `主机 #${exit.hostId}`,
        sublabel: exit.listenPort ? `出口 :${exit.listenPort}` : "出口",
        status: exit.host?.isOnline === false ? "error" : "unknown",
        isPrimary: true, hostId: Number(exit.hostId), role: "出口",
      });
      exitIds.push(id);
    }
    for (const fromId of previousIds) {
      for (const exitId of exitIds) {
        edges.push({ id: `e-${fromId}-${exitId}`, from: fromId, to: exitId, status: "unknown", dashed: false });
      }
    }
    previousIds = exitIds;
    layer = exitLayer + 1;
  } else if (tunnel.exitGroup) {
    previousIds = connect(previousIds, {
      id: `exit-group-${tunnel.exitGroup.id}`, kind: "group", layer: layer++,
      label: tunnel.exitGroup.name || `出口组 #${tunnel.exitGroup.id}`,
      sublabel: "出口组", status: "unknown", groupId: tunnel.exitGroup.id, role: "出口组",
    });
  } else if (tunnel.exitHost) {
    previousIds = connect(previousIds, {
      id: `exit-host-${tunnel.exitHost.id}`, kind: "host", layer: layer++,
      label: hostName(tunnel.exitHost), sublabel: "出口",
      status: tunnel.exitHost.isOnline === false ? "error" : "unknown",
      hostId: tunnel.exitHost.id, role: "出口",
    });
  }
  if (tunnel.entryHost && tunnel.exitHost && !tunnel.pathLimited && edges.length === 1) {
    const directEdge = edges[0];
    if (directEdge.from === `host-${tunnel.entryHost.id}` && directEdge.to === `exit-host-${tunnel.exitHost.id}`) {
      directEdge.status = status;
      directEdge.latencyMs = tunnel.latestLatencyMs ?? null;
    }
  }
  return { nodes, edges, exitIds: previousIds };
}
