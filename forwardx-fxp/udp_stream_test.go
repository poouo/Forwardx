package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"testing"
	"time"
)

func streamTestSocket(t testing.TB) *net.UDPConn {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestUDPStreamAcceptsCloseAndDeliversEOF(t *testing.T) {
	left, right := streamTestSocket(t), streamTestSocket(t)
	cfg := config{Key: "test", TunnelID: 1, RuleID: 2, TransportVersion: "v2udp"}
	budget := newDefaultFXPUDPQueueRuleBudget()
	sender, err := newUDPStreamConn(left, right.LocalAddr().(*net.UDPAddr), cfg, 3, budget, true)
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	receiver, err := newUDPStreamConn(right, left.LocalAddr().(*net.UDPAddr), cfg, 3, budget, false)
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	// Lose the last data packet. Closing must drain the tail repair so
	// the receiver can still deliver the data before EOF.
	if _, err := sender.Write([]byte("tail")); err != nil {
		t.Fatal(err)
	}
	sender.Close()
	right.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, fecWideWire)
	for {
		n, src, err := right.ReadFromUDP(buf)
		if err != nil {
			t.Fatal(err)
		}
		p, err := receiver.opener.openPacket(buf[:n])
		if err != nil {
			t.Fatal(err)
		}
		if p.payload[1] == fecData && binary.BigEndian.Uint64(p.payload[fecHeader:]) == 1 {
			continue
		}
		receiver.fec.accept(p, src)
		receiver.recvMu.Lock()
		eof := receiver.readErr == io.EOF
		receiver.recvMu.Unlock()
		if eof {
			break
		}
	}
	got, err := io.ReadAll(receiver)
	if err != nil || string(got) != "tail" {
		t.Fatalf("got %q err %v", got, err)
	}
	receiver.Close()
	if budget.usedBytes() != 0 {
		t.Fatal("FEC budget leaked")
	}
}

func TestUDPStreamFECRecoveryAndPaths(t *testing.T) {
	listener := streamTestSocket(t)
	cfg := config{Key: "test", TunnelID: 7, RuleID: 18, TransportVersion: "v2udp", Protocol: "tcp"}
	budget := newDefaultFXPUDPQueueRuleBudget()
	server := newUDPStreamServer(listener, cfg, func(int) *fxpUDPQueueRuleBudget { return budget })
	defer server.close()
	var ports udpStreamPorts
	dial := func() *udpStreamConn {
		s, err := ports.attach(cfg, listener.LocalAddr().(*net.UDPAddr))
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	client := dial()
	defer client.Close()
	other := dial()
	defer other.Close()
	if other.conn != client.conn || !client.fec.multipath {
		t.Fatal("expected shared multipath sockets")
	}
	other.fail(net.ErrClosed)
	listener.SetReadDeadline(time.Now().Add(4 * time.Second))
	wire := make([]byte, fecWideWire)
	var peer *udpStreamConn
	var initial []byte
	var initialAddr *net.UDPAddr
	paths := map[int]bool{}
	read := func(drop bool) {
		t.Helper()
		n, src, err := listener.ReadFromUDP(wire)
		if err != nil {
			t.Fatal(err)
		}
		p, err := openFXPUDPPacket(wire[:n], cfg.Key)
		if err != nil {
			t.Fatal(err)
		}
		if p.payload[1] == fecData || p.payload[1] == fecDataRepair {
			if drop {
				return
			}
			paths[src.Port] = true
		}
		s, err := server.handlePacket(wire[:n], src)
		if err != nil {
			t.Fatal(err)
		}
		if s != nil {
			if peer != nil {
				t.Fatal("port change created a second session")
			}
			peer = s
			initial, initialAddr = bytes.Clone(wire[:n]), src
		}
	}
	if _, err := client.Write([]byte("first")); err != nil {
		t.Fatal(err)
	}
	// Drop all originals. Admission and delivery must work on parity alone.
	for peer == nil {
		read(true)
	}
	peer.SetDeadline(time.Now().Add(4 * time.Second))
	check := func(c *udpStreamConn, want []byte) {
		t.Helper()
		got := make([]byte, len(want))
		if _, err := io.ReadFull(c, got); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("stream mismatch: %v", err)
		}
	}
	check(peer, []byte("first"))
	peer.fec.mu.Lock()
	recovered := peer.fec.recovered
	peer.fec.mu.Unlock()
	if recovered == 0 {
		t.Fatal("no FEC recovery")
	}
	// Give the probe replies a chance to return, then check actual source
	// ports carrying data, excluding probes, reports and parity.
	for i := 0; i < 12 && len(paths) < fecPathCount; i++ {
		want := bytes.Repeat([]byte{byte(i)}, 8*udpStreamChunkSize)
		if _, err := client.Write(want); err != nil {
			t.Fatal(err)
		}
		for {
			peer.recvMu.Lock()
			ready := peer.readBuf.Len() >= len(want)
			peer.recvMu.Unlock()
			if ready {
				break
			}
			read(false)
		}
		check(peer, want)
		time.Sleep(5 * time.Millisecond)
	}
	if len(paths) != fecPathCount {
		t.Fatalf("data used %d ports", len(paths))
	}
	// Prove that the return direction is protected too.
	peer.fec.mu.Lock()
	write := peer.fec.sendWire
	peer.fec.sendWire = func(frame []byte) {
		if frame[1] != fecData && frame[1] != fecDataRepair {
			write(frame)
		}
	}
	peer.fec.mu.Unlock()
	client.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := peer.Write([]byte("reply")); err != nil {
		t.Fatal(err)
	}
	check(client, []byte("reply"))
	client.fec.mu.Lock()
	recovered = client.fec.recovered
	client.fec.mu.Unlock()
	if recovered == 0 {
		t.Fatal("return path did not use FEC")
	}
	server.remove(peer)
	if duplicate, err := server.handlePacket(initial, initialAddr); err != nil || duplicate != nil {
		t.Fatal("late parity reopened a closed stream")
	}
	client.Close()
	if ports.base != nil || budget.usedBytes() != 0 {
		t.Fatal("stream resources leaked")
	}
}

func TestUDPStreamTCPRelay(t *testing.T) {
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		conn, err := target.Accept()
		if err == nil {
			defer conn.Close()
			io.Copy(conn, conn)
		}
	}()
	exit, relay := streamTestSocket(t), streamTestSocket(t)
	cfg := config{Key: "out", TunnelID: 77, TransportVersion: "v2udp", Protocol: "tcp"}
	selector := func(c *net.UDPConn, key string) *exitEndpointSelector {
		return newExitEndpointSelector(nil, exitEndpoint{Host: "127.0.0.1", Port: c.LocalAddr().(*net.UDPAddr).Port, Key: key}, "")
	}
	middle := cfg
	middle.Key, middle.RelayKey = "in", "out"
	entry := middle
	entry.RuleID = 13
	entry.TargetIP = "127.0.0.1"
	entry.TargetPort = target.Addr().(*net.TCPAddr).Port
	done := make(chan error, 2)
	go func() { done <- serveExitUDPDirect(exit, cfg) }()
	go func() { done <- serveRelayUDPDirect(relay, middle, selector(exit, "out")) }()
	defer func() {
		relay.Close()
		exit.Close()
		for i := 0; i < 2; i++ {
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Error("shutdown timed out")
			}
		}
	}()
	client, plain := v3TestTCPPair(t)
	errs := make(chan error, 1)
	go func() { errs <- handleEntryTCPOverUDP(plain, entry, selector(relay, "in"), nil, nil) }()
	client.SetDeadline(time.Now().Add(6 * time.Second))
	want := bytes.Repeat([]byte("stream over fec"), 18000)
	if _, err := client.Write(want); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(want))
	if n, err := io.ReadFull(client, got); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("echo n=%d err=%v", n, err)
	}
	client.Close()
	select {
	case err := <-errs:
		if err != nil && !isClosedErr(err) {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("entry did not close")
	}
}

func TestUDPStreamSlowReaderResumesACK(t *testing.T) {
	left, right := streamTestSocket(t), streamTestSocket(t)
	cfg := config{Key: "test", TunnelID: 1, RuleID: 2, TransportVersion: "v2udp"}
	receiver, err := newUDPStreamConn(right, left.LocalAddr().(*net.UDPAddr), cfg, 3, newDefaultFXPUDPQueueRuleBudget(), false)
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	var ack uint64
	receiver.fec.sendWire = func(frame []byte) {
		if frame[1] == fecStreamAck {
			ack = binary.BigEndian.Uint64(frame[4:])
		}
	}
	const limit = udpStreamReadLimit / udpStreamChunkSize
	var chunk [8 + udpStreamChunkSize]byte
	for seq := 1; seq <= limit+udpStreamWindow-1; seq++ {
		binary.BigEndian.PutUint64(chunk[:], uint64(seq))
		receiver.deliver(chunk[:])
	}
	if ack != limit-1 {
		t.Fatalf("slow reader acknowledged %d chunks", ack)
	}
	if _, err := io.ReadFull(receiver, make([]byte, udpStreamReadLimit)); err != nil {
		t.Fatal(err)
	}
	if ack != limit+udpStreamWindow-1 {
		t.Fatalf("ACK did not resume at %d", ack)
	}
}

func TestUDPStreamRejectsInvalidFirstPacket(t *testing.T) {
	conn := streamTestSocket(t)
	addr := conn.LocalAddr().(*net.UDPAddr)
	cfg := config{Key: "test", TunnelID: 1, RuleID: 2, TransportVersion: "v2udp"}
	server := newUDPStreamServer(conn, cfg, func(int) *fxpUDPQueueRuleBudget { t.Fatal("unexpected allocation"); return nil })
	defer server.close()
	for _, tc := range []struct {
		kind  byte
		key   string
		frame byte
	}{
		{fxpUDPTypeStreamReturn, "test", fecData},
		{fxpUDPTypeData, "test", fecData},
		{fxpUDPTypeStreamFEC, "wrong-key", fecData},
		{fxpUDPTypeStreamFEC, "test", fecStreamAck},
	} {
		wire, err := sealFXPUDPPacket(fxpUDPPacket{packetType: tc.kind, tunnelID: 1, ruleID: 2, sessionID: 3, sequence: 1, payload: fecFrame(tc.frame, 1, 0, 0, make([]byte, 32))}, tc.key)
		if err != nil {
			t.Fatal(err)
		}
		if stream, _ := server.handlePacket(wire, addr); stream != nil || len(server.sessions) != 0 {
			t.Fatal("invalid packet created stream")
		}
	}
}
