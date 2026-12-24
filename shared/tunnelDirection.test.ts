import assert from "node:assert/strict";
import test from "node:test";
import { isReverseTunnel, tunnelConnectionMethod, TUNNEL_CONNECTION_LABELS, TUNNEL_CONNECTION_METHODS } from "./tunnelDirection";

test("tunnel method defaults to standard and preserves legacy reverse selections", () => {
  assert.equal(tunnelConnectionMethod({}), "forward");
  assert.equal(isReverseTunnel(null), false);
  assert.deepEqual(TUNNEL_CONNECTION_METHODS.map(method => TUNNEL_CONNECTION_LABELS[method]), ["常规连接", "内网穿透", "反向连接"]);
  for (const connectionDirection of TUNNEL_CONNECTION_METHODS) {
    assert.equal(tunnelConnectionMethod({ connectionDirection }), connectionDirection);
    assert.equal(isReverseTunnel({ connectionDirection }), connectionDirection !== "forward");
  }
});
