package main

import (
	"context"
	"io"
	"net"
	"testing"
	"time"
)

func chainEchoExit(t *testing.T, id int) chainExitTarget {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	udp, err := net.ListenPacket("udp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { udp.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				var buf [1]byte
				for {
					if _, err := io.ReadFull(c, buf[:]); err != nil {
						return
					}
					if _, err := c.Write([]byte{byte(id)}); err != nil {
						return
					}
				}
			}()
		}
	}()
	go func() {
		var data [8]byte
		for {
			_, addr, err := udp.ReadFrom(data[:])
			if err != nil {
				return
			}
			udp.WriteTo([]byte{byte(id)}, addr)
		}
	}()
	return chainExitTarget{HostID: id, TargetIP: "127.0.0.1", TargetPort: ln.Addr().(*net.TCPAddr).Port}
}

func TestChainExitPoolForwardsTCPAndUDP(t *testing.T) {
	a, b := chainEchoExit(t, 1), chainEchoExit(t, 2)
	rule := guardRule{RuleID: 71243, Protocol: "both", BindAddress: "127.0.0.1", TargetIP: a.TargetIP, TargetPort: a.TargetPort, ChainExitPool: &chainExitSpec{Strategy: "round_robin", Targets: []chainExitTarget{a, b}}}
	s := newProtocolGuardServer(rule)
	tcp, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.tcpLn = tcp
	defer s.close()
	udp, err := net.ListenPacket("udp4", tcp.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s.udpConn = udp
	go s.serveTCP(Config{})
	go s.serveUDP()
	dial := func(network string) net.Conn {
		c, err := net.DialTimeout(network, tcp.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	exchange := func(c net.Conn, want byte) {
		t.Helper()
		c.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := c.Write([]byte{42}); err != nil {
			t.Fatal(err)
		}
		var buf [1]byte
		if _, err := io.ReadFull(c, buf[:]); err != nil || buf[0] != want {
			t.Fatalf("%s reply %v want %v err %v", c.LocalAddr().Network(), buf, want, err)
		}
	}
	c1, u1 := dial("tcp"), dial("udp")
	exchange(c1, 1)
	exchange(u1, 1)
	exchange(dial("tcp"), 2)
	exchange(dial("udp"), 2)
	exchange(u1, 1)
	rule.ChainExitPool = &chainExitSpec{Strategy: "fallback", Targets: []chainExitTarget{b}}
	s.exits.update(rule)
	exchange(c1, 1) // in-flight TCP is not reset
	exchange(u1, 2) // removed UDP destination is no longer eligible
	exchange(dial("tcp"), 2)
	rule.ChainExitPool = &chainExitSpec{}
	s.exits.update(rule)
	for _, udp := range []bool{false, true} {
		if c, _, err := s.dialGuard(context.Background(), u1.LocalAddr(), "", udp); err == nil {
			c.Close()
			t.Fatal("empty pool fell back to direct target")
		}
	}
}

func TestChainExitStrategies(t *testing.T) {
	a, b := chainEchoExit(t, 1), chainEchoExit(t, 2)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	down := chainExitTarget{HostID: 3, TargetIP: "127.0.0.1", TargetPort: ln.Addr().(*net.TCPAddr).Port}
	ln.Close()
	rule := guardRule{ChainExitPool: &chainExitSpec{Strategy: "fallback", Targets: []chainExitTarget{down, a, b}}}
	s := newProtocolGuardServer(rule)
	defer s.close()
	c, target, err := s.dialGuard(context.Background(), &net.TCPAddr{}, "192.0.2.1", false)
	if err != nil || target != a {
		t.Fatalf("fallback %v err %v", target, err)
	}
	c.Close()
	for _, strategy := range []string{"none", "ip_hash", "random", "latency", "fallback"} {
		rule.ChainExitPool = &chainExitSpec{Strategy: strategy, Targets: []chainExitTarget{a, b}}
		s.exits.update(rule)
		for _, network := range []int{0, 1} {
			s.exits.report(a, network, 200*time.Millisecond, false)
			s.exits.report(b, network, 10*time.Millisecond, false)
			pick := func() chainExitTarget { return s.exits.candidates(network, "192.0.2.11")[0] }
			first := pick()
			if strategy == "latency" && first != b || strategy == "none" && len(s.exits.candidates(network, "")) != 1 || strategy == "fallback" && first != a {
				t.Fatalf("strategy %s %v", strategy, first)
			}
			for i := 0; i < 25; i++ {
				p := pick()
				if (p != a && p != b) || (strategy == "ip_hash" && p != first) {
					t.Fatalf("invalid choice for %s", strategy)
				}
			}
		}
	}
}
