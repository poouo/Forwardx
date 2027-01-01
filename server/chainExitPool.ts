import { normalizeExitGroupStrategy } from "../shared/exitStrategy";
import { dbBool } from "./dbBoolean";

export type ChainExitPool = {
  strategy: ReturnType<typeof normalizeExitGroupStrategy>;
  targets: { hostId: number; targetIp: string; targetPort: number }[];
};

// The entry group uses the first member's id for its own child listeners.
// Distinguish them by host so an exit never dials the next parallel exit.
export function chainExitRole(group: any, members: any[], rule: any) {
  if (!group?.exitGroupId) return "linear";
  const index = members.findIndex((m) => Number(m.id) === Number(rule.forwardGroupMemberId));
  if (index < 0) return "blocked";
  const entry = index === 0 && group.entryGroupId && Number(rule.hostId) !== Number(members[0].hostId);
  const dispatch = members.findIndex((m) => dbBool(m.isChainExit)) - 1;
  if (dispatch < -1 || (dispatch === -1 && !group.entryGroupId)) return "blocked";
  if (entry) return dispatch === -1 ? "dispatch" : "linear";
  if (Number(rule.hostId) !== Number(members[index].hostId)) return "blocked";
  return index === dispatch ? "dispatch" : index > dispatch ? "exit" : "linear";
}

export async function chainExitPool(
  group: any,
  exits: any,
  children: any[],
  resolve: (member: any) => Promise<string>,
): Promise<ChainExitPool> {
  const strategy = normalizeExitGroupStrategy(exits?.exitStrategy);
  const pool: ChainExitPool = { strategy, targets: [] };
  if (!exits || exits.groupMode !== "exit" || !dbBool(exits.isEnabled) || exits.userId !== group.userId)
    return pool;
  const active = (exits.members as any[])
    .filter((m) => dbBool(m.isEnabled))
    .sort((a, b) => a.priority - b.priority);
  const listeners = await Promise.all(
    (strategy === "none" ? active.slice(0, 1) : active).map(async (m) => {
      const hostId = Number(m.hostId);
      const local = group.members.find(
        (row: any) => dbBool(row.isChainExit) && dbBool(row.isEnabled) && Number(row.hostId) === hostId,
      );
      const child =
        local &&
        children.find(
          (row) => Number(row.forwardGroupMemberId) === Number(local.id) && Number(row.hostId) === hostId,
        );
      if (!child || !Number(child.sourcePort)) return null;
      const targetIp = await resolve(m);
      return targetIp ? { hostId, targetIp, targetPort: Number(child.sourcePort) } : null;
    }),
  );
  for (const target of listeners) if (target) pool.targets.push(target);
  return pool;
}
