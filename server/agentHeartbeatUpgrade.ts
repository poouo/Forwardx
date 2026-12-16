import * as db from "./db";
import { AGENT_UPGRADE_INSTALLER_SETTINGS, agentUpgradeInstaller } from "./agentInstallScripts";
import { AGENT_VERSION } from "./_core/systemRouter";
import { isAgentUpgradeTargetSatisfied } from "./agentRouteUtils";
import { resolveAgentAdvertisedPanelUrl } from "./agentPanelUrl";
import { getAgentMigrationSwitchTarget, getPanelMigrationAgentDirective } from "./panelMigrationAgentState";

export function heartbeatTimestampMs(value: unknown) {
  if (!value) return 0;
  const timestamp = new Date(value as any).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export async function heartbeatUpgrade(host: any, agentVersion: string, responseIssuedAt: number) {
  const requestedTargetVersion = (host as any).agentUpgradeTargetVersion || AGENT_VERSION;
  const requestedAt=heartbeatTimestampMs(host.agentUpgradeRequestedAt);
  const due=requestedAt<=responseIssuedAt;
  const waiting=!!host.agentUpgradeAfter;
  const released=!waiting || (due && await db.releaseWaitingUpgrade(host,responseIssuedAt));
  const agentUpgradeCompleted = due && !waiting && (host.agentUpgradeRequested || host.agentUpgradeState==="timeout")
    && agentVersion
    && isAgentUpgradeTargetSatisfied(agentVersion, requestedTargetVersion, AGENT_VERSION);
  if (agentUpgradeCompleted) {
    await db.clearHostAgentUpgradeRequest(host.id,"confirmed",host.agentUpgradeId);
  }
  const panelUrl = await resolveAgentAdvertisedPanelUrl(host);
  const agentMigrationTargetPanelUrl = await getAgentMigrationSwitchTarget();
  const panelMigration = await getPanelMigrationAgentDirective(Number(host.id));
  const staleMigrationUpgrade = (host as any).agentUpgradeRequested
    && requestedTargetVersion === "9999.0.0"
    && !agentMigrationTargetPanelUrl;
  if (staleMigrationUpgrade) await db.clearHostAgentUpgradeRequest(host.id, "cancelled", host.agentUpgradeId);
  const agentUpgradeDue = due && released;
  const agentUpgrade = (host as any).agentUpgradeRequested && agentUpgradeDue && !agentUpgradeCompleted && !staleMigrationUpgrade ? {
    targetVersion: requestedTargetVersion,
    panelUrl: agentMigrationTargetPanelUrl || panelUrl,
    releaseVersion: (host as any).agentUpgradeReleaseVersion || null,
    installerSha256: requestedTargetVersion === "9999.0.0" ? undefined
      : agentUpgradeInstaller(await db.getSettings(AGENT_UPGRADE_INSTALLER_SETTINGS)).sha256,
  } : null;

  return { agentUpgrade, panelMigration, panelUrl };
}
