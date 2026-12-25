package main

import (
	"encoding/binary"
	"math"
	"sync"
	"time"

	"github.com/klauspost/reedsolomon"
)

// All symbols and feedback are inside the ordinary authenticated FXP envelope.
// A symbol is one fragment, so parity packets never need outer fragmentation.
const (
	fecData byte = iota + 1
	fecParity
	fecRequest
	fecReport
	fecProbe
	fecProbeAck
	fecPathPing
	fecPathReport
	fecDataRepair // DATA carrying one repair shard for an earlier generation

	fecWideProbe
	fecWideAck
	fecStreamAck // cumulative stream ACK, authenticated but never batched

	fecVersion     = 5
	fecPacked      = 0x80 // high bit of fragment index, datagram boundaries in payload
	fecReportSize  = 28   // sample, loss, highest group and 128 retired bits
	fecBlockCost   = 4096
	fecLanes       = 3
	fecK           = 64
	fecMaxRepair   = 96
	fecHeader      = 17   // version, type, index, count, group ID, path, path sequence
	fecMeta        = 12   // datagram ID, fragment, total, original fragment size
	fecWideWire    = 1452 // IPv6 UDP payload with a 1500-byte path MTU
	fecMaxFrame    = fecWideWire - fxpUDPHeaderSize - fxpUDPAuthTagSize
	fecMaxShard    = fecMaxFrame - fecHeader
	fecFlush       = 12 * time.Millisecond
	fecKeep        = 850 * time.Millisecond
	fecWait        = 18 * time.Millisecond
	fecDeadline    = 660 * time.Millisecond
	fecHistory     = 512
	fecEmbedMagic0 = 0xF3
	fecEmbedMagic1 = 0x01
	fecEmbedMeta   = 14 // magic, parity index, k, generation ID, shard length
)

func fecFrame(kind byte, id uint64, index, k int, body []byte) []byte {
	b := make([]byte, fecHeader+len(body))
	b[0], b[1], b[2], b[3] = fecVersion, kind, byte(index), byte(k)
	binary.BigEndian.PutUint64(b[4:], id)
	copy(b[fecHeader:], body)
	return b
}

// The matrix for a given source count is stable across initial and extra
// repairs. Bound the number of matrices and disable unbounded erasure caches.
var fecCodecs sync.Map

func fecCodec(k, r int) reedsolomon.Encoder {
	key := k*(fecMaxRepair+1) + r
	if c, ok := fecCodecs.Load(key); ok {
		return c.(reedsolomon.Encoder)
	}
	c, err := reedsolomon.New(k, r, reedsolomon.WithCauchyMatrix(), reedsolomon.WithMaxGoroutines(1), reedsolomon.WithInversionCache(false))
	if err != nil {
		panic(err)
	} // k and r are bounded positive constants at the call sites
	actual, _ := fecCodecs.LoadOrStore(key, c)
	return actual.(reedsolomon.Encoder)
}

type fecBlock struct {
	id                                                    uint64
	at                                                    time.Time
	shards                                                [fecK + fecMaxRepair][]byte
	k, width, received, original, repairs, attempts, cost int
	next                                                  time.Time
	complete                                              bool
	prevSent, nextSent                                    *fecBlock
}

// Only the scratch arrays are padded. Source data is delivered immediately
// and must never be mutated by the decoder.
func (b *fecBlock) matrix(r int) [][]byte {
	m := make([][]byte, b.k+r)
	for i := range m {
		idx := i
		if i >= b.k {
			idx = fecK + i - b.k
		}
		s := b.shards[idx]
		if s == nil {
			continue
		}
		if len(s) == b.width {
			m[i] = s
		} else {
			m[i] = make([]byte, b.width)
			copy(m[i], s)
		}
	}
	return m
}

func (b *fecBlock) repair(n int, emit func([]byte)) {
	r := min(fecMaxRepair, b.repairs+n)
	if b.k == 0 || r <= b.repairs {
		return
	}
	// The first and subsequent repairs must use rows of the same matrix.
	// A standalone XOR row cannot be combined with Cauchy rows.
	m := b.matrix(r)
	for i := b.k; i < len(m); i++ {
		m[i] = make([]byte, b.width)
	}
	if err := fecCodec(b.k, r).Encode(m); err != nil {
		return
	}
	for i := b.repairs; i < r; i++ {
		emit(fecFrame(fecParity, b.id, i, b.k, m[b.k+i]))
	}
	b.repairs = r
}

func (b *fecBlock) recover(deliver func([]byte)) {
	if b.k == 0 || b.received < b.k || b.complete {
		return
	}
	if b.original < b.k {
		m := b.matrix(b.repairs)
		if fecCodec(b.k, b.repairs).ReconstructData(m) != nil {
			return
		}
		for i := 0; i < b.k; i++ {
			if b.shards[i] == nil {
				deliver(m[i])
			}
		}
	}
	b.complete = true
}

// Estimated pre-recovery loss per direction. Keep a small burst margin;
// cap the first flight even if the path is severely congested.
func fecRepairs(k int, loss float64) int {
	// Keep the initial protection for short bursts. For busy streams
	// use the mean and a variance margin for losses among all k+r packets.
	if loss < .003 && k >= 48 {
		return 1
	}
	if loss < .01 {
		return min(2, k)
	}
	p := min(.40, loss)
	mean := float64(k) * p / (1 - p)
	return min(fecMaxRepair, min(k+3, int(math.Ceil(mean+2.5*math.Sqrt(mean)/(1-p)))))
}

func validFECShard(b []byte) bool {
	if len(b) < fecMeta || len(b) > fecMaxShard {
		return false
	}
	return binary.BigEndian.Uint64(b) > 0 && b[8]&^fecPacked < b[9] && b[9] <= 128 && int(binary.BigEndian.Uint16(b[10:])) <= len(b)-fecMeta
}

type fecMessage struct {
	id                   uint64
	prev, next           *fecMessage
	packed               bool
	parts                [][]byte
	received, size, cost int
	at                   time.Time
}

// Multiple source ports can reorder more than 64 frames at high rates. Use
// separate bounded windows for authenticated frames and delivered datagrams.
// The extra word covers the partial block at the trailing edge.
const fecWindowSize = 32768

type fecWindow struct {
	high  uint64
	words [fecWindowSize/64 + 1]struct{ base, bits uint64 }
}

func (w *fecWindow) seen(id uint64) bool {
	if id == 0 || id <= w.high && w.high-id >= fecWindowSize {
		return true
	}
	base := id / 64
	word := &w.words[base%uint64(len(w.words))]
	return word.base == base && word.bits&(uint64(1)<<(id%64)) != 0
}

func (w *fecWindow) accept(id uint64) bool {
	if w.seen(id) {
		return false
	}
	w.high = max(w.high, id)
	base := id / 64
	word := &w.words[base%uint64(len(w.words))]
	if word.base != base {
		word.base, word.bits = base, 0
	}
	word.bits |= uint64(1) << (id % 64)
	return true
}

// Keep the latency budget for ordering separate from the repair deadline.
// Late repairs can still be delivered once after the gap is skipped.
type fecDelivery struct {
	next           uint64
	pending        map[uint64]*fecMessage // incomplete fragments, in arrival order
	oldest, newest *fecMessage
	ready          map[uint64]*fecMessage // complete messages waiting for ordering
	delivered      fecWindow
	gap            time.Time
}

// A lost fragment must not pin a slot for the whole repair deadline when
// fresh traffic needs it. Never evict a complete message to make room.
func (d *fecDelivery) unlink(m *fecMessage) {
	delete(d.pending, m.id)
	if m.prev != nil {
		m.prev.next = m.next
	} else {
		d.oldest = m.next
	}
	if m.next != nil {
		m.next.prev = m.prev
	} else {
		d.newest = m.prev
	}
	m.prev, m.next = nil, nil
}

func (d *fecDelivery) discardOldest(l *fecLink) {
	l.release(d.oldest.cost)
	d.unlink(d.oldest)
}

func (l *fecLink) deliver(s []byte, now time.Time) {
	if !validFECShard(s) {
		return
	}
	id := binary.BigEndian.Uint64(s)
	packed := s[8]&fecPacked != 0
	part, count := int(s[8]&^fecPacked), int(s[9])
	p := s[fecMeta : fecMeta+int(binary.BigEndian.Uint16(s[10:]))]
	d := &l.delivery
	if id > 1<<62 || d.delivered.seen(id) || d.ready[id] != nil {
		return
	}
	// Streams already reorder by their inner sequence. Deliver immediately
	// so the stream can SACK later chunks while the FEC gap is repaired.
	if l.stream != nil && count == 1 {
		d.delivered.accept(id)
		l.unpack(p, packed)
		return
	}
	if d.next == 0 {
		d.next = 1
	}
	m := d.pending[id]
	if m == nil && count == 1 && id <= d.next {
		d.delivered.accept(id)
		l.unpack(p, packed)
		if id == d.next {
			d.next++
			d.drain(l, now)
		}
		return
	}
	if m == nil {
		cost := 96 + 24*count + len(p)
		if len(d.pending)+len(d.ready) >= 512 {
			if d.oldest == nil {
				return
			}
			d.discardOldest(l)
		}
		if !l.reserve(cost) {
			return
		}
		m = &fecMessage{id: id, packed: packed, parts: make([][]byte, count), at: now, cost: cost}
		if count > 1 {
			m.prev = d.newest
			if d.newest != nil {
				d.newest.next = m
			} else {
				d.oldest = m
			}
			d.newest = m
			d.pending[id] = m
		}
	} else {
		if m.packed != packed || len(m.parts) != count || m.parts[part] != nil || m.size+len(p) > fxpUDPMaxDatagramPayload || !l.reserve(len(p)) {
			return
		}
		m.cost += len(p)
	}
	m.parts[part] = p
	m.received++
	m.size += len(p)
	if m.received == count {
		if count > 1 {
			d.unlink(m)
		}
		if l.stream != nil || id < d.next {
			d.emit(l, id, m)
		} else {
			d.ready[id] = m
			d.drain(l, now)
		}
	}
}

func (d *fecDelivery) emit(l *fecLink, id uint64, m *fecMessage) {
	delete(d.ready, id)
	l.release(m.cost)
	if !d.delivered.accept(id) {
		return
	}
	if len(m.parts) == 1 {
		l.unpack(m.parts[0], m.packed)
		return
	}
	buf := make([]byte, 0, m.size)
	for _, part := range m.parts {
		buf = append(buf, part...)
	}
	l.unpack(buf, m.packed)
}

func (d *fecDelivery) drain(l *fecLink, now time.Time) {
	for {
		if m := d.ready[d.next]; m != nil {
			d.emit(l, d.next, m)
			d.next++
			continue
		}
		if len(d.ready) == 0 {
			d.gap = time.Time{}
			return
		}
		if d.gap.IsZero() {
			d.gap = now.Add(fecWait)
		}
		if now.Before(d.gap) && len(d.ready) < 128 {
			return
		}
		first := uint64(0)
		for id := range d.ready {
			if id > d.next && (first == 0 || id < first) {
				first = id
			}
		}
		if first == 0 {
			d.gap = time.Time{}
			return
		}
		d.next = first
	}
}
