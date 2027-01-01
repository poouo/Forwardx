import assert from "node:assert/strict";
import test from "node:test";
import { isOpenWrtAgentHost, isWindowsAgentHost } from "./agentPlatform";

test("recognizes OpenWrt and LEDE OS release strings without matching ordinary Linux hosts", () => {
  assert.equal(isOpenWrtAgentHost("OpenWrt 24.10.0"), true);
  assert.equal(isOpenWrtAgentHost("LEDE Reboot 17.01"), true);
  assert.equal(isOpenWrtAgentHost("Debian GNU/Linux 12"), false);
  assert.equal(isOpenWrtAgentHost(null), false);
});

test("Windows upgrades are separate from Linux and OpenWrt", () => {
  for (const name of ["Windows 11 Pro", "Microsoft Windows Server 2022 (build 20348, amd64)", "Windows (build 26200, arm64)"]) {
    assert.ok(isWindowsAgentHost(name));
  }
  for (const name of ["Linux on Windows", "OpenWrt", "Debian", null]) assert.ok(!isWindowsAgentHost(name));
});
