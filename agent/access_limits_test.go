package main

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRuleAccessConnectionCountersStackAndClearIndependently(t *testing.T) {
	account := connectionLimitSpec{UserID: 7, MaxConnections: 12, TCPPorts: []int{80, 81}, UDPPorts: []int{80}}
	rule := connectionLimitSpec{UserID: 7, RuleID: 7, MaxConnections: 3, TCPPorts: []int{80}, UDPPorts: []int{80}}
	specs, err := normalizedConnectionLimits([]connectionLimitSpec{rule, account})
	if err != nil || len(specs) != 2 || specs[0].RuleID != 0 {
		t.Fatalf("stacking: %+v %v", specs, err)
	}
	plan := connectionLimitPlan(specs, connectionLimitSnapshot{})
	for _, match := range []string{"tcp dport { 80, 81 } jump user_7_limit_12", "tcp dport { 80 } jump rule_7_limit_3",
		"udp dport { 80 } jump user_7_limit_12", "udp dport { 80 } jump rule_7_limit_3"} {
		if !strings.Contains(plan, match) {
			t.Fatalf("missing %s: %s", match, plan)
		}
	}
	current := connectionLimitSnapshot{exists: true, chains: map[string]bool{"user_7_limit_12": true, "rule_7_limit_3": true},
		rules: map[string][]string{"user_7_limit_12": {"fwx-user_7_limit_12"}}}
	plan = connectionLimitPlan(specs[:1], current)
	if !strings.Contains(plan, "delete chain inet "+connectionLimitTable+" rule_7_limit_3") ||
		strings.Contains(plan, "flush chain inet "+connectionLimitTable+" user_7_limit_12") {
		t.Fatalf("rule cleanup touched account counter: %s", plan)
	}
	for _, invalid := range []connectionLimitSpec{
		rule, {UserID: 7, RuleID: -1}, {UserID: 7, RuleID: 8, MaxConnections: 1000001},
		{UserID: 7, RuleID: 8, MaxConnections: 2, TCPPorts: []int{80}},
		{UserID: 8, MaxConnections: 2, TCPPorts: []int{80}},
	} {
		if _, err := normalizedConnectionLimits([]connectionLimitSpec{rule, invalid}); err == nil {
			t.Fatalf("accepted conflicting policy: %+v", invalid)
		}
	}
}

func TestRuleAccessIPSlotsRequireBothPolicies(t *testing.T) {
	specs, err := normalizeIPAccessLimits([]ipAccessLimitSpec{
		{UserID: 1, RuleID: 2, MaxIPs: 2, TCPPorts: []int{81}},
		{UserID: 1, RuleID: 1, MaxIPs: 1, TCPPorts: []int{80}},
		{UserID: 1, MaxIPs: 2, TCPPorts: []int{80, 81}},
		{UserID: 2, RuleID: 3, MaxIPs: 1, TCPPorts: []int{82}},
	})
	if err != nil {
		t.Fatal(err)
	}
	line := func(ip, port int) string {
		return fmt.Sprintf("ipv4 2 tcp 6 120 ESTABLISHED src=192.0.2.%d dst=198.51.100.1 sport=12000 dport=%d packets=10 bytes=600 src=198.51.100.1 dst=192.0.2.%d sport=%d dport=12000 packets=10 bytes=600 [ASSURED]\n", ip, port, ip, port)
	}
	raw := line(1, 80) + line(2, 80) + line(3, 81) + line(4, 81) + line(1, 80) + line(5, 82)
	flows, err := scanIPLimitFlows(strings.NewReader(raw), specs, map[string]bool{"198.51.100.1": true})
	if err != nil || len(flows) != 5 {
		t.Fatalf("flow accounting: %v %v", flows, err)
	}
	state := ipLimitState{}
	state.configure(specs)
	now := time.Unix(1000, 0)
	state.observe(flows, now)
	policies := state.observe(flows, now.Add(6*time.Second))
	// .2 was blocked by rule 1, so .3 can take the second account slot.
	// .4 was blocked by the account, so rule 2 still has only one client.
	want := [][]string{{"192.0.2.1", "192.0.2.3"}, {"192.0.2.1"}, {"192.0.2.3"}, {"192.0.2.5"}}
	for i, ips := range want {
		if !reflect.DeepEqual(policies[i].IPs, ips) {
			t.Fatalf("policy %d: %+v", i, policies)
		}
	}
	dispatch, rules := ipLimitRules(policies, false)
	if len(rules[dispatch]) != 5 || len(rules) != 5 || ipLimitSetName(specs[0].scope(), false) == ipLimitSetName(specs[1].scope(), false) {
		t.Fatalf("shared IP sets or dispatch chains: %+v", rules)
	}
	state.configure(specs[:1])
	if p := state.policies(); len(p) != 1 || !reflect.DeepEqual(p[0].IPs, want[0]) {
		t.Fatalf("account slots reset: %+v", p)
	}
	if p := state.observe(nil, now.Add(17*time.Second)); len(p[0].IPs) != 0 {
		t.Fatal("stale account slots")
	}
}
