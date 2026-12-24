import assert from "node:assert/strict";
import test from "node:test";
import { tunnelConnectionBadgeClass } from "./tunnelConnectionBadge";

test("tunnel connection methods use distinct semantic protocol colors", () => {
  assert.match(tunnelConnectionBadgeClass("nat"), /chart-1/);
  assert.match(tunnelConnectionBadgeClass("reverse"), /chart-4/);
});
