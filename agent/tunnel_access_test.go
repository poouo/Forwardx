package main

import (
	"net"
	"testing"
)

func TestGuardIPHashPreservesSourceAcrossProtocols(t *testing.T) {
	r := guardRule{TargetIP: "127.0.0.1", TunnelID: 1, hashLoopback: true}
	addr := &net.TCPAddr{IP: net.ParseIP("192.0.2.8"), Port: 50501}
	a := guardBackendDialer(r, addr, false).LocalAddr.(*net.TCPAddr).IP
	b := guardBackendDialer(r, &net.UDPAddr{IP: addr.IP, Port: 50502}, true).LocalAddr.(*net.UDPAddr).IP
	if !a.IsLoopback() || !a.Equal(b) {
		t.Fatalf("unstable loopback mapping %s %s", a, b)
	}
	addr.IP = net.ParseIP("192.0.2.9")
	if a.Equal(guardBackendDialer(r, addr, false).LocalAddr.(*net.TCPAddr).IP) {
		t.Fatal("distinct clients collapsed")
	}
	r.hashLoopback = false
	if guardBackendDialer(r, addr, false).LocalAddr != nil {
		t.Fatal("ordinary connections should use default local address")
	}
}

func TestReverseFXPGroupStatusIncludesBusinessRules(t *testing.T) {
	resetActionStatusReportsForTest()
	defer resetActionStatusReportsForTest()
	group := &fxpSpec{Role: "reverse-entry-group", Reverse: true, TunnelID: 8, Entries: []fxpSpec{
		{TunnelID: 8, RuleID: 3, ListenPort: 12000, Protocol: "both", TargetPort: 80},
		{TunnelID: 7, RuleID: 4, ListenPort: 12001},
	}}
	enqueueActionStatusReport(Config{}, action{StatusType: "tunnel", Op: "apply", TunnelID: 8, Fxp: group, IssuedAt: 5}, true, "")
	reports := takeActionStatusReports(actionStatusBatchSize)
	if len(reports) != 2 {
		t.Fatalf("got %d reports", len(reports))
	}
	p := reports[0].payload
	if p.RuleID != 3 || p.TunnelID != 8 || p.IssuedAt != 5 || p.SourcePort != 12000 || !p.IsRunning || p.StatusType != "rule" {
		t.Fatalf("wrong rule report %+v", p)
	}
	if reports[1].payload.StatusType != "tunnel" {
		t.Fatal("missing tunnel status")
	}
}
