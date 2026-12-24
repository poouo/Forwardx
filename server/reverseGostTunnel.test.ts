import assert from "node:assert/strict";
import { test } from "node:test";
import {
  reverseGostChain,
  reverseGostHealthProbe,
  reverseGostListener,
} from "./reverseGostTunnel";

test("reverse GOST plans preserve each supported transport on both peers", () => {
  const files = { certFile: "/run/forwardx/reverse.pem", keyFile: "/run/forwardx/reverse.key" };
  for (const mode of ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]) {
    const tunnel = { id: 31, secret: "test-secret", reverseListenPort: 24031, mode };
    const listener = reverseGostListener(tunnel, files);
    const chain = reverseGostChain(tunnel, "chain", "rule-1", "127.0.0.1:0", files.certFile);
    assert.equal(listener.listener.type, mode);
    const dialer = chain.hops[0]!.nodes[0]!.dialer;
    assert.equal(dialer.type, mode);
    if (mode === "tcp") {
      assert.equal("tls" in listener.listener, false);
      assert.equal("tls" in dialer, false);
      assert.equal("caFile" in reverseGostHealthProbe(tunnel, "/run/forwardx"), false);
    } else {
      assert.deepEqual(listener.listener.tls, files);
      assert.equal(dialer.tls?.serverName, "forwardx-reverse.invalid");
      assert.ok(reverseGostHealthProbe(tunnel, "/run/forwardx").caFile);
    }
  }
});
