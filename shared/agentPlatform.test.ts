import assert from "node:assert/strict";
import test from "node:test";
import { isOpenWrtAgentHost } from "./agentPlatform";

test("recognizes OpenWrt and LEDE OS release strings without matching ordinary Linux hosts", () => {
  assert.equal(isOpenWrtAgentHost("OpenWrt 24.10.0"), true);
  assert.equal(isOpenWrtAgentHost("LEDE Reboot 17.01"), true);
  assert.equal(isOpenWrtAgentHost("Debian GNU/Linux 12"), false);
  assert.equal(isOpenWrtAgentHost(null), false);
});
