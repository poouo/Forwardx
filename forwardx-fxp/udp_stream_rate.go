package main

import (
	"encoding/binary"
	"time"
)

// All fragments of one stream record are sent back-to-back. Their spacing
// at the receiver estimates serialization time without counting sender idle
// time. Use the span between original fragments, never reconstructed data.
type streamTrain struct {
	id          uint64
	start       time.Time
	last, bytes int
	elapsed     time.Duration
}

// Stream reports use the two previously zero (and ignored) index/count
// bytes of fecReport, in 16 KiB/s units. Zero means no observation.
const streamRateUnit = 16 << 10

func (t *streamTrain) observe(shard []byte, now time.Time) {
	if len(shard) < fecMeta+512 || shard[8]&fecPacked != 0 || shard[9] < 3 {
		return
	}
	id := binary.BigEndian.Uint64(shard)
	part := int(shard[8])
	if id > t.id {
		t.id, t.start, t.last = id, now, part
		return
	}
	if id != t.id || part <= t.last {
		return
	}
	span := part - t.last
	elapsed := now.Sub(t.start)
	t.last, t.start = part, now
	// The encoder distributes payload evenly across these packets.
	size := span * (len(shard) + fecHeader + fxpUDPHeaderSize + fxpUDPAuthTagSize + 28)
	if elapsed < 0 || elapsed > 100*time.Millisecond {
		return
	}
	t.bytes += size
	t.elapsed += elapsed
}

// Average serialization time over a batch. Sampling the fastest pair
// alone would turn coalesced packets into a near-infinite rate.
func (t *streamTrain) report() int {
	if t.bytes < 2048 {
		return 0
	}
	units := float64(t.bytes) / max(t.elapsed, time.Microsecond).Seconds() / streamRateUnit
	t.bytes, t.elapsed = 0, 0
	return int(min(65535, units+.5))
}

func (f *streamFlow) wireFeedback(now time.Time, hint int, loss float64) {
	sample := float64(max(8, hint) * streamRateUnit)
	rate := sample
	if f.wireRate > 0 && now.Sub(f.wireAt) < time.Second {
		// A scheduler stall or receive batch can skew a single report.
		rate = (f.wireRate*2 + min(sample, f.wireRate*1.5)) / 3
		if rate > 2*sample {
			rate = sample
		}
	}
	f.wireRate, f.wireLoss, f.wireAt = rate, loss, now
}

// Allow a bounded two-RTT startup probe without feeding its target into
// the measured delivery rate. Coalesced arrivals can suggest gigabit rates
// even on a slow path, so treat them as uncertain.
func (f *streamFlow) probeRate(now time.Time, gain float64) float64 {
	if !f.startup || gain <= 1 || f.base <= 0 || now.Sub(f.wireAt) >= time.Second {
		return f.bandwidth
	}
	if f.startupProbeEnd.IsZero() && f.wireRate > 4*f.bandwidth {
		f.startupProbe = min(f.wireRate/3, 8<<20)
		if f.wireLoss >= .05 || f.wireRate > 1e9/8 {
			f.startupProbe = min(f.startupProbe, 4<<20)
		}
		f.startupProbeEnd = now.Add(2 * f.base)
	}
	if !now.Before(f.startupProbeEnd) {
		return f.bandwidth
	}
	if f.wireLoss < .003 && f.queue == 0 && f.rtt-f.base < fecWait && f.wireRate < 1e9/8 {
		f.startupProbe = max(f.startupProbe, min(f.wireRate/2, 12<<20))
	}
	return max(f.bandwidth, min(f.startupProbe, f.wireRate/2))
}

// A fragment train split across ports can arrive milliseconds apart. If its
// estimate cannot even account for the ACKed payload, use recent delivery
// samples to budget for parity. Keep the normal wire cap when the receiver
// sees a credible bottleneck, including on links with random loss.
func (f *streamFlow) lossyWireRate(now time.Time) float64 {
	rate := .90 * f.wireRate
	if f.wireLoss < .10 || f.base <= 0 || f.wireRate >= f.bandwidth*1.2 {
		return rate
	}
	// Compressed ACKs and late repairs can both inflate the peak. Limit
	// probing to a fraction above the recent mean and drain a growing queue.
	var sum, count float64
	for _, sample := range f.bandwidthSamples {
		if now.Sub(sample.at) < max(time.Second, 4*f.base) && sample.rate > 0 {
			sum += sample.rate
			count++
		}
	}
	if count == 0 {
		return rate
	}
	gain := 1.3
	if f.queue >= 10*time.Millisecond || f.rtt-f.base > max(60*time.Millisecond, f.base/3) {
		gain = .85
	}
	// Approximate the repair budget of a busy stripe, with a hard limit
	// even when the reported loss exceeds the useful range of the codec.
	overhead := min(2.6, 1.45+3*f.wireLoss)
	return max(rate, min(f.bandwidth, gain*sum/count)*overhead)
}

// The stream clock schedules useful bytes. This second deadline charges
// actual emitted bytes (including parity and repair) against the measured
// link rate. Take the later deadline, never sleep twice for one record.
func (s *udpStreamConn) paceRecord(now time.Time, flight, size int) time.Duration {
	f := &s.flow
	cost := s.fec.wireBytes.Swap(0)
	active := f.wireRate > 0 && now.Sub(f.wireAt) < 2*time.Second && now.Sub(f.lastSend) < max(time.Second, 4*f.rtt)
	wait := f.pace(now, flight, size)
	if active && !f.wireNext.IsZero() {
		rate := f.wireRate
		// Multi-port paths can stretch the observed packet train. Do not
		// cap a clean stream below its own ACKed throughput plus headers.
		if f.wireLoss >= .05 {
			// Leave room for a burst of out-of-band repair requests.
			rate = f.lossyWireRate(now)
		} else if f.bandwidth > 6e6/8 {
			// Budget for headers without forcing 30% excess traffic into
			// the queue for an entire RTT on fast, long-distance paths.
			rate = max(rate, f.bandwidth*1.07)
		} else if f.wireLoss < .003 && f.rtt-f.base < max(40*time.Millisecond, f.base/5) {
			// Probe for spare capacity even after a transiently slow train.
			rate = max(rate, min(f.bandwidth*1.3, f.wireRate*1.06))
		}
		step := time.Duration(float64(cost) / rate * float64(time.Second))
		// Keep the two clocks independent. Alternating records with and
		// without parity otherwise get charged the maximum cost every time.
		delta := min(f.wireNext.Add(step).Sub(now), 80*time.Millisecond)
		f.wireNext = now.Add(max(-time.Millisecond, delta))
		if delta >= 100*time.Microsecond {
			wait = max(wait, delta)
		}
	} else {
		f.wireNext = now.Add(wait)
	}
	return wait
}
