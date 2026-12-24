import type { Request } from "express";
import * as db from "./db";
import { agentTokenFingerprint, parseAgentAuthProof, verifyAgentAuthProofDetails } from "./agentCrypto";
import { recordAuthenticatedAgentActivity } from "./agentActivity";
import { HOST_ONLINE_TTL_MS } from "./hostHeartbeatPolicy";

export const AGENT_AUTH_RESULT_HEADER = "X-ForwardX-Agent-Auth-Result";
export const AGENT_AUTH_RESULT_ACCEPTED = "accepted";
export const AGENT_AUTH_RESULT_REJECTED = "rejected";

let indexedTokens: string[] | null = null;
let tokenByFingerprint = new Map<string, string>();

function tokenCandidateForProof(raw: string, tokens: string[]) {
  const proof = parseAgentAuthProof(raw);
  if (!proof) return null;
  if (indexedTokens !== tokens) {
    indexedTokens = tokens;
    tokenByFingerprint = new Map(tokens.map((token) => [agentTokenFingerprint(token), token]));
  }
  return tokenByFingerprint.get(proof.fingerprint) || null;
}

export function getResolvedAgentToken(req: Request): string | undefined {
  return (req as any).agentToken || undefined;
}

export function hasClocklessAgentAuth(req: Request) {
  return (req as any).agentAuthVersion === "v2";
}

export function hasVerifiedAgentAuthProof(req: Request) {
  return (req as any).agentAuthVersion === "v1" || (req as any).agentAuthVersion === "v2";
}

export function hasSignedAgentAuthAttempt(req: Request) {
  return (req as any).agentSignedAuthAttempted === true;
}

export function getAgentAuthRequestPath(req: Request) {
  const baseUrl = String(req.baseUrl || "").replace(/\/+$/, "");
  const path = String(req.path || "");
  if (!baseUrl) return path || "/";
  if (!path) return baseUrl || "/";
  return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

function needsOnlineHeartbeat(host: any) {
  if (!host?.isOnline) return true;
  const timestamp = new Date(host.lastHeartbeat as any).getTime();
  return !Number.isFinite(timestamp) || Date.now() - timestamp > HOST_ONLINE_TTL_MS;
}

// Authentication is already a successful inbound Agent connection.  If the
// normal heartbeat was delayed by runtime reconciliation, repair a stale DB
// status from this accepted request as well.  The write is intentionally only
// done for stale/offline rows, so ordinary reports do not add heartbeat load.
async function repairStaleOnlineStatus(host: any) {
  if (!host?.id || !needsOnlineHeartbeat(host)) return;
  try {
    await db.touchHostHeartbeat(Number(host.id));
  } catch (error) {
    console.warn(`[AgentStatus] stale online repair failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getAgentHostFromRequest(
  req: Request,
  options: { recordActivity?: boolean } = {},
) {
  const token = getResolvedAgentToken(req);
  if (!token) return null;
  const installationId = typeof (req as any).agentInstallationId === "string"
    && /^[a-f0-9]{64}$/.test((req as any).agentInstallationId)
    ? (req as any).agentInstallationId
    : undefined;
  const host = await db.getHostByAgentToken(token, installationId);
  if (host) {
    if (options.recordActivity !== false) recordAuthenticatedAgentActivity((host as any).id);
    await repairStaleOnlineStatus(host);
  }
  return host;
}

export async function getAgentHostIdentityFromRequest(req: Request) {
  const token = getResolvedAgentToken(req);
  if (!token) return null;
  const installationId = typeof (req as any).agentInstallationId === "string"
    && /^[a-f0-9]{64}$/.test((req as any).agentInstallationId)
    ? (req as any).agentInstallationId
    : undefined;
  const host = await db.getAgentAuthHostIdentity(token, { installationId });
  if (host) {
    recordAuthenticatedAgentActivity((host as any).id);
  }
  return host;
}

export async function getAgentPresenceHostFromRequest(req: Request) {
  const token = getResolvedAgentToken(req);
  if (!token) return null;
  // The presence route must inspect the pre-request liveness state before this
  // request records activity, otherwise it can miss an offline -> online
  // recovery transition and skip runtime reconciliation.
  const installationId = typeof (req as any).agentInstallationId === "string"
    && /^[a-f0-9]{64}$/.test((req as any).agentInstallationId)
    ? (req as any).agentInstallationId
    : undefined;
  const identity = await db.getAgentAuthHostIdentity(token, { installationId });
  if (!identity) return null;
  return db.getHostAgentPresenceById(identity.id);
}

export async function getCandidateAgentTokens() {
  return db.getAgentAuthTokenCandidates();
}

export async function resolveAgentTokenFromAuthorization(
  req: Request,
  bodyText = "",
  nowMs?: number,
  challengeBodyText = bodyText,
) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return null;
  const credential = authHeader.substring(7).trim();
  if (!credential) return null;
  if (!credential.startsWith("v1.") && !credential.startsWith("v2.")) {
    // Encryption with a caller-chosen key is not authentication. Raw-token
    // compatibility must obey the same issuer/revocation checks as signed auth.
    if (await db.isKnownAgentAuthToken(credential)) return credential;
    if (await db.isKnownAgentAuthToken(credential, { force: true })) return credential;
    throw new Error("Invalid Agent auth proof");
  }
  (req as any).agentSignedAuthAttempted = true;
  const verify = (tokens: string[]) => {
    const candidate = tokenCandidateForProof(credential, tokens);
    if (!candidate) return null;
    const verified = verifyAgentAuthProofDetails({
      raw: credential,
      candidateTokens: [candidate],
      method: req.method,
      path: getAgentAuthRequestPath(req),
      bodyText: credential.startsWith("v2.") ? challengeBodyText : bodyText,
      nowMs,
    });
    if (verified) (req as any).agentAuthVersion = verified.version;
    return verified?.token || null;
  };
  const token = verify(await getCandidateAgentTokens());
  if (token) return token;
  return verify(await db.getAgentAuthTokenCandidates({ force: true }));
}
