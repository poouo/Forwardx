package main

import (
	"encoding/binary"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// A link terminates at each hop. Feedback and repair requests travel back
// through the matching encrypted session, never to the business socket.
type fecLink struct {
	mu                       sync.Mutex
	closed                   bool
	timer                    *time.Timer
	slowTimer                bool
	budget                   *fxpUDPQueueRuleBudget
	used                     int
	output                   func([]byte)
	stream                   *udpStreamConn
	train                    streamTrain
	wireBytes                atomic.Int64
	sendWire                 func([]byte)
	tx                       [fecLanes]*fecBlock
	nextLane                 int
	batch                    fecBatch
	dataAt                   time.Time
	lastBulk                 time.Time
	lastSmall                time.Time
	pressureUntil            time.Time
	striped                  bool
	sent, rx                 map[uint64]*fecBlock
	oldest, newest           *fecBlock
	group, message, highest  uint64
	delivery                 fecDelivery
	loss                     float64
	sample, missing          int
	cleanSamples             int
	repairCredit             int
	lastReport, lastFeedback time.Time
	reportID, feedbackID     uint64
	mtu, probeSize           int
	probeID                  uint64
	probeAt                  time.Time
	probeFailures            int
	paths                    fecPaths
	multipath                bool
	pacer                    *fecPacer
	replay                   fecWindow
	retired                  fecWindow
	writeFailed              bool
	pendingRepairs           [][]byte

	lastStats                                      time.Time
	receivedData, recovered, requested, sentParity uint64
}

func newFECLink(budget *fxpUDPQueueRuleBudget, send, deliver func([]byte)) *fecLink {
	// Start conservatively until the first loss estimate arrives.
	return &fecLink{budget: budget, repairCredit: fecK, sendWire: send, output: deliver,
		loss: 0.001, mtu: fxpUDPMaxWirePacketSize, pacer: newFECPacer(),
		sent: make(map[uint64]*fecBlock), rx: make(map[uint64]*fecBlock),
		delivery: fecDelivery{pending: make(map[uint64]*fecMessage), ready: make(map[uint64]*fecMessage)}}
}

func bindFEC(cfg config, budget *fxpUDPQueueRuleBudget, conn *net.UDPConn, addr *net.UDPAddr, codec *fxpUDPCodec, seq *atomic.Uint64, deliver func([]byte)) *fecLink {
	if cfg.TransportVersion != "v2udp" {
		return nil
	}
	l := newFECLink(budget, nil, deliver)
	l.paths.routes[0] = fecPath{conn: conn, peer: addr}
	// Only the dialing end opens additional ports. Replies must use the
	// listening port so that the same NAT mapping works in both directions.
	if codec.packetType == fxpUDPTypeReturn || codec.packetType == fxpUDPTypeStreamReturn {
		for i := 1; i < fecPathCount; i++ {
			l.paths.routes[i].conn = conn
		}
		l.multipath = true
	}
	var scratch []byte
	l.sendWire = func(b []byte) {
		if b[1] == fecParity {
			l.sentParity++
		}
		var idx int
		if b[1] == fecPathPing || b[1] == fecWideProbe || b[1] == fecWideAck {
			idx = int(b[2])
		} else if b[1] == fecPathReport {
			// Confirm both directions of this port even if the other is down.
			idx = int(b[3])
		} else {
			now := time.Now()
			if b[1] == fecData || b[1] == fecDataRepair {
				// Use the same route snapshot that sized this datagram. All
				// fragments are emitted under the link lock.
				now = l.dataAt
			}
			idx = l.paths.choose(now, len(b) > fxpUDPFragmentPayloadSize)
			if idx < 0 {
				// No route still has a current large-packet proof. Discard
				// stale parity instead of sending an oversized packet.
				if b[1] == fecData || b[1] == fecDataRepair {
					l.writeFailed = true
				}
				return
			}
		}
		route := &l.paths.routes[idx]
		if route.conn == nil || route.peer == nil {
			if b[1] == fecData || b[1] == fecDataRepair {
				l.writeFailed = true
			}
			return
		}
		route.seq++
		b[12] = byte(idx)
		binary.BigEndian.PutUint32(b[13:], route.seq)
		p := fxpUDPPacket{packetType: codec.packetType, tunnelID: codec.tunnelID, ruleID: codec.ruleID, sessionID: codec.sessionID, payload: b}
		var err error
		wireLen := 0
		p.sequence, err = nextFXPUDPSequence(seq)
		if err == nil {
			var wire []byte
			if scratch == nil {
				scratch = make([]byte, fecWideWire)
			}
			wire, err = codec.sealInto(p, scratch)
			if err == nil {
				wireLen = len(wire)
				_, err = route.conn.WriteToUDP(wire, route.peer)
			}
		}
		if err != nil && (b[1] == fecData || b[1] == fecDataRepair) {
			l.writeFailed = true
		}
		if err != nil && !isClosedErr(err) {
			fxpUDPDropLog.Printf("FXP UDP optimized write failed tunnel=%d rule=%d: %v", codec.tunnelID, codec.ruleID, err)
		}
		if err == nil {
			if l.stream == nil {
				l.pacer.noteSent(wireLen, time.Now())
			} else if b[1] == fecData || b[1] == fecParity || b[1] == fecDataRepair {
				l.wireBytes.Add(int64(wireLen + 28))
			}
		}
	}
	return l
}

// enableMultipath is called only after the listener has attached its secondary
// socket to this session. Until then, the primary route is the only eligible
// path, which keeps partially initialized sessions on the safe route.
func (l *fecLink) enableMultipath() bool {
	if l == nil {
		return false
	}
	for i := 1; i < fecPathCount; i++ {
		if l.paths.routes[i].conn == nil {
			return false
		}
	}
	l.multipath = true
	return true
}

func (l *fecLink) reserve(n int) bool {
	// Live data and current repairs take precedence over old history when
	// several sessions share a rule budget.
	for l.oldest != nil && l.used+n > 11<<20 {
		l.forget(l.oldest)
	}
	if l.used+n > 11<<20 {
		return false
	}
	if l.budget != nil && !l.budget.reserveFEC(n) {
		if l.oldest != nil {
			l.forget(l.oldest)
			if l.budget.reserveFEC(n) {
				l.used += n
				return true
			}
		}
		return false
	}
	l.used += n
	return true
}
func (l *fecLink) release(n int) { l.used -= n; l.budget.release(n) }
func (l *fecLink) close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
	if l.timer != nil {
		l.timer.Stop()
	}
	l.release(l.used)
	l.sent, l.rx, l.delivery = nil, nil, fecDelivery{}
	clear(l.tx[:])
	l.oldest, l.newest = nil, nil
	l.pendingRepairs = nil
	l.batch = fecBatch{}
}

func (l *fecLink) arm() {
	if l.timer == nil && !l.closed {
		l.timer = time.AfterFunc(6*time.Millisecond, l.tick)
	} else if l.slowTimer && l.timer.Stop() {
		l.slowTimer = false
		l.timer = time.AfterFunc(6*time.Millisecond, l.tick)
	}
}
func (l *fecLink) tick() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	l.timer = nil
	l.slowTimer = false
	now := time.Now()
	l.maintain(now)
	if l.stream != nil {
		l.stream.flushACK()
	}
	// Keep both directions measured across short idle periods after a bulk
	// transfer, including a download started by just one client datagram.
	warm := l.probeBulk(now)
	if l.batch.count > 0 || l.tx != ([fecLanes]*fecBlock{}) || len(l.pendingRepairs) > 0 || len(l.delivery.pending)+len(l.delivery.ready) > 0 || l.sample > 0 || l.repairPending() {
		l.arm()
	} else if len(l.rx)+len(l.sent) > 0 {
		l.slowTimer = true
		l.timer = time.AfterFunc(80*time.Millisecond, l.tick)
	} else if warm {
		l.slowTimer = true
		l.timer = time.AfterFunc(250*time.Millisecond, l.tick)
	}
}

func (l *fecLink) probeBulk(now time.Time) bool {
	if !l.multipath || l.lastBulk.IsZero() || now.Sub(l.lastBulk) >= 30*time.Second {
		return false
	}
	l.pathProbe(now)
	return true
}

func (l *fecLink) repairPending() bool {
	for _, g := range l.rx {
		if !g.complete && g.attempts < 2 {
			return true
		}
	}
	return false
}

// A local socket overflow is direct evidence that this hop cannot keep
// up with offered load. Random path loss alone must not turn off recovery.
func (l *fecLink) noteOverflow(now time.Time) {
	l.mu.Lock()
	l.pressureUntil = now.Add(750 * time.Millisecond)
	l.mu.Unlock()
}

func (l *fecLink) send(data []byte) bool {
	// Keep pacing outside the link mutex. The receiver must continue handling
	// ACK, loss and repair feedback while a high-rate sender is being throttled.
	// TCP streams already pace by delivered payload, including the
	// cost of repair. A second limiter here also delays the data after
	// the stream has recorded its send time, biasing the RTT estimate.
	if l != nil && l.pacer != nil && l.stream == nil {
		// The pacer measures delivered wire bytes. It learns parity and
		// retransmission overhead from the authenticated frames it actually
		// emits, then charges each business record at that wire-cost ratio.
		l.pacer.wait(len(data))
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || len(data) > fxpUDPMaxDatagramPayload {
		return false
	}
	l.writeFailed = false
	l.sendBulk(data, time.Now())
	l.arm()
	return !l.writeFailed
}

func (l *fecLink) transmit(data []byte, now time.Time) {
	l.transmitFrame(data, now, false)
}

func (l *fecLink) transmitFrame(data []byte, now time.Time, packed bool) {
	l.dataAt = now
	if len(data) > fxpUDPMaxDatagramPayload {
		return
	}
	l.message++
	const overhead = fxpUDPHeaderSize + fxpUDPAuthTagSize + fecHeader + fecMeta
	chunk := l.mtu - overhead
	if len(data) > chunk && l.wideReady(now) {
		chunk = fecWideWire - overhead
	}
	total := max(1, (len(data)+chunk-1)/chunk)
	// Spread the bytes evenly. A tiny tail after a full-size shard would
	// otherwise inflate every parity packet to the full path MTU.
	if total > 1 {
		chunk = (len(data) + total - 1) / total
	}
	for i := 0; i < total; i++ {
		// Scatter consecutive losses across independent repair groups on
		// busy streams. Three lanes avoid synchronizing with four paths.
		// Keep interleaving across time-based flushes on a busy lossy
		// stream. A single lost burst would otherwise block every later byte.
		if l.stream != nil && !l.striped && l.loss >= .02 && now.Sub(l.lastBulk) < fecFlush {
			l.striped = true
		}
		lane := l.nextLane
		g := l.tx[lane]
		if g != nil && now.Sub(g.at) >= l.groupFlushInterval(now) {
			l.flush(now)
			lane = 0
			g = nil
		}
		if g == nil {
			l.group++
			g = &fecBlock{id: l.group, at: now}
			l.tx[lane] = g
		}
		if l.striped {
			l.nextLane = (lane + 1) % len(l.tx)
		}
		p := data[i*chunk : min(len(data), (i+1)*chunk)]
		frame := make([]byte, fecHeader+fecMeta+len(p))
		s := frame[fecHeader:]
		binary.BigEndian.PutUint64(s, l.message)
		s[8], s[9] = byte(i), byte(total)
		if packed {
			s[8] |= fecPacked
		}
		binary.BigEndian.PutUint16(s[10:], uint16(len(p)))
		copy(s[fecMeta:], p)
		kind := fecData
		wireBody := s
		if len(l.pendingRepairs) > 0 {
			candidate := l.pendingRepairs[0]
			if body, ok := embedRepair(s, candidate, l.mtu); ok {
				kind, wireBody = fecDataRepair, body
				l.pendingRepairs = l.pendingRepairs[1:]
			} else {
				// A full-size carrier cannot hold a repair. Send the repair
				// separately so it is never stranded behind a large datagram.
				l.sendWire(candidate)
				l.pendingRepairs = l.pendingRepairs[1:]
			}
		}
		limit := l.generationLimit()
		count := 0
		if g.k+1 >= limit {
			count = g.k + 1
		}
		if kind == fecDataRepair {
			frame = fecFrame(kind, g.id, g.k, count, wireBody)
		} else {
			frame[0], frame[1], frame[2], frame[3] = fecVersion, kind, byte(g.k), byte(count)
			binary.BigEndian.PutUint64(frame[4:], g.id)
		}
		l.sendWire(frame)
		cost := len(frame)
		if g.k == 0 {
			cost += fecBlockCost
		}
		if !l.reserve(cost) {
			// Under pressure data still travels. Never generate a partial matrix.
			l.release(g.cost)
			l.tx[lane] = nil
			continue
		}
		g.shards[g.k] = s
		g.k++
		g.cost += cost
		g.width = max(g.width, len(s))
		if g.k >= limit {
			l.flushLane(now, lane)
			if !l.striped && now.Sub(g.at) < 2*time.Millisecond {
				l.striped = true
			}
		}
	}
	if l.multipath && l.message >= 4 {
		l.pathProbe(now)
	}
	// Avoid a 1200-byte probe for each short-lived DNS-style flow.
	if l.message >= 8 || len(data) > chunk {
		l.probe(now)
	}
}

// On a persistently lossy stream, a slightly longer repair stripe reduces
// the chance that one generation exhausts its parity and forces a costly
// ordered-stream retransmission. Keep the short flush for clean paths and
// sparse traffic so request latency is unchanged.
func (l *fecLink) groupFlushInterval(now time.Time) time.Duration {
	if l.stream != nil && l.loss >= .05 && now.Sub(l.lastBulk) < time.Second {
		return 24 * time.Millisecond
	}
	return fecFlush
}

// Widen only after measured feedback. Sparse streams still flush on time.
func (l *fecLink) generationLimit() int {
	if l.stream != nil && l.loss >= .05 {
		if l.striped && l.dataAt.Sub(l.lastBulk) < time.Second {
			return fecK
		}
		return 32
	}
	// Two clean generations are enough evidence to use the full stripe.
	if l.cleanSamples >= 2*fecK && l.loss < .003 {
		return fecK
	}
	if !l.lastFeedback.IsZero() {
		return 48
	}
	return 24
}

// embedRepair appends a complete parity frame to a DATA shard. The receiver
// extracts the original shard first and then feeds the embedded parity through
// the normal decoder. A carrier is rejected when it would exceed the probed
// authenticated payload ceiling.
func embedRepair(data, parity []byte, mtu int) ([]byte, bool) {
	if len(parity) < fecHeader+fecMeta || parity[1] != fecParity {
		return nil, false
	}
	repairBody := parity[fecHeader:]
	size := len(data) + fecEmbedMeta + len(repairBody)
	if size+fecHeader+fxpUDPAuthTagSize+fxpUDPHeaderSize > mtu {
		return nil, false
	}
	body := make([]byte, size)
	copy(body, data)
	encoded := body[len(data):]
	encoded[0], encoded[1] = fecEmbedMagic0, fecEmbedMagic1
	encoded[2], encoded[3] = parity[2], parity[3]
	copy(encoded[4:12], parity[4:12])
	binary.BigEndian.PutUint16(encoded[12:], uint16(len(repairBody)))
	copy(encoded[fecEmbedMeta:], repairBody)
	return body, true
}

func (l *fecLink) flush(now time.Time) {
	for lane := range l.tx {
		l.flushLane(now, lane)
	}
	l.nextLane, l.striped = 0, false
}

func (l *fecLink) initialRepairs(k int) int {
	n := fecRepairs(k, l.loss)
	if l.stream == nil {
		return n
	}
	// Protect short interactions. On proven clean paths avoid spending two
	// parity packets on each partially filled group of a paced transfer.
	if l.cleanSamples >= 2*fecK && l.loss < .003 && k >= 4 {
		return 1
	}
	// A lost byte blocks all later stream data. Add one shard of margin
	// on lossy paths, keeping the small-group overhead bounded.
	if l.loss >= .02 && k >= 16 {
		return min(n+1, k)
	}
	return n
}

func (l *fecLink) flushLane(now time.Time, lane int) {
	b := l.tx[lane]
	if b == nil {
		return
	}
	l.tx[lane] = nil
	if !l.lastFeedback.IsZero() && now.Sub(l.lastFeedback) > 3*time.Second {
		l.loss, l.cleanSamples, l.lastFeedback = 0.001, 0, time.Time{}
	}
	if b.k >= 16 {
		l.lastBulk = now
	}
	repairs := l.initialRepairs(b.k)
	// Cover a short burst during the first round trip before any feedback.
	if b.k >= 16 && l.lastFeedback.IsZero() {
		repairs = max(4, repairs)
	}
	if now.Before(l.pressureUntil) && b.k >= 16 {
		repairs = min(repairs, 2)
	}
	l.repairCredit = min(4*fecK, l.repairCredit+(b.k+1)/2)
	b.repair(repairs, func(frame []byte) {
		// Spread bulk parity across subsequent writes. Small packets can
		// carry a repair in the same frame. The next tick drains the tail.
		if l.striped && b.k >= 16 || l.multipath && l.loss >= .02 && b.k >= 8 && len(frame)+b.width+fecEmbedMeta+fxpUDPHeaderSize+fxpUDPAuthTagSize <= l.mtu {
			l.pendingRepairs = append(l.pendingRepairs, frame)
			for len(l.pendingRepairs) > 64 {
				l.sendWire(l.pendingRepairs[0])
				l.pendingRepairs = l.pendingRepairs[1:]
			}
			return
		}
		l.sendWire(frame)
	})
	// At 200 Mbit/s a 350 ms repair round trip needs almost 9 MB.
	// Keep the existing shared rule and process limits.
	for len(l.sent) >= fecHistory || (l.used > (11<<20)-(256<<10) && l.oldest != nil) {
		l.forget(l.oldest)
	}
	if l.newest == nil {
		l.oldest = b
	} else {
		l.newest.nextSent = b
		b.prevSent = l.newest
	}
	l.newest = b
	l.sent[b.id] = b
}

func (l *fecLink) forget(b *fecBlock) {
	if b.prevSent == nil {
		l.oldest = b.nextSent
	} else {
		b.prevSent.nextSent = b.nextSent
	}
	if b.nextSent == nil {
		l.newest = b.prevSent
	} else {
		b.nextSent.prevSent = b.prevSent
	}
	delete(l.sent, b.id)
	l.release(b.cost)
}

// Free only groups the peer has retired. An incomplete group can then stay
// for a second repair round even when one RTT nearly fills the byte budget.
func (l *fecLink) acknowledge(stats []byte) {
	high := binary.BigEndian.Uint64(stats[4:])
	if high > l.group {
		return
	}
	for i := uint64(0); i < 128 && i < high; i++ {
		if stats[12+i/8]&(1<<(i%8)) != 0 {
			if b := l.sent[high-i]; b != nil {
				l.forget(b)
			}
		}
	}
}

func (l *fecLink) accept(packet fxpUDPPacket, src *net.UDPAddr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// FEC splits data before sealing. Every authenticated frame has its
	// own sequence, and never needs FXP outer fragment reassembly.
	if l.closed || packet.fragments != 0 || packet.fragment != 0 || !l.replay.accept(packet.sequence) {
		return
	}
	b := packet.payload
	now := time.Now()
	if l.multipath && !l.pathReceive(b, src, now) {
		return
	}
	l.receive(b, now)
	l.arm()
}

func (l *fecLink) receive(b []byte, now time.Time) {
	if len(b) < fecHeader || len(b) > fecMaxFrame || b[0] != fecVersion {
		return
	}
	kind := b[1]
	idx := int(b[2])
	k, id := int(b[3]), binary.BigEndian.Uint64(b[4:])
	if id == 0 && kind != fecStreamAck || id > 1<<62 {
		return
	}
	body := b[fecHeader:]

	if kind == fecDataRepair {
		if len(body) < fecMeta {
			return
		}
		dataLen := fecMeta + int(binary.BigEndian.Uint16(body[10:]))
		if dataLen < fecMeta || dataLen > len(body) || len(body[dataLen:]) < fecEmbedMeta {
			return
		}
		embedded := body[dataLen:]
		if embedded[0] != fecEmbedMagic0 || embedded[1] != fecEmbedMagic1 {
			return
		}
		repairLen := int(binary.BigEndian.Uint16(embedded[12:]))
		if repairLen < fecMeta || fecEmbedMeta+repairLen != len(embedded) {
			return
		}
		// A late or duplicate carrier can still contain a useful repair.
		l.receive(fecFrame(fecParity, binary.BigEndian.Uint64(embedded[4:12]), int(embedded[2]), int(embedded[3]), embedded[fecEmbedMeta:]), now)
		body = body[:dataLen]
		kind = fecData
	}
	switch kind {
	case fecStreamAck:
		if l.stream != nil && idx == 0 && k == 0 {
			l.stream.acknowledge(id, body, now)
		}
		return
	case fecReport:
		if len(body) != fecReportSize || id <= l.feedbackID {
			return
		}
		total, missing := int(binary.BigEndian.Uint16(body)), int(binary.BigEndian.Uint16(body[2:]))
		if total == 0 || missing > total {
			return
		}
		l.feedbackID = id
		l.acknowledge(body)
		sample := float64(missing) / float64(total)
		if missing == 0 {
			l.cleanSamples = min(4096, l.cleanSamples+total)
		} else {
			l.cleanSamples = 0
		}
		if l.lastFeedback.IsZero() {
			l.loss = sample
		} else {
			l.loss = 0.75*l.loss + 0.25*sample
		}
		if l.stream != nil {
			l.stream.largeChunks.Store(l.cleanSamples >= 2*fecK && l.loss < .003 || l.loss < .05 && l.pacer.lowQueue(now))
			if hint := idx<<8 | k; hint != 0 {
				s := l.stream
				s.sendMu.Lock()
				s.flow.wireFeedback(now, hint, l.loss)
				s.sendMu.Unlock()
			}
		}
		l.lastFeedback = now
		if l.stream == nil {
			l.pacer.feedback(sample, now)
		}
		return
	case fecRequest:
		g := l.sent[id]
		// The receiver reports what arrived, even if it lost every parity
		// packet and cannot know the source count. Ignore duplicate requests.
		if len(body) != 0 || g == nil || idx > g.k || k <= g.attempts || k > 2 || now.Sub(g.at) > fecKeep {
			return
		}
		if now.Before(l.pressureUntil) && g.k >= 16 {
			return
		}
		g.attempts = k
		l.cleanSamples = 0
		deficit := g.k - idx
		// If all originals arrived but the closing parity was lost, just
		// repeat the dimensions once to let the receiver retire the group.
		n := 1
		if deficit > 0 {
			n = deficit + max(4, deficit/4)
		}
		n = min(l.repairCredit, fecMaxRepair-g.repairs, n)
		l.repairCredit -= n
		g.repair(n, l.sendWire)
		return
	case fecProbe:
		if len(body) >= 2 && int(binary.BigEndian.Uint16(body)) == len(b)+fxpUDPHeaderSize+fxpUDPAuthTagSize {
			l.sendWire(fecFrame(fecProbeAck, id, 0, 0, body[:2]))
		}
		return
	case fecProbeAck:
		if len(body) == 2 && id == l.probeID && int(binary.BigEndian.Uint16(body)) == l.probeSize {
			if l.probeSize < 600 {
				return
			}
			l.mtu = l.probeSize
			l.probeSize = 0
			l.probeFailures = 0
		}
		return
	case fecData:
		l.receivedData++
		if idx >= fecK || k != 0 && k != idx+1 || !validFECShard(body) {
			return
		}
		if l.stream != nil {
			l.train.observe(body, now)
		}
	case fecParity:
		if k < 1 || k > fecK || idx >= fecMaxRepair || len(body) < fecMeta {
			return
		}
	default:
		return
	}
	if id+fecHistory <= l.highest || l.retired.seen(id) {
		return
	}
	if id > l.highest {
		// Cover entirely erased groups, but never allocate an unbounded gap.
		for gap := max(l.highest+1, max(id, 5)-4); gap < id; gap++ {
			l.track(gap, now)
		}
		l.highest = id
	}
	g := l.rx[id]
	if g == nil {
		g = l.track(id, now)
	}
	if g == nil {
		if kind == fecData {
			l.deliver(body, now)
		}
		return
	}
	if g.complete {
		// A parity packet can overtake originals on another path. Account
		// for late originals without delivering them a second time.
		if kind == fecData && idx < g.k && g.shards[idx] == nil {
			g.shards[idx] = []byte{}
			g.original++
			if g.original == g.k {
				l.retire(g)
			}
		}
		return
	}
	slot := idx
	if kind == fecParity {
		if g.k > 0 && g.k != k || g.width > len(body) || g.repairs > 0 && g.width != len(body) {
			return
		}
		for i := k; i < fecK; i++ {
			if g.shards[i] != nil {
				return
			}
		}
		g.k = k
		slot += fecK
	} else if g.k > 0 && (idx >= g.k || g.repairs > 0 && len(body) > g.width) {
		return
	}
	if g.shards[slot] != nil {
		return
	}
	if kind == fecData {
		l.deliver(body, now)
	}
	if !l.reserve(len(body)) {
		return
	}
	g.cost += len(body)
	g.shards[slot] = body
	g.received++
	g.width = max(g.width, len(body))
	if kind == fecParity {
		g.repairs = max(g.repairs, idx+1)
	} else {
		g.original++
		if g.original == 16 {
			l.lastBulk = now
		}
		if k > 0 && g.k == 0 {
			g.k = k
		}
	}
	g.recover(func(p []byte) { l.recovered++; l.deliver(p, now) })
	if g.complete {
		if g.original == g.k {
			l.retire(g)
		} else {
			// Only loss reporting waits. Recovery and delivery stay immediate.
			g.next = now.Add(fecWait)
		}
	}

}

func (l *fecLink) track(id uint64, now time.Time) *fecBlock {
	if len(l.rx) >= fecHistory {
		oldest := uint64(1 << 63)
		for key := range l.rx {
			oldest = min(oldest, key)
		}
		if oldest >= id {
			return nil
		}
		l.retire(l.rx[oldest])
	}
	if !l.reserve(fecBlockCost) {
		return nil
	}
	wait := 20 * time.Millisecond
	if l.stream != nil {
		// Allow the 24 ms bulk flush and a tick of scheduling jitter
		// before requesting more parity for a still-open stripe.
		wait = 40 * time.Millisecond
	}
	g := &fecBlock{id: id, at: now, next: now.Add(wait), cost: fecBlockCost}
	l.rx[id] = g
	return g
}

func (l *fecLink) retire(g *fecBlock) {
	if g.cost == 0 {
		return
	}
	k := g.k
	if k == 0 {
		k = max(1, g.original+1)
	}
	l.sample += k
	l.missing += max(0, k-g.original)
	l.retired.accept(g.id)
	delete(l.rx, g.id)
	l.release(g.cost)
	g.cost = 0
}

func (l *fecLink) maintain(now time.Time) {
	l.flushBatch(now)
	if fxpVerboseLogs && now.Sub(l.lastStats) >= time.Second {
		l.lastStats = now
		if s := l.stream; s != nil {
			s.sendMu.Lock()
			f := &s.flow
			fxpVerbosef("V2 UDP stream pending=%d window=%d rtt=%v base=%v queue=%v delivered=%.2f pace=%.2f wire=%.2f Mbps retries=%d", len(s.pending), f.window, f.rtt, f.base, f.queue, f.bandwidth*8e-6, f.pacingRate*8e-6, f.wireRate*8e-6, s.retries)
			s.sendMu.Unlock()
		}
		fxpVerbosef("V2 UDP tx=%d parity=%d rx=%d recovered=%d requests=%d loss=%.4f cache=%d paths=%d/%d/%d/%d", l.message, l.sentParity, l.receivedData, l.recovered, l.requested, l.loss, l.used, l.paths.routes[0].seq, l.paths.routes[1].seq, l.paths.routes[2].seq, l.paths.routes[3].seq)
	}
	for _, g := range l.tx {
		if g != nil && now.Sub(g.at) >= l.groupFlushInterval(now) {
			l.flush(now)
			break
		}
	}
	if len(l.pendingRepairs) > 0 {
		for _, frame := range l.pendingRepairs {
			l.sendWire(frame)
		}
		l.pendingRepairs = nil
	}
	for l.oldest != nil && now.Sub(l.oldest.at) > fecKeep {
		l.forget(l.oldest)
	}
	for id, g := range l.rx {
		if now.Sub(g.at) >= fecDeadline || id+fecHistory <= l.highest || g.complete && !now.Before(g.next) {
			l.retire(g)
		} else if !g.complete && g.attempts < 2 && !now.Before(g.next) {
			g.attempts++
			l.requested++
			l.sendWire(fecFrame(fecRequest, id, g.received, g.attempts, nil))
			if g.attempts == 1 || l.missing > 0 {
				l.sendWire(fecFrame(fecRequest, id, g.received, g.attempts, nil))
			}
			retry := 190 * time.Millisecond
			if l.stream != nil {
				// The request and reply can take a full RTT. Leave time
				// for the second repair before the block expires.
				for i := range l.paths.routes {
					r := &l.paths.routes[i]
					if r.ready(now) {
						retry = max(retry, min(fecDeadline/2, r.rtt+fecWait))
					}
				}
			}
			g.next = now.Add(retry)
		}
	}
	if l.sample > 0 && (l.sample >= 48 || now.Sub(l.lastReport) >= 200*time.Millisecond) && now.Sub(l.lastReport) >= 30*time.Millisecond {
		l.reportID++
		var stats [fecReportSize]byte
		binary.BigEndian.PutUint64(stats[4:], l.highest)
		for i := uint64(0); i < 128 && i < l.highest; i++ {
			if l.retired.seen(l.highest - i) {
				stats[12+i/8] |= 1 << (i % 8)
			}
		}
		binary.BigEndian.PutUint16(stats[:], uint16(min(l.sample, 65535)))
		binary.BigEndian.PutUint16(stats[2:], uint16(min(l.missing, 65535)))
		hint := l.train.report()
		l.sendWire(fecFrame(fecReport, l.reportID, hint>>8, hint&255, stats[:]))
		l.sample, l.missing = 0, 0
		l.lastReport = now
	}
	for l.delivery.oldest != nil && now.Sub(l.delivery.oldest.at) > fecDeadline {
		l.delivery.discardOldest(l)
	}
	if !l.delivery.gap.IsZero() {
		l.delivery.drain(l, now)
	}
}

// Probe the authenticated FXP payload ceiling with actual delivery feedback.
// Back off after repeated missing ACKs and periodically try growing again.
func (l *fecLink) probe(now time.Time) {
	if l.probeSize != 0 {
		if now.Sub(l.probeAt) < 600*time.Millisecond {
			return
		}
		l.probeFailures++
		if l.probeFailures >= 3 {
			if l.probeSize <= l.mtu {
				l.mtu = max(600, l.mtu-120)
			}
			l.probeFailures = 0
			l.probeSize = 0
		}
	} else if !l.probeAt.IsZero() && now.Sub(l.probeAt) < 15*time.Second {
		return
	}
	if l.probeSize == 0 {
		l.probeSize = l.mtu
		if l.mtu < fxpUDPMaxWirePacketSize && l.probeID%2 == 0 {
			l.probeSize = min(fxpUDPMaxWirePacketSize, l.mtu+120)
		}
	}
	l.probeID++
	l.probeAt = now
	body := make([]byte, l.probeSize-fxpUDPHeaderSize-fxpUDPAuthTagSize-fecHeader)
	binary.BigEndian.PutUint16(body, uint16(l.probeSize))
	l.sendWire(fecFrame(fecProbe, l.probeID, 0, 0, body))
}
