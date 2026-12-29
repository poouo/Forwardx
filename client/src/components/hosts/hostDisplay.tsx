import { getFormatLocale, t as translateText } from "@/i18n";
import { hostRenewalCostSchema } from "@shared/hostRenewalCost";
const AGENT_UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
const HOST_METRICS_CACHE_PREFIX = "forwardx.hosts.metrics.";

function readJsonCache<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonCache(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Cached UI data is optional; ignore storage failures.
  }
}

export function readCachedHostMetrics(hostId: number | string) {
  const metrics = readJsonCache<any[]>(`${HOST_METRICS_CACHE_PREFIX}${hostId}`, []);
  return Array.isArray(metrics) ? metrics : [];
}

export function writeCachedHostMetrics(hostId: number | string, metrics: any[]) {
  writeJsonCache(`${HOST_METRICS_CACHE_PREFIX}${hostId}`, metrics.slice(0, 2));
}

export function metricLevel(value: number | null) {
  return value == null ? undefined : value >= 90 ? "critical" : value >= 75 ? "warning" : "normal";
}

export function metricUsageProgressClass(value: unknown, isOnline: boolean) {
  if (!isOnline) return "h-1.5 bg-muted [&>div]:bg-muted-foreground/40";
  const usage = Number(value || 0);
  if (usage >= 80) return "h-1.5 bg-muted [&>div]:bg-red-500";
  if (usage >= 50) return "h-1.5 bg-muted [&>div]:bg-amber-500";
  return "h-1.5 bg-muted [&>div]:bg-emerald-500";
}

export function formatBytes(bytes: number | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(Math.abs(num)) / Math.log(k)));
  return parseFloat((num / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

export function formatUptime(seconds: number | null | undefined): string {
  if (!seconds) return "-";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return translateText("{0}天 {1}小时", [d, h]);
  if (h > 0) return translateText("{0}小时 {1}分", [h, m]);
  return translateText("{0}分钟", [m]);
}

export function formatHostRenewalCost(amountCents: unknown, currency: unknown): string | null {
  if (amountCents == null || currency == null) return null;
  const cost = hostRenewalCostSchema.safeParse({ amountCents, currency });
  if (!cost.success) return null;
  return new Intl.NumberFormat(getFormatLocale(), {
    style: "currency",
    currency: cost.data.currency,
    currencyDisplay: "narrowSymbol",
    maximumFractionDigits: 2,
  }).format(cost.data.amountCents / 100);
}

function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

export function compareVersions(a: string | null | undefined, b: string | null | undefined) {
  const pa = normalizeVersion(a).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = normalizeVersion(b).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isAgentVersionBehind(version: string | null | undefined, target: string | null | undefined) {
  if (!version || !target) return false;
  return compareVersions(version, target) < 0;
}

export function AgentUpgradeProgress({host}:{host:any}) {
  if(!host.agentUpgradeId || host.agentUpgradeState==="cancelled") return null;
  const state=host.agentUpgradeState;
  const label=state==="waiting" ? translateText("等待上一入口恢复") : state==="timeout" || isAgentUpgradeTimedOut(host) ? translateText("超时未确认") : state==="rollback" ? translateText("已回退") : state==="confirmed" ? translateText("版本已确认") : translateText("升级中");
  const progress=host.agentRecoveryProgressAt && new Date(host.agentRecoveryProgressAt)>=new Date(host.agentUpgradeRequestedAt);
  return <span className="block basis-full break-words text-xs text-muted-foreground" title={host.agentUpgradeId}>{label} · v{host.agentUpgradeTargetVersion} · #{host.agentUpgradeId.slice(0,8)}
    {progress && <span className="block">{translateText("规则 {0}/{1} · 待处理动作 {2}",[host.agentReadyRules,host.agentExpectedRules,host.agentPendingActions])} · {new Date(host.agentRecoveryProgressAt).toLocaleString()}</span>}
  </span>;
}

export function isAgentUpgradeTimedOut(host: any) {
  if (!host?.agentUpgradeRequested || host.agentUpgradeState==="waiting" || !host.agentUpgradeRequestedAt) return false;
  const requestedAt = new Date(host.agentUpgradeRequestedAt).getTime();
  return Number.isFinite(requestedAt) && Date.now() - requestedAt > AGENT_UPGRADE_TIMEOUT_MS;
}

function isPrimaryAddressFallbackVisible(value: unknown) {
  const text = String(value || "").trim();
  return !!text && text !== "unknown" && !text.includes(":");
}

export function hostAddressLines(host: any) {
  const rows: Array<{ label: string; value: string }> = [];
  if (host.ipv4) rows.push({ label: "IPv4", value: host.ipv4 });
  if (host.ipv6) rows.push({ label: "IPv6", value: host.ipv6 });
  if (rows.length === 0 && host.ip && host.ip !== "unknown") rows.push({ label: "IP", value: host.ip });
  if (rows.length === 0) rows.push({ label: "IP", value: "-" });
  return rows;
}

export function hostPrimaryAddressLines(host: any) {
  const rows: Array<{ label: string; value: string }> = [];
  if (host.ipv4) rows.push({ label: "IPv4", value: host.ipv4 });
  if (rows.length === 0 && isPrimaryAddressFallbackVisible(host.ip)) rows.push({ label: "IP", value: host.ip });
  if (rows.length === 0) rows.push({ label: "IP", value: "-" });
  return rows;
}

export function agentDetectedIpText(host: any) {
  return hostAddressText(host);
}

export function hostAddressText(host: any) {
  const parts: string[] = [];
  if (host.ipv4) parts.push(`IPv4 ${host.ipv4}`);
  if (host.ipv6) parts.push(`IPv6 ${host.ipv6}`);
  if (parts.length === 0 && host.ip && host.ip !== "unknown") parts.push(`IP ${host.ip}`);
  return parts.join("  /  ") || "-";
}

export function hostPrimaryAddressText(host: any) {
  const rows = hostPrimaryAddressLines(host);
  return rows.map((row) => `${row.label} ${row.value}`).join("  /  ") || "-";
}

export function hostRegionText(host: any) {
  const parts = [host.geoCountryName || host.geoCountryCode, host.geoRegion]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  return parts.join(" / ");
}

export function HostRegionBadge({ host, compact = false }: { host: any; compact?: boolean }) {
  const countryCode = String(host.geoCountryCode || "").trim().toLowerCase();
  const flagUrl = /^[a-z]{2}$/.test(countryCode) ? `https://flagcdn.com/24x18/${countryCode}.png` : "";
  const fallbackCode = countryCode.toUpperCase();
  const regionText = hostRegionText(host);
  const hasGeo = !!(flagUrl || regionText);
  const title = hasGeo ? [fallbackCode, regionText].filter(Boolean).join(" ") : translateText("地区获取中");
  return (
    <span
      className={`inline-flex min-w-0 max-w-full shrink items-center gap-1 text-muted-foreground ${hasGeo ? "" : "opacity-70"} ${compact ? "text-[11px]" : "text-xs"}`}
      title={title}
    >
      {flagUrl && (
        <>
          <img
            src={flagUrl}
            alt={fallbackCode}
            loading="lazy"
            referrerPolicy="no-referrer"
            className={`${compact ? "h-3 w-4" : "h-3.5 w-5"} shrink-0 rounded-[2px] object-cover`}
            onError={(event) => {
              event.currentTarget.style.display = "none";
              const fallback = event.currentTarget.nextElementSibling as HTMLElement | null;
              if (fallback) fallback.style.display = "inline";
            }}
          />
          <span className="hidden shrink-0 font-mono leading-none">{fallbackCode}</span>
        </>
      )}
      <span className="min-w-0 truncate">{regionText || translateText("地区获取中")}</span>
    </span>
  );
}
