package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

func TestUDPStreamWindowAndTimeout(t *testing.T) {
	now := time.Now()
	f := streamFlow{window: udpStreamWindow}
	for i := 0; i < 16; i++ {
		f.feedback(now, 100*time.Millisecond, 8, true)
		now = now.Add(time.Millisecond)
	}
	if f.window < 192 || f.rto() != 230*time.Millisecond {
		t.Fatalf("growth: %+v RTO %v", f, f.rto())
	}
	old := f.window
	for i := 0; i < 12; i++ {
		f.feedback(now, 200*time.Millisecond, 8, true)
		now = now.Add(time.Millisecond)
	}
	if !f.avoid || f.window >= old || f.window < 16 || f.rtt <= 100*time.Millisecond {
		t.Fatalf("no queue reaction: %+v", f)
	}
	old = f.window
	f.reduce(now)
	if f.window != old {
		t.Fatal("two reductions in one RTT")
	}
	f.pace(now.Add(5*time.Second), 0, 0)
	if f.window > udpStreamWindow {
		t.Fatal("burst after idle")
	}
}

func TestUDPStreamTimeoutLossNeedsQueueEvidence(t *testing.T) {
	now := time.Now()
	clean := streamFlow{window: 512, rtt: 130 * time.Millisecond, base: 125 * time.Millisecond, prevAck: now}
	clean.loss(now)
	if clean.window != 512 {
		t.Fatalf("random loss reduced a clean-queue flight to %d", clean.window)
	}
	queued := streamFlow{window: 512, rtt: 180 * time.Millisecond, base: 125 * time.Millisecond, prevAck: now}
	queued.loss(now)
	if queued.window >= 512 || !queued.avoid {
		t.Fatalf("queued loss did not back off: %+v", queued)
	}
	silent := streamFlow{window: 512, rtt: 130 * time.Millisecond, base: 125 * time.Millisecond, prevAck: now.Add(-time.Second)}
	silent.loss(now)
	if silent.window >= 512 || !silent.avoid {
		t.Fatalf("feedback blackout did not back off: %+v", silent)
	}
}

func TestUDPStreamDeliveryRateSetsBDPAndPacing(t *testing.T) {
	now := time.Now()
	f := streamFlow{window: udpStreamWindow, startup: true, base: 100 * time.Millisecond}
	f.feedbackBytes(now, 100*time.Millisecond, 16, 16*udpStreamSafeChunk, true)
	f.feedbackBytes(now.Add(20*time.Millisecond), 100*time.Millisecond, 32, 32*udpStreamSafeChunk, true)
	if f.bandwidth <= 0 || f.pacingRate <= 0 || f.window < udpStreamWindow {
		t.Fatalf("missing delivery estimate: %+v", f)
	}
	if f.window < udpStreamWindow || f.window > min(streamMaxWindow, max(udpStreamWindow, 4*int(f.bandwidth*f.base.Seconds()/f.chunkBytes))) {
		t.Fatalf("flight is outside estimated BDP bounds: window=%d rate=%.0f chunk=%.0f", f.window, f.bandwidth, f.chunkBytes)
	}
	f.pace(now.Add(30*time.Millisecond), 8, udpStreamSafeChunk)
	nextBefore := f.nextSend
	f.pace(now.Add(30*time.Millisecond), 8, udpStreamSafeChunk)
	step := f.nextSend.Sub(nextBefore)
	want := time.Duration(float64(udpStreamSafeChunk) / f.pacingRate * float64(time.Second))
	if step <= 0 || step > want+time.Microsecond || step < want-time.Microsecond {
		t.Fatalf("pacer did not follow delivery rate: got=%v want~=%v", step, want)
	}
}

func streamTestPair(t *testing.T) (*udpStreamConn, *udpStreamConn) {
	a, b := streamTestSocket(t), streamTestSocket(t)
	cfg := config{TunnelID: 1, RuleID: 2, Key: "test", TransportVersion: "v2udp"}
	mk := func(local, remote *net.UDPConn, dial bool) *udpStreamConn {
		s, err := newUDPStreamConn(local, remote.LocalAddr().(*net.UDPAddr), cfg, 3, newDefaultFXPUDPQueueRuleBudget(), dial)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.fail(net.ErrClosed) })
		return s
	}
	return mk(a, b, true), mk(b, a, false)
}

func TestUDPStreamSelectiveAndDelayedACK(t *testing.T) {
	tx, rx := streamTestPair(t)
	now := time.Now()
	var frames [][]byte
	rx.fec.sendWire = func(b []byte) { frames = append(frames, b) }
	for i := uint64(1); i <= 12; i++ {
		data := make([]byte, 8+udpStreamChunkSize)
		binary.BigEndian.PutUint64(data, i)
		data[8] = byte(i)
		tx.pending[i] = &udpStreamPending{payload: data, sentAt: now.Add(-50 * time.Millisecond)}
	}
	tx.sendNext = 13
	rx.deliver(tx.pending[2].payload)
	if len(frames) != 1 || binary.BigEndian.Uint64(frames[0][4:]) != 0 {
		t.Fatal("missing first-gap SACK")
	}
	for _, bad := range [][]byte{{}, make([]byte, 10), {0, 13, 0, 0, 0, 0, 0, 0, 0, 1}, {0, 2, 0, 0, 0, 0, 0, 0, 0, 3}} {
		tx.acknowledge(0, bad, now)
		if len(tx.pending) != 12 {
			t.Fatal("invalid SACK accepted")
		}
	}
	// The next eight chunks produce one ACK; the timer drains the tail.
	for i := uint64(3); i <= 12; i++ {
		rx.deliver(tx.pending[i].payload)
	}
	if len(frames) != 2 {
		t.Fatalf("ACK count %d", len(frames))
	}
	rx.flushACK()
	rx.flushACK()
	if len(frames) != 3 {
		t.Fatalf("tail ACK count %d", len(frames))
	}
	tx.fec.receive(frames[2], now)
	if len(tx.pending) != 1 || tx.pending[1] == nil || tx.pending[1].gapAt.IsZero() {
		t.Fatal("SACK did not isolate gap")
	}
	// Simulate expiration of the repair grace period.
	tx.pending[1].gapAt = now.Add(-time.Second)
	tx.retryTimer = time.AfterFunc(time.Hour, tx.retryDue)
	tx.retryDue()
	tx.sendMu.Lock()
	retry := tx.retries
	first := tx.pending[1].payload
	tx.sendMu.Unlock()
	if retry != 1 {
		t.Fatalf("retried %d", retry)
	}
	rx.deliver(first)
	tx.fec.receive(frames[len(frames)-1], now.Add(time.Second))
	tx.sendMu.Lock()
	defer tx.sendMu.Unlock()
	if len(tx.pending) != 0 || tx.cumulative != 12 || tx.flow.rtt != 50*time.Millisecond {
		t.Fatalf("bad retry feedback %+v", tx.flow)
	}
	for i := 0; i < 12; i++ {
		if rx.readBuf.Bytes()[i*udpStreamChunkSize] != byte(i+1) {
			t.Fatal("out of order")
		}
	}
}

func TestUDPStreamFECPolicy(t *testing.T) {
	l := newFECLink(nil, nil, nil)
	l.loss = .06
	l.lastFeedback = time.Now()
	if l.generationLimit() != 48 || l.initialRepairs(24) != fecRepairs(24, l.loss) {
		t.Fatal("datagram policy changed")
	}
	l.stream = &udpStreamConn{}
	if l.generationLimit() != 32 || l.initialRepairs(24) <= fecRepairs(24, l.loss) {
		t.Fatal("missing stream margin")
	}
	l.cleanSamples, l.loss = 2*fecK-1, 0
	if l.generationLimit() != 48 {
		t.Fatal("promoted before two clean generations")
	}
	l.cleanSamples = 2 * fecK
	if l.generationLimit() != 64 || l.initialRepairs(16) != 1 || l.initialRepairs(2) != 2 {
		t.Fatal("clean path policy")
	}
}

func TestUDPStreamConcurrent(t *testing.T) {
	const count = 64
	before, recvBefore := streamExtraFlight.Load(), streamExtraReceive.Load()
	listener := streamTestSocket(t)
	if err := listener.SetReadBuffer(4 << 20); err != nil {
		t.Fatal(err)
	}
	cfg := config{TunnelID: 7, RuleID: 18, Key: "test", TransportVersion: "v2udp", Protocol: "tcp"}
	budget := newDefaultFXPUDPQueueRuleBudget()
	server := newUDPStreamServer(listener, cfg, func(int) *fxpUDPQueueRuleBudget { return budget })
	var ports udpStreamPorts
	var workers sync.WaitGroup
	var clients sync.WaitGroup
	errs := make(chan error, count*2)
	deadline := time.Now().Add(20 * time.Second)
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		buf := make([]byte, fecWideWire)
		for {
			n, addr, err := listener.ReadFromUDP(buf)
			if err != nil {
				return
			}
			s, err := server.handlePacket(buf[:n], addr)
			if err != nil || s == nil {
				continue
			}
			workers.Add(1)
			go func() {
				defer workers.Done()
				s.SetDeadline(deadline)
				if _, err := io.CopyN(s, s, 96<<10); err != nil {
					errs <- fmt.Errorf("echo: %w", err)
				}
			}()
		}
	}()
	for i := 0; i < count; i++ {
		clients.Add(1)
		go func() {
			defer clients.Done()
			s, err := ports.attach(cfg, listener.LocalAddr().(*net.UDPAddr))
			if err != nil {
				errs <- err
				return
			}
			defer s.Close()
			s.SetDeadline(deadline)
			want := bytes.Repeat([]byte{byte(i)}, 96<<10)
			got := make([]byte, len(want))
			if _, err = s.Write(want); err != nil {
				errs <- err
				return
			}
			if _, err = io.ReadFull(s, got); err != nil || !bytes.Equal(want, got) {
				errs <- fmt.Errorf("client %d mismatch: %v", i, err)
			}
		}()
	}
	clients.Wait()
	listener.Close()
	<-readerDone
	server.close()
	workers.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	if ports.base != nil || budget.usedBytes() != 0 || streamExtraFlight.Load() != before || streamExtraReceive.Load() != recvBefore {
		t.Fatal("shared resource leak")
	}
}

// Drop an entire last flight including its FEC parity. A graceful close
// must still accept the subsequent retransmission ACK before detaching.
func TestUDPStreamGracefulTailRetransmit(t *testing.T) {
	tx, rx := streamTestPair(t)
	tx.flow.rtt = 20 * time.Millisecond
	tx.fec.sendWire = func(b []byte) {
		if b[1] == fecData && binary.BigEndian.Uint64(b[fecHeader:]) >= 2 {
			rx.fec.receive(b, time.Now())
		}
	}
	rx.fec.sendWire = func(b []byte) {
		if b[1] == fecStreamAck {
			tx.acknowledge(binary.BigEndian.Uint64(b[4:]), b[fecHeader:], time.Now())
		}
	}
	if _, err := tx.Write([]byte("tail")); err != nil {
		t.Fatal(err)
	}
	tx.Close()
	if tx.retries != 1 || tx.cumulative != 1 {
		t.Fatalf("retries %d ack %d", tx.retries, tx.cumulative)
	}
	if got := rx.readBuf.String(); got != "tail" || rx.readErr != io.EOF {
		t.Fatalf("got %q, %v", got, rx.readErr)
	}
}

func TestUDPStreamReorderBudget(t *testing.T) {
	_, rx := streamTestPair(t)
	rx.fec.sendWire = func([]byte) {}
	before := streamExtraReceive.Load()
	chunk := make([]byte, 8+udpStreamChunkSize)
	for i := uint64(2); i <= 256; i++ {
		binary.BigEndian.PutUint64(chunk, i)
		rx.deliver(chunk)
		rx.deliver(chunk)
	}
	if streamExtraReceive.Load()-before != 127*udpStreamChunkSize {
		t.Fatal("reorder reservation")
	}
	binary.BigEndian.PutUint64(chunk, 1)
	rx.deliver(chunk)
	if streamExtraReceive.Load()-before != udpStreamReadLimit || rx.readBuf.Len() != 256*udpStreamChunkSize {
		t.Fatal("gap drain accounting")
	}
	if _, err := io.CopyN(io.Discard, rx, 256*udpStreamChunkSize); err != nil {
		t.Fatal(err)
	}
	if streamExtraReceive.Load() != before {
		t.Fatal("read reservation leak")
	}
}

func TestUDPStreamACKBlackout(t *testing.T) {
	tx, _ := streamTestPair(t)
	tx.fec.sendWire = func([]byte) {}
	tx.flow.rtt = 50 * time.Millisecond
	for seq := uint64(1); seq <= 32; seq++ {
		tx.pending[seq] = &udpStreamPending{payload: make([]byte, 32), sentAt: time.Now().Add(-time.Second)}
	}
	tx.sendNext = 33
	tx.retryTimer = time.AfterFunc(time.Hour, tx.retryDue)
	tx.retryDue()
	tx.sendMu.Lock()
	defer tx.sendMu.Unlock()
	if tx.retries != 1 || tx.pending[1].retries != 1 {
		t.Fatalf("blackout retries: %d", tx.retries)
	}
}

func TestUDPStreamHandshakeDoesNotSeedBulkRate(t *testing.T) {
	now := time.Now()
	f := streamFlow{window: udpStreamWindow, startup: true}
	const rtt = 200 * time.Millisecond
	f.feedbackBytes(now, rtt, 1, 37, false)
	now = now.Add(2 * time.Second)
	f.feedback(now, rtt, 8, true)
	if f.bandwidth != 0 {
		t.Fatal("idle wait included in first bulk sample")
	}
	f.feedback(now.Add(20*time.Millisecond), rtt, 8, true)
	if f.bandwidth != 16*udpStreamSafeChunk/.02 {
		t.Fatalf("initial rate: %v", f.bandwidth)
	}
	f.feedback(now.Add(30*time.Millisecond), rtt, 64, true)
	if f.bandwidth != 16*udpStreamSafeChunk/.02 {
		t.Fatal("compressed ACK inflated rate")
	}
}

func TestUDPStreamRepairDelayAndPersistentQueue(t *testing.T) {
	now := time.Now()
	f := streamFlow{window: udpStreamWindow, startup: true}
	const rtt = 200 * time.Millisecond
	f.feedback(now, rtt, 4, true)
	for i := 1; i <= 5; i++ {
		f.feedback(now.Add(time.Duration(i)*40*time.Millisecond), rtt+32*time.Millisecond, 4, true)
	}
	if !f.startup || f.queue != 0 {
		t.Fatalf("transient delay ended startup: %v", f.queue)
	}
	for i := 6; i <= 16; i++ {
		f.feedback(now.Add(time.Duration(i)*40*time.Millisecond), rtt+60*time.Millisecond, 4, true)
	}
	if f.startup || f.inflated < 2 {
		t.Fatal("persistent queue did not end startup")
	}
}

func TestUDPStreamSlowUplinkCanDrain(t *testing.T) {
	now := time.Now()
	f := streamFlow{window: udpStreamWindow, base: 200 * time.Millisecond, baseAt: now, rtt: 650 * time.Millisecond}
	f.feedback(now, 650*time.Millisecond, 4, true)
	f.feedback(now.Add(200*time.Millisecond), 650*time.Millisecond, 4, true)
	if f.window >= udpStreamWindow || f.window < 16 {
		t.Fatalf("uplink window %d", f.window)
	}
	f.pace(now, 8, udpStreamSafeChunk)
	if wait := f.pace(now, 9, udpStreamSafeChunk); wait <= 10*time.Millisecond || wait > 40*time.Millisecond {
		t.Fatalf("uplink wait %v", wait)
	}
}

func TestUDPStreamWaitsForInitialParity(t *testing.T) {
	now := time.Now()
	for _, stream := range []bool{true, false} {
		l := newFECLink(nil, func([]byte) {}, func([]byte) {})
		if stream {
			l.stream = &udpStreamConn{}
		}
		g := l.track(1, now)
		l.maintain(now.Add(25 * time.Millisecond))
		if (g.attempts == 0) != stream {
			t.Fatalf("stream=%v attempts=%d", stream, g.attempts)
		}
		l.maintain(now.Add(45 * time.Millisecond))
		if g.attempts != 1 {
			t.Fatalf("missing repair request for stream=%v", stream)
		}
		l.close()
	}
}

func TestUDPStreamTrainUsesOnlyOriginalSpans(t *testing.T) {
	var train streamTrain
	start := time.Now()
	packet := make([]byte, 1024)
	packet[9] = 4
	binary.BigEndian.PutUint64(packet, 1)
	train.observe(packet, start)
	packet[8] = 2 // even with a lost fragment, the span covers two intervals
	train.observe(packet, start.Add(4*time.Millisecond))
	packet[8] = 1
	train.observe(packet, start.Add(5*time.Millisecond))
	packet[8] = 3
	train.observe(packet, start.Add(6*time.Millisecond))
	// Starting a new record after an idle period adds no bytes or time.
	binary.BigEndian.PutUint64(packet, 2)
	packet[8] = 0
	train.observe(packet, start.Add(time.Second))
	want := int(float64(len(packet)+fecHeader+fxpUDPHeaderSize+fxpUDPAuthTagSize+28)/.002/streamRateUnit + .5)
	if got := train.report(); got != want || train.report() != 0 {
		t.Fatalf("serialization estimate %d, want %d once", got, want)
	}
}

func TestUDPStreamReportCompatibility(t *testing.T) {
	now := time.Now()
	var report []byte
	l := newFECLink(nil, func(frame []byte) { report = frame }, func([]byte) {})
	defer l.close()
	l.stream = &udpStreamConn{}
	l.train.bytes, l.train.elapsed = 512*streamRateUnit, time.Second
	l.sample = 64
	l.maintain(now)
	if len(report) != fecHeader+fecReportSize || report[1] != fecReport || binary.BigEndian.Uint16(report[2:4]) != 512 {
		t.Fatalf("unexpected stream report %x", report)
	}
	l.receive(report, now)
	if l.stream.flow.wireRate != 512*streamRateUnit {
		t.Fatal("report ignored")
	}
	// Older senders leave both unused fields zero. Process their loss
	// sample, without overwriting or refreshing the new estimate.
	report[2], report[3] = 0, 0
	binary.BigEndian.PutUint64(report[4:], 2)
	binary.BigEndian.PutUint16(report[fecHeader+2:], 16)
	l.receive(report, now.Add(time.Second))
	if l.loss <= 0 || l.stream.flow.wireAt != now {
		t.Fatal("legacy report failed")
	}
}

func TestUDPStreamPacingClocks(t *testing.T) {
	now := time.Now()
	s := &udpStreamConn{fec: &fecLink{}}
	f := &s.flow
	f.window = udpStreamWindow
	if s.paceRecord(now, 0, 8192) != 0 || s.paceRecord(now, 1, 8192) != 25*time.Millisecond {
		t.Fatal("cold bulk flight was not paced by bytes")
	}
	now = now.Add(3 * time.Second)
	f.pacingRate = 1000 * 1024
	f.wireFeedback(now, 125, 0) // 2,048,000 B/s
	if s.paceRecord(now, 0, 4096) != 0 {
		t.Fatal("idle stream retained debt")
	}
	s.fec.wireBytes.Add(12 * 1024)
	if wait := s.paceRecord(now, 1, 4096); wait != 6*time.Millisecond {
		t.Fatalf("wire deadline %v", wait)
	}
	s.fec.wireBytes.Add(4 * 1024)
	if wait := s.paceRecord(now, 2, 4096); wait != 8*time.Millisecond {
		t.Fatalf("parity was charged twice, deadline %v", wait)
	}
	s.fec.wireBytes.Add(256 << 10)
	if s.paceRecord(now.Add(3*time.Second), 0, 4096) != 0 {
		t.Fatal("stale estimate throttled a new flight")
	}
}

func TestUDPStreamLossyWireRate(t *testing.T) {
	now := time.Now()
	f := streamFlow{base: 150 * time.Millisecond, rtt: 160 * time.Millisecond, wireLoss: .30,
		wireRate: 2e6, bandwidth: 40e6}
	if got := f.lossyWireRate(now); got != 1.8e6 {
		t.Fatalf("missing samples bypassed cap: %v", got)
	}
	f.bandwidthSamples[0] = streamBandwidthSample{now.Add(-2 * time.Second), 80e6}
	f.bandwidthSamples[1] = streamBandwidthSample{now, 8e6}
	f.bandwidthSamples[2] = streamBandwidthSample{now, 12e6}
	if got := f.lossyWireRate(now); got < 30e6 || got > 31e6 {
		t.Fatalf("distorted train or compressed ACK determined rate: %v", got)
	}
	f.queue = 30 * time.Millisecond
	if got := f.lossyWireRate(now); got < 19e6 || got > 20e6 {
		t.Fatalf("queue did not drain: %v", got)
	}
	f.wireRate = 50e6
	if got := f.lossyWireRate(now); got != 45e6 {
		t.Fatalf("credible wire cap changed: %v", got)
	}
	f.wireRate, f.wireLoss = 2e6, .06
	if got := f.lossyWireRate(now); got != 1.8e6 {
		t.Fatalf("low loss triggered fallback: %v", got)
	}
}

func TestUDPStreamStartupProbeRequiresFreshEvidence(t *testing.T) {
	now := time.Now()
	f := streamFlow{startup: true, bandwidth: 1 << 20, rtt: 200 * time.Millisecond, base: 200 * time.Millisecond}
	if got := f.probeRate(now, 1.85); got != f.bandwidth {
		t.Fatal("probed without receiver observation")
	}
	f.wireFeedback(now, 65535, .25)
	if got := f.probeRate(now, 1.85); got != 4<<20 {
		t.Fatalf("unbounded coalesced probe: %.0f", got)
	}
	if got := f.probeRate(now, .85); got != f.bandwidth {
		t.Fatal("probed during congestion backoff")
	}
	if got := f.probeRate(now.Add(2*f.base), 1.85); got != 1<<20 {
		t.Fatal("probe replaced measured rate")
	}
	f.startupProbeEnd = time.Time{}
	if got := f.probeRate(now.Add(2*time.Second), 1.85); got != f.bandwidth {
		t.Fatal("probed on stale feedback")
	}
}

func TestUDPStreamRepairWaitTracksPathRTT(t *testing.T) {
	tx, _ := streamTestPair(t)
	now := time.Now()
	tx.fec.sendWire = func([]byte) {}
	r := &tx.fec.paths.routes[0]
	r.ack, r.rtt = now, 270*time.Millisecond
	g := tx.fec.track(1, now)
	tx.fec.maintain(now.Add(40 * time.Millisecond))
	tx.fec.maintain(now.Add(250 * time.Millisecond))
	if g.attempts != 1 {
		t.Fatal("requested another repair with the first still in flight")
	}
	tx.fec.maintain(now.Add(350 * time.Millisecond))
	if g.attempts != 2 {
		t.Fatal("second repair not requested before expiry")
	}
}
