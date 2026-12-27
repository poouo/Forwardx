package main

import (
	"encoding/binary"
	"errors"
	"math"
	"math/bits"
	"net"
	"sync/atomic"
	"time"
)

const (
	// Stream records may span several MTU-safe FEC shards. ACK and sequence
	// overhead is amortized across the record, improving high-RTT throughput.
	udpStreamChunkSize = 8192
	udpStreamSafeChunk = 4096
	udpStreamWindow    = 64 // initial flight, in chunks
	streamMaxWindow    = 4096
	udpStreamReadLimit = 2 * udpStreamChunkSize * udpStreamWindow
	udpStreamMaxRetry  = 30
	streamExtraLimit   = (64 << 20) / udpStreamChunkSize
)

// Limit additional in-flight payload across all streams. Every stream can
// still make progress on its initial flight when this budget is exhausted.
var streamExtraFlight atomic.Int64

type udpStreamPending struct {
	payload []byte
	sentAt  time.Time
	gapAt   time.Time
	retries int
}

// One ACK clock per direction. A recovered erasure alone is not congestion.
// React to persistent queueing and unrecovered loss at most once per RTT.
type streamFlow struct {
	window, credit                      int
	roundMin, queue                     time.Duration
	roundAt                             time.Time
	inflated                            int
	trainAt, prevAck                    time.Time
	delivered                           int
	avoid                               bool
	rtt, jitter, base                   time.Duration
	baseAt, backoff, nextSend, lastSend time.Time
	deliveryAt, probeAt, probeUntil     time.Time
	windowUpdateAt                      time.Time
	startupRoundAt, startupRoundEnd     time.Time
	startupRoundBest                    float64
	deliveryBytes                       int64
	bandwidth                           float64
	pacingRate                          float64
	wireRate                            float64
	wireLoss                            float64
	wireAt, wireNext                    time.Time
	startupProbeEnd                     time.Time
	startupProbe                        float64
	chunkBytes                          float64
	bandwidthSamples                    [10]streamBandwidthSample
	bandwidthNext                       int
	startup                             bool
	startupBest                         float64
	startupPlateau                      int
}

type streamBandwidthSample struct {
	at   time.Time
	rate float64
}

func (f *streamFlow) reduce(now time.Time) {
	if now.Before(f.backoff) {
		return
	}
	f.window = max(16, f.window*3/4)
	if f.pacingRate > 0 {
		f.pacingRate *= .75
	}
	f.credit, f.avoid = 0, true
	f.backoff = now.Add(max(30*time.Millisecond, f.rtt))
}

// A timeout proves that a record was lost, but does not prove the sender
// exceeded path capacity. FEC tunnels can see random loss on a healthy queue.
// Treat it as congestion only when RTT rose above its propagation baseline,
// or when feedback itself has gone dark for several RTTs.
func (f *streamFlow) loss(now time.Time) {
	if f.rtt <= 0 || f.base <= 0 {
		f.reduce(now)
		return
	}
	queueDelay := f.rtt - f.base
	if queueDelay > max(8*time.Millisecond, f.base/12) || now.Sub(f.prevAck) > max(3*f.rtt, 600*time.Millisecond) {
		f.reduce(now)
	}
}

func (f *streamFlow) feedback(now time.Time, sample time.Duration, n int, busy bool) {
	f.feedbackBytes(now, sample, n, n*udpStreamSafeChunk, busy)
}

// feedbackBytes uses delivered application bytes to estimate bottleneck
// goodput. ACK batches are sampled over at least 10 ms to avoid treating a
// compressed ACK burst as instantaneous link capacity.
func (f *streamFlow) feedbackBytes(now time.Time, sample time.Duration, n, ackedBytes int, busy bool) {
	if sample > 0 {
		if f.rtt == 0 {
			f.rtt, f.jitter = sample, sample/2
		} else {
			f.jitter = (3*f.jitter + max(sample-f.rtt, f.rtt-sample)) / 4
			f.rtt = (7*f.rtt + sample) / 8
		}
		if f.base == 0 || sample < f.base || now.Sub(f.baseAt) > 30*time.Second {
			f.base, f.baseAt = sample, now
		}
		// FEC completion can delay a single ACK by a repair round. Use the
		// shortest sample in a propagation interval to detect a persistent
		// queue. The smoothed RTT still drives RTO and emergency backoff.
		if f.roundAt.IsZero() || now.Sub(f.prevAck) > max(time.Second, 4*f.rtt) {
			f.roundMin, f.queue, f.inflated = 0, 0, 0
			f.roundAt = now
		}
		if f.roundMin == 0 || sample < f.roundMin {
			f.roundMin = sample
		}
		if now.Sub(f.roundAt) >= max(10*time.Millisecond, f.base) {
			f.queue = max(0, f.roundMin-f.base-fecWait)
			if f.queue > max(10*time.Millisecond, f.base/6) {
				f.inflated++
			} else {
				f.inflated = 0
			}
			f.roundAt = now
			f.roundMin = 0
			if f.inflated >= 2 {
				f.startup = false
				f.startupPlateau = 3
			}
		}
	}
	// A sustained ACK train measures the bottleneck while its queue
	// grows. Do not extrapolate a compressed ACK burst after a silence.
	if !busy || now.Sub(f.prevAck) > 12*time.Millisecond {
		f.trainAt, f.delivered = now, 0
	} else {
		f.delivered += n
	}
	f.prevAck = now
	if ackedBytes > 0 {
		// Do not let the handshake and the wait for the first response
		// seed the rate estimate of the subsequent bulk transfer.
		if f.deliveryAt.IsZero() || f.bandwidth == 0 && f.deliveryBytes < udpStreamSafeChunk && ackedBytes >= udpStreamSafeChunk {
			f.deliveryAt = now
			f.deliveryBytes = 0
		}
		f.deliveryBytes += int64(ackedBytes)
		if f.chunkBytes == 0 && n > 0 {
			f.chunkBytes = float64(ackedBytes) / float64(n)
		} else if n > 0 {
			f.chunkBytes = .875*f.chunkBytes + .125*float64(ackedBytes)/float64(n)
		}
		elapsed := now.Sub(f.deliveryAt)
		// Once initialized, integrate a few batches to limit ACK compression.
		interval := max(10*time.Millisecond, f.base/3)
		if f.bandwidth == 0 {
			interval = 10 * time.Millisecond
		}
		if elapsed >= interval && (f.deliveryBytes >= 8*udpStreamSafeChunk || f.bandwidth > 0) {
			rate := float64(f.deliveryBytes) / elapsed.Seconds()
			f.deliveryAt, f.deliveryBytes = now, 0
			if rate > 0 {
				// ACK compression can briefly report several times the actual
				// delivery rate. Bound sample-to-sample growth and keep a short
				// max filter so the estimate follows real capacity changes.
				if f.bandwidth > 0 {
					limit := f.bandwidth
					if now.Before(f.startupProbeEnd) {
						limit = max(limit, f.startupProbe)
					}
					rate = min(rate, limit*1.4)
				}
				f.bandwidthSamples[f.bandwidthNext] = streamBandwidthSample{at: now, rate: rate}
				f.bandwidthNext = (f.bandwidthNext + 1) % len(f.bandwidthSamples)
				f.bandwidth = 0
				for _, candidate := range f.bandwidthSamples {
					if now.Sub(candidate.at) <= 10*time.Second && candidate.rate > f.bandwidth {
						f.bandwidth = candidate.rate
					}
				}
				if f.startup {
					f.startupRoundBest = max(f.startupRoundBest, f.bandwidth)
					if f.startupRoundEnd.IsZero() && f.base > 0 {
						f.startupRoundAt, f.startupRoundEnd = now, now.Add(f.base)
					}
					if !f.startupRoundEnd.IsZero() && !now.Before(f.startupRoundEnd) {
						if f.startupBest == 0 || f.startupRoundBest >= f.startupBest*1.25 {
							f.startupBest, f.startupPlateau = f.startupRoundBest, 0
						} else {
							f.startupPlateau++
						}
						if f.startupPlateau >= 3 {
							f.startup = false
						}
						f.startupRoundAt, f.startupRoundEnd = now, now.Add(max(10*time.Millisecond, f.base))
						f.startupRoundBest = 0
					}
				}
				if !f.startup && (f.probeAt.IsZero() || now.Sub(f.probeAt) >= 8*time.Second) {
					f.probeAt, f.probeUntil = now, now.Add(max(10*time.Millisecond, f.base))
				}
				gain := 1.12
				if f.startup {
					gain = 1.85
				} else if now.Before(f.probeUntil) {
					gain = 1.2
				}
				if f.queue > max(15*time.Millisecond, f.base/5) || f.rtt-f.base > max(40*time.Millisecond, f.base/3) {
					gain = .85
				}
				probe := f.probeRate(now, gain)
				f.pacingRate = probe * gain
				if f.base > 0 && f.chunkBytes > 0 {
					bdpRecords := int(math.Ceil(probe * f.base.Seconds() / f.chunkBytes))
					want := min(streamMaxWindow, max(udpStreamWindow, 2*bdpRecords))
					if (f.queue > max(25*time.Millisecond, f.base/8) || f.rtt-f.base > max(50*time.Millisecond, f.base/3)) && bdpRecords < 32 {
						want = max(16, bdpRecords+bdpRecords/8)
						f.pacingRate = min(f.pacingRate, f.bandwidth*.9)
					}
					if !f.startup && f.window > 0 && want > f.window {
						step := max(10*time.Millisecond, f.base/2)
						if now.Sub(f.windowUpdateAt) < step {
							want = f.window
						} else {
							want = min(want, max(f.window+1, f.window*5/4))
							f.windowUpdateAt = now
						}
					}
					f.window = want
				}
			}
		}
	}
	if !busy || now.Before(f.backoff) {
		return
	}
	delay := f.queue
	if f.rtt-f.base > max(40*time.Millisecond, f.base/3) {
		delay = f.rtt - f.base
		f.startup = false
	}
	interval := now.Sub(f.trainAt)
	if interval >= 20*time.Millisecond {
		estimate := int(time.Duration(f.delivered) * f.base / interval)
		f.trainAt, f.delivered = now, 0
		if delay > max(6*time.Millisecond, f.base/16) && estimate > 0 && estimate < f.window {
			f.window = max(16, f.window/2, estimate)
			f.avoid = true
			f.credit = 0
			f.backoff = now.Add(f.rtt)
			return
		}
	}
	if delay > max(16*time.Millisecond, f.base/5) {
		f.reduce(now)
		return
	}
	if delay > max(8*time.Millisecond, f.base/12) && f.inflated >= 2 {
		if f.bandwidth > 0 {
			f.pacingRate = min(f.pacingRate, f.bandwidth*.85)
			f.window = max(min(f.window, udpStreamWindow), f.window*7/8)
		}
		return
	}
	// Once startup has a BDP estimate, do not also grow on every ACK.
	if f.bandwidth > 0 && (f.startup || f.window < udpStreamWindow) {
		return
	}
	if !f.avoid && f.window >= 256 {
		// During startup, avoid doubling a large flight before the queue
		// delay of the previous flight has been observed.
		f.credit += n
		n, f.credit = f.credit/2, f.credit%2
	}
	if f.avoid {
		// Probe for spare capacity by up to 1/8 of a window per RTT.
		f.credit += n
		n, f.credit = f.credit/8, f.credit%8
	}
	f.window = min(streamMaxWindow, f.window+n)
}

func (f *streamFlow) rto() time.Duration {
	if f.rtt == 0 {
		return 350 * time.Millisecond
	}
	// Allow an extra repair round. Never take RTT samples from retries.
	return min(3*time.Second, max(90*time.Millisecond, f.rtt+max(f.rtt, 4*f.jitter)+fecFlush+fecWait))
}

// Pace in small bursts rather than sleeping for each datagram. The first
// chunks of a short request and a new flight after idle remain immediate.
func (f *streamFlow) pace(now time.Time, flight, payloadBytes int) time.Duration {
	if now.Sub(f.lastSend) > max(time.Second, 4*f.rtt) {
		f.window = min(f.window, udpStreamWindow)
		f.nextSend = now
	}
	f.lastSend = now
	if flight == 0 {
		f.nextSend = now
	}
	// Before the first ACK we have no bandwidth or delay estimate. Charge
	// bytes from the first record so a cold stream cannot dump its whole
	// initial window into a small queue. Short control writes cost little.
	rate := f.pacingRate
	if rate <= 0 {
		rate = 320 << 10
		if f.rtt > 0 {
			rate = max(rate, float64(16*udpStreamSafeChunk)/f.rtt.Seconds())
		}
	}
	step := time.Duration(float64(payloadBytes) / rate * float64(time.Second))
	if now.Sub(f.nextSend) > time.Millisecond {
		f.nextSend = now
	}
	wait := f.nextSend.Sub(now)
	f.nextSend = f.nextSend.Add(min(step, 80*time.Millisecond))
	if wait < 100*time.Microsecond {
		return 0
	}
	return min(wait, 80*time.Millisecond)
}

func (s *udpStreamConn) sendData(payload []byte) error {
	for {
		s.sendMu.Lock()
		if s.closed.Load() || s.closing.Load() {
			s.sendMu.Unlock()
			return net.ErrClosed
		}
		n := len(s.pending)
		room := n < s.flow.window && s.sendNext-s.cumulative <= streamMaxWindow
		if room && n >= udpStreamWindow && streamExtraFlight.Add(1) > streamExtraLimit {
			streamExtraFlight.Add(-1)
			room = false
		}
		if room {
			seq := s.sendNext
			s.sendNext++
			record := make([]byte, 8+len(payload))
			binary.BigEndian.PutUint64(record, seq)
			copy(record[8:], payload)
			now := time.Now()
			wait := s.paceRecord(now, n, len(payload))
			s.pending[seq] = &udpStreamPending{payload: record, sentAt: now.Add(wait)}
			if s.retryTimer == nil {
				s.retryTimer = time.AfterFunc(s.retryInterval(), s.retryDue)
			}
			s.sendMu.Unlock()
			if wait > 0 {
				time.Sleep(wait)
			}
			if s.closed.Load() {
				return net.ErrClosed
			}
			return s.writeDataPacket(record)
		}
		s.sendMu.Unlock()
		if !s.waitSignal(s.writeWake, s.writeDeadline()) {
			return osTimeout("udp stream write window")
		}
	}
}

func (s *udpStreamConn) writeDataPacket(record []byte) error {
	if s.fec.send(record) {
		return nil
	}
	err := errors.New("UDP stream FEC send failed")
	s.fail(err)
	return err
}

// ACK id is the contiguous prefix. An optional ten-byte SACK encodes the
// distance to the highest received sequence and a backwards 64-bit bitmap.
// Process only the newly acknowledged prefix and explicit bits, never the
// whole window on each ACK. Called under fec.mu.
func (s *udpStreamConn) acknowledge(ack uint64, body []byte, now time.Time) {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if s.closed.Load() || ack < s.cumulative || ack >= s.sendNext {
		return
	}
	var high, mask uint64
	if len(body) != 0 {
		if len(body) != 10 {
			return
		}
		high = ack + uint64(binary.BigEndian.Uint16(body))
		mask = binary.BigEndian.Uint64(body[2:])
		if high <= ack+1 || high >= s.sendNext || mask&1 == 0 || mask>>(high-ack-1) != 0 {
			return
		}
	}
	before := len(s.pending)
	var sample time.Duration
	ackedBytes := 0
	confirm := func(seq uint64) {
		if p := s.pending[seq]; p != nil {
			ackedBytes += max(0, len(p.payload)-8)
			// A late repair below the highest SACK is not a new RTT sample.
			if seq > s.highestACK && p.retries == 0 && p.gapAt.IsZero() {
				sample = now.Sub(p.sentAt)
			}
			delete(s.pending, seq)
		}
	}
	for seq := s.cumulative + 1; seq <= ack; seq++ {
		confirm(seq)
	}
	advanced := ack > s.cumulative
	s.cumulative = ack
	for mask != 0 {
		offset := uint64(63 - bits.LeadingZeros64(mask))
		confirm(high - offset)
		mask &^= uint64(1) << offset
	}
	s.highestACK = max(s.highestACK, ack, high)
	if high > ack+1 {
		if gap := s.pending[ack+1]; gap != nil && gap.gapAt.IsZero() {
			gap.gapAt = now
		}
	}
	freed := before - len(s.pending)
	if freed > 0 {
		streamExtraFlight.Add(int64(max(0, len(s.pending)-udpStreamWindow) - max(0, before-udpStreamWindow)))
		s.flow.feedbackBytes(now, sample, freed, ackedBytes, before >= s.flow.window/2)
	}
	if advanced || freed > 0 {
		s.signal(s.writeWake)
	}
}

func (s *udpStreamConn) retryInterval() time.Duration {
	return min(50*time.Millisecond, s.flow.rto()/5)
}

// No polling goroutine on idle streams. Collect a bounded batch in sequence
// order, rechecking acknowledgements before sending outside the lock.
func (s *udpStreamConn) retryDue() {
	s.sendMu.Lock()
	if len(s.pending) == 0 || s.closed.Load() {
		s.retryTimer = nil
		s.sendMu.Unlock()
		return
	}
	now := time.Now()
	rto := s.flow.rto()
	var resend [32]uint64
	count := 0
	// When the return path goes silent (or the reader pauses ACKs), probe
	// only the oldest hole. A SACK beyond a gap still permits batch repairs.
	silent := now.Sub(s.flow.prevAck) >= max(s.flow.rtt+fecFlush, rto/2)
	for seq := s.cumulative + 1; seq < s.sendNext && count < len(resend); seq++ {
		if silent && seq > s.highestACK && seq > s.cumulative+1 {
			break
		}
		p := s.pending[seq]
		if p == nil {
			continue
		}
		early := !p.gapAt.IsZero() && p.retries == 0 && now.Sub(p.gapAt) >= max(fecFlush+fecWait, s.flow.rtt+fecFlush)
		if !early && now.Sub(p.sentAt) < min(3*time.Second, rto<<min(p.retries, 3)) {
			continue
		}
		if p.retries >= udpStreamMaxRetry {
			s.sendMu.Unlock()
			s.fail(errors.New("udp stream retransmit limit exceeded"))
			return
		}
		if !early {
			s.flow.loss(now)
		}
		resend[count] = seq
		count++
	}
	// Share the data clock with retries. A repair can take a full RTT
	// to arrive, so check for a late ACK after pacing each record.
	backlog := count == len(resend)
	interval := s.retryInterval()
	s.sendMu.Unlock()
	for _, seq := range resend[:count] {
		s.sendMu.Lock()
		p := s.pending[seq]
		if p != nil {
			if wait := s.paceRecord(time.Now(), len(s.pending), len(p.payload)-8); wait > 0 {
				s.sendMu.Unlock()
				time.Sleep(wait)
				s.sendMu.Lock()
				p = s.pending[seq]
			}
		}
		if p != nil {
			p.retries++
			p.sentAt = time.Now()
			s.retries++
		}
		s.sendMu.Unlock()
		if p != nil && s.writeDataPacket(p.payload) != nil {
			return
		}
	}
	s.sendMu.Lock()
	if !s.closed.Load() && len(s.pending) > 0 {
		if backlog {
			interval = max(time.Millisecond, interval-time.Since(now))
		}
		s.retryTimer.Reset(interval)
	} else {
		s.retryTimer = nil
	}
	s.sendMu.Unlock()
}
