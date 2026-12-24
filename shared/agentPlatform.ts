/** Detect OpenWrt-family Agent hosts from the OS release string reported at registration. */
export function isOpenWrtAgentHost(osInfo: unknown): boolean {
  return /openwrt|lede/i.test(String(osInfo || ""));
}
