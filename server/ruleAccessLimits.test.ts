import assert from "node:assert/strict";
import test from "node:test";
import { connectionLimitSpecs } from "./connectionLimits";
import { ipAccessLimitSpecs } from "./ipAccessLimits";
import { gateRuleAccessLimits, lacksRuleAccessSupport, recordRuleAccessSupport } from "./ruleAccessLimits";

const rules = [
  { id: 7, userId: 7, sourcePort: 12001, protocol: "both", maxConnections: 8, maxIPs: 2 },
  { id: 8, userId: 7, sourcePort: 12002, protocol: "udp", maxConnections: 5, maxIPs: 1 },
  { id: 9, userId: 7, sourcePort: 12003, protocol: "tcp" },
];

test("account and rule limits coexist, even when the user and rule IDs match", () => {
  assert.deepEqual(connectionLimitSpecs(rules, () => ({ maxConnections: 10 })), [
    { userId: 7, maxConnections: 10, tcpPorts: [12001, 12003], udpPorts: [12001, 12002] },
    { userId: 7, ruleId: 7, maxConnections: 8, tcpPorts: [12001], udpPorts: [12001] },
    { userId: 7, ruleId: 8, maxConnections: 5, tcpPorts: [], udpPorts: [12002] },
  ]);
  assert.deepEqual(ipAccessLimitSpecs(rules, () => ({ maxIPs: 0 })), [
    { userId: 7, ruleId: 7, maxIPs: 2, tcpPorts: [12001], udpPorts: [12001] },
    { userId: 7, ruleId: 8, maxIPs: 1, tcpPorts: [], udpPorts: [12002] },
  ]);
});

test("entry group members share one logical rule on a host", () => {
  const group = [21, 22].map(id => ({ ...rules[0], id, forwardGroupRuleId: 15 }));
  assert.deepEqual(ipAccessLimitSpecs(group, () => ({ maxIPs: 4 })), [
    { userId: 7, maxIPs: 4, tcpPorts: [12001], udpPorts: [12001] },
    { userId: 7, ruleId: 15, maxIPs: 2, tcpPorts: [12001], udpPorts: [12001] },
  ]);
});

test("an older Agent pauses only affected entry listeners until it reports support", () => {
  recordRuleAccessSupport(3, false);
  assert.equal(lacksRuleAccessSupport(3), true);
  assert.deepEqual(gateRuleAccessLimits(rules, false, new Set([7, 9])), [
    { ...rules[0], isEnabled: false, resourceAccessDenied: true }, rules[1], rules[2],
  ]);
  recordRuleAccessSupport(3, true);
  assert.equal(lacksRuleAccessSupport(3), false);
  assert.equal(gateRuleAccessLimits(rules, true), rules);
});
