/** Maximum members for group modes that expand into an ordered host chain. */
export const MAX_FORWARD_GROUP_MEMBERS = 20;

/** Current failover route first; chain ordering must remain unchanged. */
export function forwardGroupRouteMembers(group: any): any[] {
  const activeId = Number(group?.activeMemberId || 0);
  const mode = String(group?.groupMode || "failover");
  return [...(group?.members || [])]
    .filter((member: any) => ![false, 0, "0", "false"].includes(member.isEnabled))
    .sort((left: any, right: any) => {
      if (mode !== "chain" && activeId > 0) {
        const activeOrder = Number(Number(right.id) === activeId) - Number(Number(left.id) === activeId);
        if (activeOrder) return activeOrder;
      }
      if (mode !== "chain" && !activeId) {
        const onlineOrder = Number(right.host?.isOnline === true) - Number(left.host?.isOnline === true);
        if (onlineOrder) return onlineOrder;
      }
      return Number(left.priority || 0) - Number(right.priority || 0) || Number(left.id || 0) - Number(right.id || 0);
    });
}

/** Exit-group hosts occupy one parallel hop. Include each shared edge only once. */
export function forwardChainSegments(members: any[], entries: any[] = [], includeTarget = false) {
  const ordered = forwardGroupRouteMembers({ groupMode: "chain", members });
  const exits = ordered.filter(member => member.isChainExit);
  const layers: number[][] = [];
  if (entries.length) layers.push(entries.map(member => Number(member.hostId)));
  for (const member of ordered) if (!member.isChainExit) layers.push([Number(member.hostId)]);
  if (exits.length) layers.push(exits.map(member => Number(member.hostId)));
  if (includeTarget) layers.push([0]);
  const hopCount = layers.length - 1;
  return layers.slice(0, -1).flatMap((layer, hopIndex) =>
    layer.flatMap(fromHostId => layers[hopIndex + 1].map(toHostId => ({ fromHostId, toHostId, hopIndex, hopCount }))));
}

/** A completed/pending test describes its own route, not today's active member. */
export function forwardGroupSelfTestSource(test: { requestMessage?: unknown; hostId?: unknown; batchId?: unknown } | null | undefined) {
  if (String(test?.batchId || "").startsWith("pe-")) return null;
  try {
    const request = JSON.parse(String(test?.requestMessage || ""));
    const hostId = Number(test?.hostId || 0);
    if (request?.kind !== "forward-group" || !Number.isInteger(hostId) || hostId <= 0) return null;
    return {
      hostId,
      label: String(request.sourceLabel || `主机 #${hostId}`),
      targetLabel: String(request.targetLabel || ""),
    };
  } catch { return null; }
}
