package main

import (
	"encoding/binary"
	"time"
)

// Amortize packet overhead on a busy, verified path. Four 1000-byte
// datagrams fit in three protected shards. Small datagrams can share one
// shard after bulk traffic is established and their arrival rate can fill a
// batch quickly, while sparse and low-rate flows stay immediate.
const (
	fecBatchMax   = 4
	fecBatchBytes = (fecBatchMax - 1) * (fecMaxShard - fecMeta)
	// Small packets only benefit from aggregation when their arrival rate is
	// high enough to fill a batch without adding noticeable queueing latency.
	fecSmallBatchMaxInterval = 50 * time.Microsecond
)

type fecBatch struct {
	buf   []byte
	count int
	at    time.Time
}

func (l *fecLink) sendBulk(data []byte, now time.Time) {
	b := &l.batch
	n := len(data) + 2
	smallBatchReady := len(data) >= 256
	if len(data) >= 64 && len(data) < 256 {
		smallBatchReady = !l.lastSmall.IsZero() && now.Sub(l.lastSmall) <= fecSmallBatchMaxInterval
		l.lastSmall = now
	} else {
		l.lastSmall = time.Time{}
	}
	eligible := l.striped && !now.Before(l.pressureUntil) && l.multipath && l.mtu == fxpUDPMaxWirePacketSize && n <= fecBatchBytes/fecBatchMax && smallBatchReady && now.Sub(l.lastBulk) < fecFlush
	if b.count > 0 && (!eligible || now.Sub(b.at) >= time.Millisecond) {
		l.flushBatch(now)
	}
	if eligible && b.count == 0 {
		eligible = l.wideReady(now)
	}
	if !eligible || !l.reserve(n) {
		l.flushBatch(now)
		l.transmit(data, now)
		return
	}
	if b.count == 0 {
		b.at = now
		if b.buf == nil {
			b.buf = make([]byte, 0, fecBatchBytes)
		}
	}
	b.buf = binary.BigEndian.AppendUint16(b.buf, uint16(len(data)))
	b.buf = append(b.buf, data...)
	b.count++
	if b.count == fecBatchMax {
		l.flushBatch(now)
	}
}

func (l *fecLink) flushBatch(now time.Time) {
	b := &l.batch
	if b.count == 0 {
		return
	}
	l.release(len(b.buf))
	// A short tail should not couple losses unless it saves a packet.
	if len(b.buf) > (b.count-1)*(fecMaxShard-fecMeta) || !l.wideReady(now) {
		for p := b.buf; len(p) > 0; {
			n := 2 + int(binary.BigEndian.Uint16(p))
			l.transmit(p[2:n], now)
			p = p[n:]
		}
	} else {
		l.transmitFrame(b.buf, now, true)
	}
	b.count = 0
	b.buf = b.buf[:0]
}

func (l *fecLink) unpack(p []byte, packed bool) {
	if !packed {
		l.output(p)
		return
	}
	if len(p) > fecBatchBytes {
		return
	}
	var parts [fecBatchMax][]byte
	count := 0
	for len(p) > 0 {
		if len(p) < 2 || count == len(parts) {
			return
		}
		n := int(binary.BigEndian.Uint16(p))
		p = p[2:]
		if n == 0 || n > len(p) {
			return
		}
		parts[count] = p[:n:n]
		p = p[n:]
		count++
	}
	for _, part := range parts[:count] {
		l.output(part)
	}
}
