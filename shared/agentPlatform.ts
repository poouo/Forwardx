/** Detect OpenWrt-family Agent hosts from the OS release string reported at registration. */
export function isOpenWrtAgentHost(osInfo: unknown): boolean {
  return /openwrt|lede/i.test(String(osInfo || ""));
}

export function isWindowsAgentHost(osInfo: unknown): boolean {
  return /^(?:Microsoft\s+)?Windows\b/i.test(String(osInfo || "").trim());
}
