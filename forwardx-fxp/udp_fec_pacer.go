package main

import (
	"sync"
	"time"
)

// fecPacer smooths the V2 optimized UDP stream after the first loss feedback
// arrives. It deliberately starts unpaced so short flows keep their existing
// latency, then backs off only when the link reports persistent loss. The
// bucket allows a small burst so pacing does not turn every datagram into a
// scheduler wake-up.
type fecPacer struct {
	mu sync.Mutex

	rate       float64
	tokens     float64
	last       time.Time
	observed   int64
	offered    int64
	overhead   float64
	windowAt   time.Time
	queueDelay time.Duration
	rttAt      time.Time
	samples    int
}

// High random loss alone is not evidence that the application is sending
// too fast. Only slow it down if RTT also shows a growing queue.
func (p *fecPacer) rttFeedback(rtt, minRTT time.Duration, now time.Time) {
	if p == nil || minRTT <= 0 || rtt < minRTT {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.queueDelay = rtt - minRTT
	p.rttAt = now
}

func (p *fecPacer) lowQueue(now time.Time) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return !p.rttAt.IsZero() && now.Sub(p.rttAt) < time.Second && p.queueDelay <= 25*time.Millisecond
}

const (
	fecPacerBurst = 2 * time.Millisecond
	fecPacerMin   = 8 * 1024 * 1024 / 8 // 8 Mbit/s in bytes/s
)

func newFECPacer() *fecPacer {
	now := time.Now()
	return &fecPacer{last: now, windowAt: now, overhead: 1.15}
}

func (p *fecPacer) noteSent(n int, now time.Time) {
	if p == nil || n <= 0 {
		return
	}
	p.mu.Lock()
	p.observed += int64(n)
	if p.windowAt.IsZero() {
		p.windowAt = now
	}
	p.mu.Unlock()
}

// feedback updates the target only after a meaningful loss sample. The loss
// report is used as a congestion signal rather than as a hard bandwidth limit.
// Clean feedback increases the rate slowly to avoid another burst into a
// recovering path.
func (p *fecPacer) feedback(loss float64, now time.Time) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if loss < 0 {
		loss = 0
	}
	if loss > 1 {
		loss = 1
	}
	elapsed := now.Sub(p.windowAt).Seconds()
	var observed float64
	if elapsed >= 0.05 {
		observed = float64(p.observed) / elapsed
		if p.offered > 0 && p.observed > 0 {
			ratio := float64(p.observed) / float64(p.offered)
			p.overhead = min(4.0, max(1.05, .7*p.overhead+.3*ratio))
		}
		p.observed = 0
		p.offered = 0
		p.windowAt = now
	}
	if observed == 0 {
		return
	}
	if loss >= .02 && p.queueDelay > 25*time.Millisecond && now.Sub(p.rttAt) < time.Second {
		p.samples++
	} else {
		p.samples = 0
	}
	// A severe loss sample with queue growth is already strong evidence that
	// the current flight is above the path's service rate. React on the first
	// sample in that case. A three sample hysteresis remains for ordinary loss
	// so short random bursts do not throttle a healthy path.
	threshold := 3
	if loss >= .25 {
		threshold = 1
	}
	if p.samples >= threshold && observed > fecPacerMin {
		backoff := min(.30, max(.10, loss))
		next := observed * (1 - backoff)
		// Keep applying multiplicative decrease while the queue is still
		// growing. This converges on a constrained single core faster than
		// repeatedly selecting nearly the same observed rate.
		if p.rate > 0 {
			next = min(next, p.rate*.75)
		}
		p.rate = max(float64(fecPacerMin), next)
		p.tokens = min(p.tokens, p.burst())
	} else if p.rate > 0 {
		p.rate *= 1.08
		if p.rate > observed*1.2 {
			p.rate = 0
		}
	}
}

func (p *fecPacer) burst() float64 {
	if p.rate <= 0 {
		return 64 * 1024
	}
	return min(64*1024, p.rate*fecPacerBurst.Seconds())
}

// wait admits an estimated wire-size budget for one application datagram.
// It is called outside fecLink.mu, so feedback and receive processing remain
// responsive while a busy stream is being smoothed.
func (p *fecPacer) wait(n int) {
	if p == nil || n <= 0 {
		return
	}
	p.mu.Lock()
	p.offered += int64(n)
	charge := float64(n) * p.overhead
	if p.rate <= 0 {
		p.mu.Unlock()
		return
	}
	now := time.Now()
	if now.Sub(p.rttAt) > time.Second || now.Sub(p.windowAt) > 500*time.Millisecond {
		p.rate = 0
		p.mu.Unlock()
		return
	}
	// Charge a large datagram as debt. Waiting until it fits the bucket
	// would hang forever for a datagram larger than the burst allowance.
	p.tokens = min(p.burst(), p.tokens+p.rate*now.Sub(p.last).Seconds()) - charge
	p.last = now
	wait := time.Duration(-p.tokens / p.rate * float64(time.Second))
	p.mu.Unlock()
	if wait > 0 {
		time.Sleep(min(wait, 10*time.Millisecond))
	}
}
