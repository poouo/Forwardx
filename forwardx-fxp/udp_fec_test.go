package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math/rand"
	"net"
	"testing"
	"time"
)

func TestFECRecovery(t *testing.T) {
	for _, n := range []int{1, 3, 7, 12, 24} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			var frames, got, want [][]byte
			b := newDefaultFXPUDPQueueRuleBudget()
			tx := newFECLink(b, func(p []byte) { frames = append(frames, p) }, nil)
			rx := newFECLink(b, func([]byte) {}, func(p []byte) { got = append(got, p) })
			now := time.Now()
			for i := 0; i < n; i++ {
				p := bytes.Repeat([]byte{byte(i + 1)}, 10+i*39)
				want = append(want, p)
				tx.transmit(p, now)
			}
			tx.maintain(now.Add(16 * time.Millisecond))
			for i := len(frames) - 1; i >= 0; i-- {
				p := frames[i]
				if p[1] == fecData && p[2] < 2 {
					continue
				}
				rx.receive(p, now)
			}
			if len(got) != n {
				t.Fatalf("recovery before replay: got %d of %d", len(got), n)
			}
			for _, p := range frames {
				rx.receive(p, now)
			}
			if len(got) != n {
				t.Fatalf("got %d of %d", len(got), n)
			}
			for i, p := range got {
				if !bytes.Equal(p, want[i]) {
					t.Fatalf("out of order %d", i)
				}
			}
			tx.close()
			rx.close()
			if b.usedBytes() != 0 {
				t.Fatal("budget leak", b.usedBytes())
			}
		})
	}
}

func TestFECPacerBacksOffAndRecovers(t *testing.T) {
	p := newFECPacer()
	start := p.windowAt
	p.noteSent(20<<20, start.Add(time.Second))
	p.rttFeedback(150*time.Millisecond, 90*time.Millisecond, start.Add(2*time.Second))
	p.feedback(0.10, start.Add(2*time.Second))
	p.noteSent(20<<20, start.Add(2*time.Second))
	p.rttFeedback(150*time.Millisecond, 90*time.Millisecond, start.Add(3*time.Second))
	p.feedback(0.10, start.Add(3*time.Second))
	p.noteSent(20<<20, start.Add(3*time.Second))
	p.rttFeedback(150*time.Millisecond, 90*time.Millisecond, start.Add(4*time.Second))
	p.feedback(0.10, start.Add(4*time.Second))
	p.mu.Lock()
	backoff := p.rate
	p.mu.Unlock()
	if backoff <= 0 || backoff >= 20<<20 {
		t.Fatalf("unexpected backoff rate %f", backoff)
	}
	p.noteSent(20<<20, start.Add(4*time.Second))
	p.feedback(0, start.Add(5*time.Second))
	p.mu.Lock()
	recovered := p.rate
	p.mu.Unlock()
	if recovered <= backoff {
		t.Fatalf("pacer did not recover: %f -> %f", backoff, recovered)
	}
}

func TestFECOnlyForOptimizedV2(t *testing.T) {
	peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 54321}
	for _, v := range []string{"", "v1", "v2", "v3"} {
		cfg := config{TransportVersion: v}
		if bindFEC(cfg, nil, nil, peer, nil, nil, nil) != nil ||
			fecExtraSockets(cfg, nil, nil, nil) != nil || fecPeer(cfg, peer) != peer {
			t.Fatalf("unexpected FEC or port sharing for %q", v)
		}
	}
}

func TestFECWindow(t *testing.T) {
	var w fecWindow
	for _, n := range []uint64{2050, 3, 612, 64, 1938, 4098, 5000, 40000} {
		if !w.accept(n) || w.accept(n) {
			t.Fatal("unexpected sequence handling", n)
		}
	}
	if w.accept(0) || w.accept(40000-fecWindowSize) || !w.accept(40001-fecWindowSize) {
		t.Fatal("bad replay boundary")
	}
}

func TestFECReorderedOriginalDoesNotInflateLoss(t *testing.T) {
	var frames [][]byte
	n := 0
	tx := newFECLink(nil, func(p []byte) { frames = append(frames, p) }, nil)
	rx := newFECLink(nil, func([]byte) {}, func([]byte) { n++ })
	defer tx.close()
	defer rx.close()
	now := time.Now()
	for i := 0; i < fecK; i++ {
		tx.transmit([]byte{byte(i)}, now)
	}
	tx.flush(now)
	for _, p := range frames[1:] {
		rx.receive(p, now)
	}
	if n != fecK {
		t.Fatal("repair waited for the original", n)
	}
	rx.receive(frames[0], now.Add(8*time.Millisecond))
	if n != fecK || rx.sample != fecK || rx.missing != 0 || len(rx.rx) != 0 {
		t.Fatal("reordered data counted as a loss or duplicate", n, rx.sample, rx.missing)
	}
}

func TestFECHighRateHistory(t *testing.T) {
	b := newDefaultFXPUDPQueueRuleBudget()
	l := newFECLink(b, func([]byte) {}, nil)
	start := time.Now()
	for i := 0; i < 11520; i++ {
		l.transmit(make([]byte, 1000), start.Add(time.Duration(i)*40*time.Microsecond))
	}
	if l.sent[1] != nil || l.oldest == nil || start.Add(11520*40*time.Microsecond).Sub(l.oldest.at) < 350*time.Millisecond || len(l.sent) > fecHistory || l.used > 11<<20 {
		t.Fatal("lost repair history within one RTT or exceeded budget", len(l.sent), l.used)
	}
	l.maintain(start.Add(2 * time.Second))
	if l.oldest != nil || l.newest != nil || len(l.sent) != 0 || b.usedBytes() != 0 {
		t.Fatal("history not released")
	}
	l.close()
}

func TestFECPathFallback(t *testing.T) {
	now := time.Now()
	peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 4001}
	link := newFECLink(nil, func([]byte) {}, nil)
	p := &link.paths
	for i := range p.routes {
		p.routes[i] = fecPath{conn: &net.UDPConn{}, peer: peer, seq: 2}
	}
	if p.selectPath(now) != 0 {
		t.Fatal("unconfirmed secondary used")
	}
	ack := fecFrame(fecPathReport, 1, 0, 1, []byte{0, 0, 0, 2})
	ack[12], ack[16] = 1, 2
	if link.pathReceive(ack, nil, now) || p.selectPath(now) != 1 {
		t.Fatal("secondary did not take over")
	}
	p.routes[0].ack = now.Add(2 * time.Second)
	if p.selectPath(p.routes[0].ack) != 0 {
		t.Fatal("stale secondary used")
	}
	p.routes[0].ack, p.routes[0].loss = now, .25
	if p.selectPath(now) != 1 {
		t.Fatal("degraded primary still selected")
	}
	other := &net.UDPAddr{IP: peer.IP, Port: 4002}
	ack[16] = 1
	link.pathReceive(ack, other, now)
	ack[16] = 3
	link.pathReceive(ack[:fecHeader], other, now)
	if p.routes[1].peer != peer {
		t.Fatal("stale or invalid report changed the return port")
	}
}

func TestFECMultipathRequiresAttachedSecondarySocket(t *testing.T) {
	link := newFECLink(nil, func([]byte) {}, nil)
	if link.enableMultipath() || link.multipath {
		t.Fatal("multipath enabled without a secondary socket")
	}
	for i := 1; i < fecPathCount; i++ {
		link.paths.routes[i].conn = &net.UDPConn{}
	}
	if !link.enableMultipath() || !link.multipath {
		t.Fatal("multipath did not enable after attaching the secondary socket")
	}
}

func TestFECPathPrefersLowerLoss(t *testing.T) {
	now := time.Now()
	peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 4001}
	link := newFECLink(nil, func([]byte) {}, nil)
	link.paths.routes[0] = fecPath{conn: &net.UDPConn{}, peer: peer, ack: now, loss: .18}
	link.paths.routes[1] = fecPath{conn: &net.UDPConn{}, peer: peer, ack: now, loss: .01}
	for i := 0; i < 128; i++ {
		if got := link.paths.selectPath(now); got != 1 {
			t.Fatalf("scheduler ignored the lower-loss route on sample %d: got=%d", i, got)
		}
	}
}

func TestFECPathSequenceWrapAndReordering(t *testing.T) {
	now := time.Now()
	peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 4001}
	var report []byte
	link := newFECLink(nil, func(frame []byte) {
		if frame[1] == fecPathReport {
			report = append(report[:0], frame...)
		}
	}, nil)
	route := &link.paths.routes[0]
	route.conn, route.peer = &net.UDPConn{}, peer
	route.high, route.lastHigh, route.confirmed = ^uint32(0)-1, ^uint32(0)-1, ^uint32(0)-1
	route.seq, route.highSet, route.reported = 1, true, true

	// The next accepted sequence is zero after wrap. One missing sequence before
	// it must be counted, and the path report must still be sent.
	ping := fecFrame(fecPathPing, 1, 0, 0, nil)
	binary.BigEndian.PutUint32(ping[13:], 0)
	if link.pathReceive(ping, peer, now) || len(report) != fecHeader+4 {
		t.Fatal("missing wrapped report")
	}
	if report[2] != 50 {
		t.Fatalf("wrapped sequence report failed: len=%d loss=%d", len(report), report[2])
	}
	if route.high != 0 || route.lastHigh != 0 {
		t.Fatalf("wrapped path high-water mark was not advanced: high=%d last=%d", route.high, route.lastHigh)
	}

	// An acknowledgement that itself crosses the sequence boundary must confirm
	// the wrapped route sequence rather than leaving the path permanently cold.
	ack := fecFrame(fecPathReport, 1, 0, 0, []byte{0, 0, 0, 0})
	binary.BigEndian.PutUint32(ack[13:], 1)
	if link.pathReceive(ack, peer, now) || route.confirmed != 0 || route.ack.IsZero() {
		t.Fatalf("wrapped path acknowledgement was rejected: confirmed=%d ack=%v", route.confirmed, route.ack)
	}
}

func TestFECEmbeddedRepairRoundTrip(t *testing.T) {
	var frames [][]byte
	var got [][]byte
	tx := newFECLink(nil, func(frame []byte) { frames = append(frames, append([]byte(nil), frame...)) }, nil)
	rx := newFECLink(nil, func([]byte) {}, func(payload []byte) { got = append(got, append([]byte(nil), payload...)) })
	tx.multipath = true
	tx.loss = .08
	now := time.Now()
	for i := 0; i < fecK; i++ {
		tx.transmit(bytes.Repeat([]byte{byte(i + 1)}, 40), now)
	}
	tx.flush(now)
	if len(tx.pendingRepairs) == 0 {
		t.Fatal("loss feedback did not queue a repair for embedding")
	}
	tx.transmit(bytes.Repeat([]byte{0xA5}, 40), now.Add(time.Millisecond))
	var embedded bool
	for _, frame := range frames {
		if frame[1] == fecData && frame[2] == 0 && binary.BigEndian.Uint64(frame[4:]) == 1 {
			continue
		}
		if frame[1] == fecDataRepair {
			embedded = true
		}
		rx.receive(frame, now)
	}
	if !embedded || len(got) != fecK+1 {
		t.Fatalf("embedded repair was not delivered: embedded=%v got=%d", embedded, len(got))
	}
}

func TestFECPathPrefersLowerRTT(t *testing.T) {
	now := time.Now()
	peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 4001}
	link := newFECLink(nil, func([]byte) {}, nil)
	for i := range link.paths.routes {
		link.paths.routes[i] = fecPath{conn: &net.UDPConn{}, peer: peer, ack: now, rtt: 40 * time.Millisecond}
	}
	link.paths.routes[1].rtt = 10 * time.Millisecond
	if link.paths.selectPath(now) != 1 {
		t.Fatal("higher RTT path selected")
	}
}

func TestFECProbeAndBudget(t *testing.T) {
	now := time.Now()
	var probe []byte
	b := newFXPUDPQueueRuleBudget(newFXPUDPQueueProcessBudget(1024), 1024)
	l := newFECLink(b, func(p []byte) { probe = p }, nil)
	defer l.close()
	for i := 0; i < 4; i++ {
		l.probe(now)
		now = now.Add(time.Second)
	}
	if l.mtu != 1080 || len(probe)+fxpUDPHeaderSize+fxpUDPAuthTagSize != 1080 {
		t.Fatal("MTU failed to shrink", l.mtu)
	}
	ack := func() { l.receive(fecFrame(fecProbeAck, l.probeID, 0, 0, probe[fecHeader:fecHeader+2]), now) }
	ack()
	now = now.Add(16 * time.Second)
	l.probe(now)
	ack()
	if l.mtu != fxpUDPMaxWirePacketSize || l.probeSize != 0 {
		t.Fatal("MTU failed to recover")
	}
	if !l.reserve(768) || l.reserve(1) || !b.reserve(256) {
		t.Fatal("repair history exhausted live queue headroom")
	}
	b.release(256)
	l.transmit([]byte{1}, now)
	if probe[1] != fecData || l.tx != ([fecLanes]*fecBlock{}) {
		t.Fatal("lost original or retained partial group under pressure")
	}
	l.close()
	if b.usedBytes() != 0 {
		t.Fatal("budget not released")
	}
}

func TestFECFullDatagramAndRepairs(t *testing.T) {
	var out, frames, back [][]byte
	tx := newFECLink(nil, func(p []byte) { frames = append(frames, p) }, nil)
	rx := newFECLink(nil, func(p []byte) { back = append(back, p) }, func(p []byte) { out = append(out, p) })
	now := time.Now()
	data := make([]byte, 65507)
	rand.New(rand.NewSource(13)).Read(data)
	tx.transmit(data, now)
	tx.flush(now)
	for _, p := range frames {
		if len(p) > fxpUDPFragmentPayloadSize {
			t.Fatal("oversize")
		}
		if binary.BigEndian.Uint64(p[4:]) == 1 || p[1] == fecData && p[2] < 5 {
			continue
		}
		rx.receive(p, now)
	}
	frames = nil
	now = now.Add(35 * time.Millisecond)
	rx.maintain(now)
	for _, p := range back {
		tx.receive(p, now)
	}
	if len(frames) == 0 {
		t.Fatal("no incremental repairs")
	}
	for _, p := range frames {
		rx.receive(p, now)
	}
	if len(out) != 1 || !bytes.Equal(data, out[0]) {
		t.Fatal("large payload failed", len(out))
	}
}

func TestFECLoss(t *testing.T) {
	// Virtual clock with feedback subject to the same losses. The large
	// profiles drive up to 200 Mbit/s of payload with 320 ms RTT, so a
	// request needs over 8 MB of originals to remain in the sender history.
	for _, rate := range []int{0, 1, 5, 10, 20, 30, -5} {
		t.Run(fmt.Sprint(rate), func(t *testing.T) { simulateFECLoss(t, rate, 4, 256, 75) })
	}
	for _, pps := range []int{15, 20, 25} {
		for _, rate := range []int{0, 5, 10, -5} {
			t.Run(fmt.Sprintf("%dMbps/%d", pps*8, rate), func(t *testing.T) { simulateFECLoss(t, rate, pps, 1000, 160) })
		}
	}
}

func simulateFECLoss(t *testing.T, rate, perMS, size, oneWay int) {
	const n = 24000
	rng := rand.New(rand.NewSource(151))
	var tx, rx *fecLink
	var tick, raw, received, wire, late, bytesOut int
	var seen [n]bool
	type msg struct {
		dst *fecLink
		p   []byte
	}
	pending := make([][]msg, oneWay+1)
	schedule := func(dst *fecLink, p []byte) {
		drop := rng.Intn(100) < rate
		if dst == rx {
			if rate < 0 {
				drop = wire%80 < 4
			}
			if drop && p[1] == fecData {
				raw++
			}
			wire++
			bytesOut += len(p) + 48
		}
		if drop {
			return
		}
		idx := (tick + oneWay) % len(pending)
		pending[idx] = append(pending[idx], msg{dst, p})
	}
	tx = newFECLink(nil, func(p []byte) { schedule(rx, p) }, func([]byte) { t.Fatal("control leaked") })
	rx = newFECLink(nil, func(p []byte) { schedule(tx, p) }, func(p []byte) {
		i := int(binary.BigEndian.Uint32(p))
		if i >= n || seen[i] || len(p) != size || !bytes.Equal(p[4:], bytes.Repeat([]byte{byte(i)}, size-4)) {
			t.Fatal("duplicate or corrupt", i)
		}
		seen[i] = true
		received++
		if tick-i/perMS > oneWay+35 {
			late++
		}
	})
	start := time.Now()
	for tick = 0; tick < n/perMS+1300; tick++ {
		now := start.Add(time.Millisecond * time.Duration(tick))
		if tick < n/perMS {
			for i := tick * perMS; i < (tick+1)*perMS; i++ {
				p := bytes.Repeat([]byte{byte(i)}, size)
				binary.BigEndian.PutUint32(p, uint32(i))
				tx.transmit(p, now)
			}
		}
		idx := tick % len(pending)
		for _, m := range pending[idx] {
			m.dst.receive(m.p, now)
		}
		pending[idx] = pending[idx][:0]
		if tick%6 == 0 {
			tx.maintain(now)
			rx.maintain(now)
		}
	}
	t.Logf("sent=%d rawLoss=%.3f%% residual=%.3f%% late>%dms=%.3f%% outgoingBytes/baseFXP=%.2f", n, 100*float64(raw)/n, 100*float64(n-received)/n, oneWay+35, 100*float64(late)/n, float64(bytesOut)/float64(n*(size+48)))
	if n-received > raw/8 || perMS >= 15 && n-received > n/1000 {
		t.Error("too many residual losses")
	}
	if tx.used != 0 || rx.used != 0 {
		t.Error("cache did not expire", tx.used, rx.used)
	}
}

func TestFECLoopback(t *testing.T) {
	listen := func() *net.UDPConn {
		c, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	target, exit, relay, entry, client := listen(), listen(), listen(), listen(), listen()
	port := func(c *net.UDPConn) int { return c.LocalAddr().(*net.UDPAddr).Port }
	selector := func(c *net.UDPConn, key string) *exitEndpointSelector {
		return newExitEndpointSelector(nil, exitEndpoint{Host: "127.0.0.1", Port: port(c), Key: key}, "")
	}
	cfg := config{TunnelID: 7, TransportVersion: "v2udp", Protocol: "udp", Key: "out-key", UDPTargets: []udpTarget{{RuleID: 18, TargetIP: "127.0.0.1", TargetPort: port(target)}}}
	relayCfg := config{TunnelID: 7, TransportVersion: "v2udp", Protocol: "udp", Key: "in-key", RelayKey: "out-key"}
	entryCfg := config{TunnelID: 7, RuleID: 18, TransportVersion: "v2udp", Protocol: "udp", Key: "in-key"}
	done := make(chan error, 3)
	go func() { done <- serveExitUDPDirect(exit, cfg) }()
	go func() { done <- serveRelayUDPDirect(relay, relayCfg, selector(exit, "out-key")) }()
	go func() { done <- serveEntryUDPDirect(entry, entryCfg, selector(relay, "in-key"), nil, nil) }()
	defer func() {
		entry.Close()
		relay.Close()
		exit.Close()
		for i := 0; i < 3; i++ {
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("shutdown")
			}
		}
	}()
	read := func(c *net.UDPConn, want []byte) *net.UDPAddr {
		buf := make([]byte, 65535)
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		n, a, e := c.ReadFromUDP(buf)
		if e != nil || !bytes.Equal(buf[:n], want) {
			t.Fatalf("got=%d want=%d err=%v", n, len(want), e)
		}
		return a
	}
	for i := 1; i <= 15; i++ {
		p := bytes.Repeat([]byte{byte(i)}, i*237)
		client.WriteToUDP(p, entry.LocalAddr().(*net.UDPAddr))
		peer := read(target, p)
		target.WriteToUDP(p, peer)
		read(client, p)
	}
	for _, c := range []*net.UDPConn{target, client} {
		c.SetReadDeadline(time.Now().Add(time.Millisecond * 80))
		if n, _, err := c.ReadFromUDP(make([]byte, 2048)); err == nil {
			t.Fatal("unexpected datagram", n)
		}
	}
}

func TestFECSelectiveHistoryAndDuplicateRequests(t *testing.T) {
	var outgoing [][]byte
	now := time.Now()
	budget := newDefaultFXPUDPQueueRuleBudget()
	tx := newFECLink(budget, func(p []byte) { outgoing = append(outgoing, p) }, nil)
	defer tx.close()
	for i := 0; i < 5; i++ {
		tx.transmit([]byte{byte(i)}, now)
		tx.flush(now)
	}
	// ACK groups 1, 3 and 5, leaving holes at both ends and in the middle.
	var stats [fecReportSize]byte
	binary.BigEndian.PutUint16(stats[:], 3)
	binary.BigEndian.PutUint64(stats[4:], 5)
	stats[12] = 0b10101
	tx.receive(fecFrame(fecReport, 1, 0, 0, stats[:]), now)
	if len(tx.sent) != 2 || tx.oldest != tx.sent[2] || tx.newest != tx.sent[4] || tx.oldest.nextSent != tx.newest || tx.newest.prevSent != tx.oldest {
		t.Fatal("selective feedback broke the retention queue")
	}
	outgoing = nil
	nack := fecFrame(fecRequest, 2, 0, 1, nil)
	tx.receive(nack, now)
	n := len(outgoing)
	tx.receive(nack, now)
	tx.receive(fecFrame(fecRequest, 3, 0, 1, nil), now)
	if n == 0 || len(outgoing) != n {
		t.Fatal("duplicate or retired request amplified")
	}
	tx.maintain(now.Add(time.Second))
	if budget.usedBytes() != 0 || tx.oldest != nil || tx.newest != nil {
		t.Fatal("retention leaked")
	}
}

func TestFECWideFirstRepairAndAdditionalRows(t *testing.T) {
	now := time.Now()
	var frames [][]byte
	tx := newFECLink(nil, func(p []byte) { frames = append(frames, p) }, nil)
	defer tx.close()
	tx.lastFeedback = now
	tx.cleanSamples = 2048
	got := make(map[byte]bool)
	rx := newFECLink(nil, func([]byte) {}, func(p []byte) {
		// After the reorder deadline a repair is allowed to arrive late.
		if len(p) == 0 || p[0] == 0 || int(p[0]) > fecK || got[p[0]] || !bytes.Equal(p, bytes.Repeat([]byte{p[0]}, 299+int(p[0]))) {
			t.Fatalf("invalid or duplicate reconstructed source %x", p)
		}
		got[p[0]] = true
	})
	defer rx.close()
	for i := 0; i < fecK; i++ {
		tx.transmit(bytes.Repeat([]byte{byte(i + 1)}, 300+i), now)
	}
	if tx.sent[1] == nil || tx.sent[1].repairs != 1 {
		t.Fatal("clean high-rate profile not selected")
	}
	for _, p := range frames {
		if p[1] != fecData || p[2] > 1 {
			rx.receive(p, now)
		}
	}
	frames = nil
	tx.receive(fecFrame(fecRequest, 1, fecK-1, 1, nil), now.Add(320*time.Millisecond))
	if len(frames) == 0 {
		t.Fatal("missing additional rows")
	}
	rx.receive(frames[0], now.Add(321*time.Millisecond))
	if len(got) != fecK {
		t.Fatalf("received %d", len(got))
	}
}

func TestFECPacerLargeDatagramAndRandomLoss(t *testing.T) {
	p := newFECPacer()
	for i := 1; i <= 5; i++ {
		now := p.windowAt.Add(100 * time.Millisecond)
		p.rttFeedback(310*time.Millisecond, 305*time.Millisecond, now)
		p.noteSent(2<<20, now)
		p.feedback(.08, now)
	}
	if p.rate != 0 {
		t.Fatal("random loss alone throttled a non-queued path")
	}
	p.rate = fecPacerMin
	p.rttAt = time.Now()
	p.last, p.windowAt = p.rttAt, p.rttAt
	done := make(chan struct{})
	go func() { p.wait(65507); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("large datagram stalled behind the token bucket")
	}
}

func TestFECPacerAccountsForMeasuredWireOverhead(t *testing.T) {
	p := newFECPacer()
	now := p.windowAt.Add(100 * time.Millisecond)
	p.rttFeedback(330*time.Millisecond, 300*time.Millisecond, now)
	p.wait(1 << 20)
	p.noteSent(2<<20, now)
	p.feedback(.25, now)
	if p.overhead <= 1.15 || p.overhead >= 2 {
		t.Fatalf("wire overhead ratio not learned: %.3f", p.overhead)
	}
	if p.rate <= 0 {
		t.Fatal("queued loss did not activate pacing")
	}
}

func TestFECPacerSevereQueuedLossBacksOffImmediately(t *testing.T) {
	p := newFECPacer()
	now := p.windowAt.Add(100 * time.Millisecond)
	p.rttFeedback(360*time.Millisecond, 300*time.Millisecond, now)
	p.noteSent(8<<20, now)
	p.feedback(.25, now)
	if p.rate <= 0 || p.rate >= float64(64<<20) {
		t.Fatalf("severe queued loss did not back off immediately: %f", p.rate)
	}
	previous := p.rate
	now = now.Add(100 * time.Millisecond)
	p.rttFeedback(380*time.Millisecond, 300*time.Millisecond, now)
	p.noteSent(8<<20, now)
	p.feedback(.25, now)
	if p.rate >= previous {
		t.Fatalf("continued queued loss did not decrease rate: previous=%f current=%f", previous, p.rate)
	}
}

func TestFECAllConfirmedPathsAndStaleFallback(t *testing.T) {
	now := time.Now()
	var paths fecPaths
	for i := range paths.routes {
		paths.routes[i] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{Port: 8000 + i}, ack: now}
	}
	var counts [fecPathCount]int
	for i := 0; i < 100; i++ {
		counts[paths.selectPath(now)]++
	}
	for i, n := range counts {
		if n != 100/fecPathCount {
			t.Fatalf("path %d: %d", i, n)
		}
	}
	for i := 0; i < 10; i++ {
		if paths.selectPath(now.Add(2*time.Second)) != 0 {
			t.Fatal("all reports stale, expected primary")
		}
	}
}

func TestFECWidePacketRequiresRecentPathProof(t *testing.T) {
	now := time.Now()
	var frames [][]byte
	tx := newFECLink(nil, func(p []byte) { frames = append(frames, p) }, nil)
	defer tx.close()
	tx.multipath = true
	tx.message = 8
	for i := range tx.paths.routes {
		tx.paths.routes[i] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{Port: 8000 + i}, ack: now}
	}
	frameCount := func(want int) {
		frames = nil
		tx.transmit(make([]byte, 1200), now)
		got := 0
		for _, p := range frames {
			if len(p) > fecMaxFrame {
				t.Fatal("oversize frame")
			}
			if p[1] == fecData {
				got++
			}
		}
		if got != want {
			t.Fatalf("sent %d data frames, want %d", got, want)
		}
	}
	frameCount(2)
	r := &tx.paths.routes[1]
	if r.wideSent.IsZero() {
		t.Fatal("did not probe confirmed secondary")
	}
	ack := func(id uint64, seq uint32) {
		b := fecFrame(fecWideAck, id, 1, 0, nil)
		b[12] = 1
		binary.BigEndian.PutUint32(b[13:], seq)
		if tx.pathReceive(b, nil, now) {
			t.Fatal("probe ACK leaked")
		}
	}
	ack(r.wideID+1, 1)
	frameCount(2)
	ack(r.wideID, 2)
	frameCount(1)
	for i := 0; i < 10; i++ {
		if tx.paths.choose(now, true) != 1 {
			t.Fatal("unverified path selected for wide data")
		}
	}
	now = now.Add(16 * time.Second)
	r.ack = now
	frameCount(2)
}

func TestFECBulkPackingRecovery(t *testing.T) {
	now := time.Now()
	var frames, got, want [][]byte
	budget := newDefaultFXPUDPQueueRuleBudget()
	tx := newFECLink(budget, func(b []byte) { frames = append(frames, b) }, nil)
	rx := newFECLink(budget, func([]byte) {}, func(b []byte) { got = append(got, b) })
	defer tx.close()
	defer rx.close()
	tx.multipath, tx.striped, tx.lastBulk = true, true, now
	tx.paths.routes[0] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{}, ack: now, wideAck: now}
	input := make([]byte, 1000)
	for i := 0; i < 9; i++ {
		input[0] = byte(i)
		want = append(want, bytes.Clone(input))
		tx.sendBulk(input, now)
	}
	clear(input)
	if tx.batch.count != 1 {
		t.Fatal("tail not buffered")
	}
	tx.maintain(now.Add(16 * time.Millisecond))
	sources := 0
	for _, b := range frames {
		if len(b) > fecMaxFrame {
			t.Fatal("oversized frame")
		}
		if b[1] == fecData {
			sources++
			if sources == 1 || sources == 5 {
				continue
			}
		}
		rx.receive(b, now)
	}
	// Replaying all originals after reconstruction must not duplicate any item.
	for _, b := range frames {
		rx.receive(b, now)
	}
	if sources != 7 || len(got) != len(want) {
		t.Fatalf("sources=%d delivered=%d", sources, len(got))
	}
	for i, p := range got {
		if !bytes.Equal(p, want[i]) {
			t.Fatalf("wrong payload at %d", i)
		}
	}
	tx.maintain(now.Add(time.Second))
	rx.maintain(now.Add(time.Second))
	if budget.usedBytes() != 0 {
		t.Fatalf("leaked %d bytes", budget.usedBytes())
	}
}

func TestFECBulkPacksSmallDatagrams(t *testing.T) {
	now := time.Now()
	var frames, got, want [][]byte
	budget := newDefaultFXPUDPQueueRuleBudget()
	tx := newFECLink(budget, func(b []byte) { frames = append(frames, bytes.Clone(b)) }, nil)
	rx := newFECLink(budget, func([]byte) {}, func(b []byte) { got = append(got, bytes.Clone(b)) })
	defer tx.close()
	defer rx.close()
	tx.multipath, tx.striped, tx.lastBulk, tx.lastSmall = true, true, now, now
	tx.paths.routes[0] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{}, ack: now, wideAck: now}
	for i := 0; i < 8; i++ {
		payload := bytes.Repeat([]byte{byte(i + 1)}, 200)
		want = append(want, payload)
		tx.sendBulk(payload, now)
	}
	tx.flush(now)
	sources := 0
	for _, frame := range frames {
		if frame[1] == fecData {
			sources++
			if frame[fecHeader+8]&fecPacked == 0 {
				t.Fatal("small datagrams were not packed")
			}
			if sources == 1 {
				continue // one lost packed shard must recover all four datagrams
			}
		}
		rx.receive(frame, now)
	}
	if sources != 2 || len(got) != len(want) {
		t.Fatalf("sources=%d delivered=%d, want two packed sources and %d datagrams", sources, len(got), len(want))
	}
	for i := range want {
		if !bytes.Equal(got[i], want[i]) {
			t.Fatalf("wrong payload at %d", i)
		}
	}
	tx.close()
	rx.close()
	if budget.usedBytes() != 0 {
		t.Fatalf("leaked %d bytes", budget.usedBytes())
	}
}

func TestFECLeavesLowRateSmallDatagramsUnbatched(t *testing.T) {
	now := time.Now()
	var frames int
	tx := newFECLink(nil, func(b []byte) {
		if b[1] == fecData {
			frames++
		}
	}, nil)
	defer tx.close()
	tx.multipath, tx.striped, tx.lastBulk = true, true, now
	tx.paths.routes[0] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{}, ack: now, wideAck: now}
	for i := 0; i < 4; i++ {
		tx.sendBulk(bytes.Repeat([]byte{byte(i + 1)}, 200), now.Add(time.Duration(i)*100*time.Microsecond))
	}
	if tx.batch.count != 0 || frames != 4 {
		t.Fatalf("low-rate small datagrams were delayed or packed: buffered=%d frames=%d", tx.batch.count, frames)
	}
}

func TestFECBulkFallbackAndFraming(t *testing.T) {
	now := time.Now()
	var data [][]byte
	tx := newFECLink(nil, func(b []byte) {
		if b[1] == fecData {
			data = append(data, b)
		}
	}, func([]byte) { t.Fatal("partially delivered malformed batch") })
	defer tx.close()
	tx.multipath = true
	r := &tx.paths.routes[0]
	*r = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{}, ack: now, wideAck: now}
	tx.sendBulk(make([]byte, 1000), now)
	if len(data) != 1 {
		t.Fatal("delayed sparse traffic")
	}
	tx.striped, tx.lastBulk = true, now
	for i := 0; i < 3; i++ {
		tx.sendBulk(make([]byte, 1000), now)
	}
	r.ack = now.Add(-2 * time.Second)
	tx.sendBulk(make([]byte, 1000), now)
	if len(data) != 5 {
		t.Fatalf("expected unbatched fallback, got %d frames", len(data))
	}
	for _, p := range data {
		if len(p) > fxpUDPFragmentPayloadSize || p[fecHeader+8]&fecPacked != 0 {
			t.Fatal("sent batch on expired path")
		}
	}
	for _, p := range [][]byte{{0, 1, 4, 0, 2, 6}, {0, 0}, {0, 1, 4, 1}, bytes.Repeat([]byte{0, 1, 4}, 5)} {
		tx.unpack(p, true)
	}
}

func TestFECOneWayBulkProbes(t *testing.T) {
	now := time.Now()
	var probes [fecPathCount]int
	client := newFECLink(nil, func(b []byte) {
		if b[1] == fecPathPing {
			probes[b[2]]++
		}
	}, func([]byte) {})
	defer client.close()
	client.multipath = true
	for i := range client.paths.routes {
		client.paths.routes[i] = fecPath{conn: &net.UDPConn{}, peer: &net.UDPAddr{Port: 4000 + i}}
	}
	client.transmit([]byte{1}, now)
	server := newFECLink(nil, func(b []byte) { client.receive(b, now) }, nil)
	defer server.close()
	for i := 0; i < 24; i++ {
		server.transmit(make([]byte, 1000), now)
	}
	if !client.probeBulk(now) || !client.probeBulk(now.Add(20*time.Second)) || client.probeBulk(now.Add(31*time.Second)) {
		t.Fatal("one-way transfer did not maintain bounded path probes")
	}
	for i, n := range probes {
		if n == 0 {
			t.Fatalf("path %d was not probed", i)
		}
	}
}

func TestFECQueueGrowsAfterWrap(t *testing.T) {
	budget := newDefaultFXPUDPQueueRuleBudget()
	q := newDirectQueue(config{TransportVersion: "v2udp"}, budget)
	defer q.close()
	if len(q.packets) != fxpUDPDirectQueueSize {
		t.Fatal("allocated burst capacity for idle flow")
	}
	push := func(i int) {
		if q.enqueue([]byte{byte(i)}) {
			t.Fatalf("unexpected drop %d", i)
		}
	}
	pop := func(i int) {
		p, ok := q.next(nil)
		if !ok || len(p.payload) != 1 || p.payload[0] != byte(i) {
			t.Fatalf("out of order at %d", i)
		}
		p.done()
	}
	for i := 0; i < 64; i++ {
		push(i)
	}
	for i := 0; i < 30; i++ {
		pop(i)
	}
	for i := 64; i < 210; i++ {
		push(i)
	}
	for i := 30; i < 210; i++ {
		pop(i)
	}
	if q.pending() != 0 || budget.usedBytes() != 0 {
		t.Fatal("queue budget leaked")
	}
}

func TestFECIncompleteBacklogDoesNotBlockFreshTraffic(t *testing.T) {
	budget := newDefaultFXPUDPQueueRuleBudget()
	var got []string
	l := newFECLink(budget, func([]byte) {}, func(b []byte) { got = append(got, string(b)) })
	defer l.close()
	now := time.Now()
	part := func(id uint64, index, count byte, v string) {
		p := make([]byte, fecMeta+len(v))
		binary.BigEndian.PutUint64(p, id)
		p[8], p[9] = index, count
		binary.BigEndian.PutUint16(p[10:], uint16(len(v)))
		copy(p[fecMeta:], v)
		l.deliver(p, now)
	}
	for id := uint64(1); id <= 1024; id++ {
		part(id, 0, 2, "a")
		if len(l.delivery.pending) > 512 {
			t.Fatal("unbounded reassembly")
		}
	}
	part(1025, 0, 1, "new")
	part(1026, 1, 2, "b")
	part(1026, 0, 2, "a")
	l.maintain(now.Add(fecWait + time.Millisecond))
	if fmt.Sprint(got) != "[new ab]" {
		t.Fatalf("backlog blocked delivery: %q", got)
	}
	now = now.Add(2 * fecWait)
	part(1024, 1, 2, "late")
	part(1024, 1, 2, "late")
	if fmt.Sprint(got) != "[new ab alate]" {
		t.Fatalf("late repair: %q", got)
	}
	l.maintain(now.Add(time.Second))
	if budget.usedBytes() != 0 || l.used != 0 {
		t.Fatal("leaked reassembly budget")
	}
}
