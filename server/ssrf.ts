import { lookup } from "dns/promises";
import { isIP } from "net";
import type { Agent, Dispatcher } from "undici";

type SafeOutboundOptions = {
  allowPrivate?: boolean;
  purpose?: string;
};

function blockedHostError(purpose: string, host: string) {
  return new Error(`${purpose} 不允许访问受限地址 ${host}`);
}

function normalizeHost(host: string) {
  return String(host || "").trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

function isRestrictedIPv4(value: string, allowPrivate: boolean) {
  const parts = value.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 2) return true;
  if (a === 192 && b === 88 && parts[2] === 99) return true;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (allowPrivate) return false;
  return a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function isRestrictedIPv6(value: string, allowPrivate: boolean) {
  const ip = value.toLowerCase();
  if (ip === "::" || ip === "::1" || ip.startsWith("::ffff:")) return true;
  if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb") || ip.startsWith("ff")) return true;
  if (ip.startsWith("2001:db8")) return true;
  return !allowPrivate && (ip.startsWith("fc") || ip.startsWith("fd"));
}

export function isRestrictedIp(value: string, allowPrivate: boolean) {
  const version = isIP(value);
  if (version === 4) return isRestrictedIPv4(value, allowPrivate);
  if (version === 6) return isRestrictedIPv6(value, allowPrivate);
  return true;
}

export async function assertSafeOutboundHost(rawHost: string, options: SafeOutboundOptions = {}) {
  const purpose = options.purpose || "此请求";
  const host = normalizeHost(rawHost);
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw blockedHostError(purpose, host || "-");
  }
  const allowPrivate = options.allowPrivate === true;
  if (isIP(host)) {
    if (isRestrictedIp(host, allowPrivate)) throw blockedHostError(purpose, host);
    return;
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`${purpose} 无法解析目标地址 ${host}`);
  }
  if (records.length === 0 || records.some((record) => isRestrictedIp(record.address, allowPrivate))) {
    throw blockedHostError(purpose, host);
  }
}

export async function assertSafeOutboundUrl(rawUrl: string, options: SafeOutboundOptions = {}) {
  let url: URL;
  try {
    url = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`${options.purpose || "此请求"} 地址无效`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${options.purpose || "此请求"} 仅支持 HTTP/HTTPS 地址`);
  }
  if (url.username || url.password) {
    throw new Error(`${options.purpose || "此请求"} 不允许 URL 内嵌账号信息`);
  }
  await assertSafeOutboundHost(url.hostname, options);
  return url;
}

const pluginDispatchers = new Map<boolean, Promise<Agent>>();

function pluginDispatcher(allowPrivate: boolean) {
  const existing = pluginDispatchers.get(allowPrivate);
  if (existing) return existing;
  const dispatcher = import("undici").then(({ Agent }) => new Agent({ connect: {
    lookup(hostname, options, callback) {
      void lookup(hostname, { all: true, verbatim: true }).then((records) => {
        if (!records.length || records.some(({ address }) => isRestrictedIp(address, allowPrivate))) {
          callback(blockedHostError("插件 HTTP 请求", hostname), "", 4);
          return;
        }
        const matching = options.family ? records.filter(({ family }) => family === options.family) : records;
        if (!matching.length) callback(new Error(`目标地址没有所需的 IP 协议`), "", 4);
        else if (options.all) callback(null, matching);
        else callback(null, matching[0].address, matching[0].family);
      }, (error) => callback(error, "", 4));
    },
  } }));
  pluginDispatchers.set(allowPrivate, dispatcher);
  return dispatcher;
}

export async function fetchSafePluginHttpUrl(rawUrl: string, options: RequestInit = {}, maxRedirects = 0) {
  const allowPrivate = /^(1|true|yes|on)$/i.test(String(process.env.FORWARDX_ALLOW_PRIVATE_PLUGIN_HTTP || ""));
  const dispatcher = await pluginDispatcher(allowPrivate);
  const request: RequestInit & { dispatcher: Dispatcher } = { ...options, redirect: "manual", dispatcher };
  let current = rawUrl;
  for (let redirects = 0; ; redirects++) {
    request.signal?.throwIfAborted();
    const url = await assertSafeOutboundUrl(current, { allowPrivate, purpose: "插件 HTTP 请求" });
    const response = await fetch(url, request);
    if (!maxRedirects || ![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects >= maxRedirects) throw new Error("插件下载重定向次数过多或地址无效");
    const next = new URL(location, url);
    if (url.protocol === "https:" && next.protocol !== "https:") throw new Error("插件下载不允许从 HTTPS 重定向到 HTTP");
    current = next.href;
  }
}
