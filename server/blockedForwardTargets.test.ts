import assert from "node:assert/strict";
import test from "node:test";
import { blockedForwardTargetsSchema, blockedTargetMatcher, gateBlockedTargets } from "./blockedForwardTargets";

test("only exact configured endpoints match, including equivalent IPv6 and names", () => {
  const saved = blockedForwardTargetsSchema.parse(" Example.ORG.:8388\nexample.org:8388\r\n[2001:0db8::1]:443\n192.0.2.1:443");
  assert.equal(saved, "example.org:8388\n[2001:db8::1]:443\n192.0.2.1:443");
  const matches = blockedTargetMatcher(saved);
  assert.ok(matches({targetIp:"EXAMPLE.org",targetPort:8388}));
  assert.ok(matches({targetIp:"2001:db8:0:0::1",targetPort:443}));
  assert.ok(!matches({targetIp:"example.org",targetPort:443}));
  assert.ok(!matches({targetIp:"www.example.org",targetPort:8388}));
  assert.ok(!matches({targetIp:"192.0.2.11",targetPort:443}));
  for (const entry of ["*:443","example.org","[::1]:65536","bad:0","192.0.2.999:443","ss://invalid:80"]) {
    assert.ok(!blockedForwardTargetsSchema.safeParse(entry).success, entry);
  }
});

test("an enabled backup is checked without changing stored enablement or unrelated rules", () => {
  const target = { targetIp:"192.0.2.1",targetPort:8388 };
  const rule = {isEnabled:true, targetIp:"192.0.2.2",targetPort:8388,failoverEnabled:1,failoverTargets:JSON.stringify([target])};
  const other = {...rule,failoverEnabled:0};
  const [blocked, allowed] = gateBlockedTargets([rule,other],blockedTargetMatcher("192.0.2.1:8388"));
  assert.equal(blocked.isEnabled,false);
  assert.equal(rule.isEnabled,true);
  assert.equal(allowed,other);
  assert.equal(blockedTargetMatcher(null)(rule),false);
});
