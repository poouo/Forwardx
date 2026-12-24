import { normalizeHostIp } from "./hostAddresses";

/** Syntax only. A private DNS name may resolve exclusively on the exit Agent. */
export function isValidTargetHost(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const host = value.trim();
  if (!host || host.length > 253) return false;
  if (host.includes(":")) return !!normalizeHostIp(host, "ipv6");
  // Never reinterpret a malformed IP as a DNS name or an octal IPv4 literal.
  if (/^[0-9.]+$/.test(host)) return normalizeHostIp(host, "ipv4") === host;
  return host.split(".").every(label =>
    label.length <= 63 && /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(label)
  );
}
