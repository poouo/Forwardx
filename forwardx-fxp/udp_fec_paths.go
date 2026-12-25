package main

import (
	"encoding/binary"
	"net"
	"sync"
	"time"
)

const fecPathCount = 4

// Multiple source ports can select different ECMP paths to the same endpoint.
// Share the additional sockets across sessions of the listener.
func fecExtraSockets(cfg config, base *net.UDPConn, wg *sync.WaitGroup, onPacket func(uint64, *net.UDPAddr, []byte)) []*net.UDPConn {
	if cfg.TransportVersion != "v2udp" {
		return nil
	}
	if base == nil {
		return nil
	}
	extras := make([]*net.UDPConn, 0, fecPathCount-1)
	addr := *base.LocalAddr().(*net.UDPAddr)
	for i := 0; i < fecPathCount-1; i++ {
		addr.Port = 0
		extra, err := net.ListenUDP("udp", &addr)
		if err != nil {
			for _, opened := range extras {
				_ = opened.Close()
			}
			return nil
		}
		tuneUDPConn(extra, "FXP UDP secondary", fxpUDPListenBufferBytes)
		tuneOptimizedUDPConn(extra, fxpUDPListenBufferBytes)
		extras = append(extras, extra)
		startFECReader(extra, wg, onPacket)
	}
	return extras
}

func startFECReader(conn *net.UDPConn, wg *sync.WaitGroup, onPacket func(uint64, *net.UDPAddr, []byte)) {
	startFXPUDPSessionWorker(wg, func() {
		buf := make([]byte, fecWideWire+1)
		for {
			n, src, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			if id, ok := fxpUDPSessionID(buf[:n]); ok && n <= fecWideWire && onPacket != nil {
				onPacket(id, src, buf[:n])
			}
		}
	})
}

func fecPeer(cfg config, addr *net.UDPAddr) *net.UDPAddr {
	if cfg.TransportVersion != "v2udp" {
		return addr
	}
	// A rule/session remains pinned to the same upstream IP and zone. Port
	// changes are recorded only after authentication and replay admission.
	return &net.UDPAddr{IP: addr.IP, Zone: addr.Zone}
}

type fecPath struct {
	wideSent, wideAck              time.Time
	wideID                         uint64
	conn                           *net.UDPConn
	peer                           *net.UDPAddr
	seq, high, lastHigh, confirmed uint32
	arrivals                       int
	seenSeq                        [64]uint32
	seen                           [64]bool
	highSet, reported              bool
	lastReport, ack, started       time.Time
	lastPing                       time.Time
	pingSeq                        uint32
	rtt                            time.Duration
	minRTT                         time.Duration
	loss                           float64
}
type fecPaths struct {
	routes [fecPathCount]fecPath
	count  uint64
}

func (p *fecPaths) selectPath(now time.Time) int { return p.choose(now, false) }

func (r *fecPath) ready(now time.Time) bool {
	return r.conn != nil && r.peer != nil && !r.ack.IsZero() && now.Sub(r.ack) <= time.Second
}

func (r *fecPath) wide(now time.Time) bool {
	return !r.wideAck.IsZero() && now.Sub(r.wideAck) < 15*time.Second
}

func (l *fecLink) wideReady(now time.Time) bool {
	if !l.multipath || l.mtu != fxpUDPMaxWirePacketSize {
		return false
	}
	for i := range l.paths.routes {
		r := &l.paths.routes[i]
		if r.ready(now) && r.wide(now) {
			return true
		}
	}
	return false
}

func (p *fecPaths) choose(now time.Time, wide bool) int {
	// Stripe across comparable confirmed paths. A single delayed report
	// should not move the entire stream onto one port and overload it.
	bestLoss, bestRTT := 1.0, time.Duration(0)
	var active [fecPathCount]int
	n := 0
	for i := range p.routes {
		r := &p.routes[i]
		if !r.ready(now) || wide && !r.wide(now) {
			continue
		}
		active[n] = i
		n++
		bestLoss = min(bestLoss, r.loss)
		if r.rtt > 0 && (bestRTT == 0 || r.rtt < bestRTT) {
			bestRTT = r.rtt
		}
	}
	if n == 0 {
		if wide {
			return -1
		}
		return 0
	}
	// Reports lag by a full RTT. A narrow cut-off repeatedly overloads
	// the last surviving route during bursts affecting all four ports.
	keep := 0
	for _, i := range active[:n] {
		r := &p.routes[i]
		if r.loss > bestLoss+.12 {
			continue
		}

		active[keep] = i
		keep++
	}
	// When all measurements are available, drop paths with a large delay
	// difference only if a low-loss alternative remains.
	fast := 0
	for _, i := range active[:keep] {
		if bestRTT == 0 || p.routes[i].rtt <= bestRTT+max(10*time.Millisecond, bestRTT/8) {
			active[fast] = i
			fast++
		}
	}
	if fast > 0 {
		keep = fast
	}
	idx := active[p.count%uint64(keep)]
	p.count++
	return idx
}

func fecPathSeqAfter(a, b uint32) bool {
	return int32(a-b) > 0
}

func (l *fecLink) pathReceive(body []byte, src *net.UDPAddr, now time.Time) bool {
	if len(body) < fecHeader || len(body) > fecMaxFrame || body[0] != fecVersion || int(body[12]) >= fecPathCount || body[1] < fecData || body[1] > fecStreamAck || body[1] == fecStreamAck && l.stream == nil {
		return false
	}
	index := int(body[12])
	if body[1] == fecPathReport && (len(body) != fecHeader+4 || body[2] > 100 || int(body[3]) >= fecPathCount || int(body[3]) != index) {
		return false
	}
	if body[1] == fecPathPing && (len(body) != fecHeader || int(body[2]) != index) {
		return false
	}
	route := &l.paths.routes[index]
	if (body[1] == fecWideProbe || body[1] == fecWideAck) && (int(body[2]) != index || body[1] == fecWideProbe && len(body) != fecMaxFrame || body[1] == fecWideAck && len(body) != fecHeader) {
		return false
	}
	seq := binary.BigEndian.Uint32(body[13:])
	if src != nil && (!route.highSet || fecPathSeqAfter(seq, route.high)) {
		if route.peer != nil && !udpAddrEqual(route.peer, src) {
			route.ack, route.wideAck, route.wideSent = time.Time{}, time.Time{}, time.Time{}
		}
		route.peer = src
	}
	if !route.highSet || fecPathSeqAfter(seq, route.high) {
		route.high, route.highSet = seq, true
	}
	if !route.reported || fecPathSeqAfter(seq, route.lastHigh) {
		slot := seq % uint32(len(route.seenSeq))
		if !route.seen[slot] || route.seenSeq[slot] != seq {
			route.seen[slot], route.seenSeq[slot] = true, seq
			route.arrivals++
		}
	}
	if body[1] == fecPathReport {
		r := &l.paths.routes[body[3]]
		high := binary.BigEndian.Uint32(body[fecHeader:])
		if fecPathSeqAfter(high, r.confirmed) && !fecPathSeqAfter(high, r.seq) {
			r.confirmed = high
			r.ack = now
			if !r.lastPing.IsZero() && high == r.pingSeq {
				sample := now.Sub(r.lastPing)
				if r.rtt == 0 {
					r.rtt = sample
				} else {
					r.rtt = (r.rtt*3 + sample) / 4
				}
				if r.minRTT == 0 || sample < r.minRTT {
					r.minRTT = sample
				}
				l.pacer.rttFeedback(r.rtt, r.minRTT, now)
				r.lastPing = time.Time{}
			}
			r.loss = 0.875*r.loss + 0.00125*float64(body[2])
		}
		return false
	}
	span := route.high - route.lastHigh
	if body[1] == fecPathPing || !route.reported || span >= 256 || now.Sub(route.lastReport) > 150*time.Millisecond && span > 0 {
		if span == 0 || !route.highSet {
			return body[1] != fecPathPing && body[1] != fecWideAck && body[1] != fecWideProbe
		}
		loss := 100 * max(0, int(span)-route.arrivals) / int(span)
		var ack [4]byte
		binary.BigEndian.PutUint32(ack[:], route.high)
		l.sendWire(fecFrame(fecPathReport, 1, loss, index, ack[:]))
		route.lastHigh, route.arrivals, route.lastReport, route.reported = route.high, 0, now, true
		route.seen, route.seenSeq = [64]bool{}, [64]uint32{}
	}
	switch body[1] {
	case fecWideProbe:
		l.sendWire(fecFrame(fecWideAck, binary.BigEndian.Uint64(body[4:]), index, 0, nil))
		return false
	case fecWideAck:
		if !route.wideSent.IsZero() && now.Sub(route.wideSent) < 2*time.Second && binary.BigEndian.Uint64(body[4:]) == route.wideID {
			route.wideAck = now
		}
		return false
	}
	return body[1] != fecPathPing
}

func (l *fecLink) pathProbe(now time.Time) {
	for i := range l.paths.routes {
		r := &l.paths.routes[i]
		if i == 0 && r.started.IsZero() {
			r.started = now
			continue
		}
		if r.conn == nil || r.peer == nil || now.Sub(r.started) < 500*time.Millisecond {
			continue
		}
		r.started = now
		r.lastPing = now
		r.pingSeq = r.seq + 1
		l.sendWire(fecFrame(fecPathPing, 1, i, 0, nil))
		// A small ACK cannot prove that full datagrams pass on this port.
		// Probe each confirmed route independently before lifting its ceiling.
		if l.message >= 8 && l.mtu == fxpUDPMaxWirePacketSize && now.Sub(r.wideAck) >= 10*time.Second && now.Sub(r.wideSent) >= time.Second {
			r.wideID++
			r.wideSent = now
			l.sendWire(fecFrame(fecWideProbe, r.wideID, i, 0, make([]byte, fecMaxFrame-fecHeader)))
		}
	}
}
