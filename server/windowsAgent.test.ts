import { strict as assert } from "node:assert";
import { test } from "node:test";
import { windowsRuleError, windowsTunnelError } from "./windowsAgent";

test("Windows allows single forward GOST and ForwardX tunnels", () => {
  for (const mode of ["tls", "tcp", "wss", "mtls", "mtcp", "mwss"]) {
    assert.equal(windowsTunnelError({ mode, udpOverTcp: 0 }), "");
  }
  for (const forwardxVersion of ["v1", "v2", "v3"]) {
    assert.equal(windowsTunnelError({ mode: "forwardx", forwardxVersion }), "");
  }
  assert.equal(windowsRuleError({ forwardType: "gost", tunnelId: 7 }), "");
  assert.equal(windowsRuleError({ forwardType: "gost" }), "");
});

test("Windows rejects unsupported transports and topology on either endpoint", () => {
  const tunnel = { mode: "forwardx", forwardxVersion: "v2" };
  assert.match(windowsTunnelError({ ...tunnel, udpOverTcp: 1 }), /Mimic/);
  assert.match(windowsTunnelError({ ...tunnel, tcpFastOpen: true }), /Fast Open/);
  assert.ok(windowsTunnelError({ mode: "nginx" }));
  assert.equal(windowsTunnelError(tunnel, true), "");
  assert.ok(windowsTunnelError(tunnel, true, 2));
  assert.ok(windowsTunnelError({ ...tunnel, connectionDirection: "reverse", loadBalanceEnabled: true }));
  for (const option of [
    { connectionDirection: "nat" }, { connectionDirection: "reverse" },
    { entryGroupId: 2 }, { exitGroupId: 2 }, { loadBalanceEnabled: 1 },
  ]) {
    assert.equal(windowsTunnelError({ ...tunnel, ...option }), "");
    assert.match(windowsTunnelError({ ...tunnel, ...option }, false, 2), /更新/);
  }
  assert.ok(windowsRuleError({ forwardType: "gost", tunnelId: 2 }, true));
  assert.ok(windowsRuleError({ forwardType: "iptables" }));
  assert.ok(windowsRuleError({ forwardType: "gost", udpOverTcp: 1 }));
});
