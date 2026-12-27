package main

import (
	"bytes"
	"fmt"
	"io"
	"math/rand"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Run with -benchtime=1x. Both directions traverse real loopback UDP
// sockets. Delay authenticated frames in order and use separate repeatable
// loss sequences per frame kind, so parity does not shift data losses.
func BenchmarkUDPStreamLoss(b *testing.B) {
	for _, ms := range []int{50, 100, 200} {
		for _, loss := range []int{0, 3, 10, 30} {
			for _, repair := range []bool{true, false} {
				if loss == 0 && !repair {
					continue
				}
				b.Run(fmt.Sprintf("RTT%d/loss%d/repair%t", ms, loss, repair), func(b *testing.B) {
					benchStreamLink(b, time.Duration(ms)*time.Millisecond, loss, repair, 512<<10, 0, 0)
				})
			}
		}
	}
}

// Limit both directions including parity and packet headers. Drop traffic
// beyond a 60 ms bottleneck queue. Burst runs also erase twelve consecutive
// frames per 500, including any parity interleaved with the data.
func BenchmarkUDPStreamBottleneck(b *testing.B) {
	for _, rate := range []int{20, 50, 100, 200} {
		for _, burst := range []int{0, 12} {
			b.Run(fmt.Sprintf("rate%d/burst%d", rate, burst), func(b *testing.B) {
				benchStreamLink(b, 100*time.Millisecond, 3, true, 8<<20, rate, burst)
			})
		}
	}
}

// Exercise both a cold uplink with less than four records of queue space
// and a long, lossy downlink. Use -benchtime=1x to include startup.
func BenchmarkUDPStreamWAN(b *testing.B) {
	for _, tc := range []struct{ rate, loss, burst, size int }{
		{4, 0, 0, 512 << 10},
		{4, 3, 0, 512 << 10},
		{100, 25, 0, 4 << 20},
		{100, 30, 0, 16 << 20},
		{100, 10, 12, 8 << 20},
		{200, 0, 0, 8 << 20},
	} {
		b.Run(fmt.Sprintf("rate%d/loss%d/burst%d", tc.rate, tc.loss, tc.burst), func(b *testing.B) {
			benchStreamLink(b, 200*time.Millisecond, tc.loss, true, tc.size, tc.rate, tc.burst)
		})
	}
}

// A short transfer can end before an oversized high-BDP flight starts
// dropping packets. Include sustained traffic and the final ACK.
func BenchmarkUDPStreamSustained(b *testing.B) {
	for _, tc := range []struct{ rate, ms, loss int }{
		{150, 35, 0}, {200, 75, 0}, {200, 75, 3}, {200, 200, 0}, {300, 75, 0},
	} {
		b.Run(fmt.Sprintf("rate%d/loss%d/rtt%d", tc.rate, tc.loss, tc.ms), func(b *testing.B) {
			benchStreamLink(b, time.Duration(tc.ms)*time.Millisecond, tc.loss, true, 48<<20, tc.rate, 0)
		})
	}
}

func benchStreamLink(b *testing.B, rtt time.Duration, loss int, repair bool, size, rate, burst int) {
	cfg := config{TunnelID: 1, RuleID: 2, TransportVersion: "v2udp", Key: "local-benchmark"}
	left, right := streamTestSocket(b), streamTestSocket(b)
	var wg sync.WaitGroup
	var acks, overflows, wireBytes uint64
	defer func() { left.Close(); right.Close(); wg.Wait() }()
	end := func(local, remote *net.UDPConn, dialer bool, seed int64) *udpStreamConn {
		addr := remote.LocalAddr().(*net.UDPAddr)
		s, err := newUDPStreamConn(local, addr, cfg, 3, newDefaultFXPUDPQueueRuleBudget(), dialer)
		if err != nil {
			b.Fatal(err)
		}
		s.fec.multipath = true // one active path, still exchange path reports
		type arrival struct {
			at     time.Time
			packet fxpUDPPacket
		}
		if err := local.SetReadBuffer(4 << 20); err != nil {
			b.Fatal(err)
		}
		queue := make(chan arrival, 4096)
		wg.Add(2)
		go func() {
			defer wg.Done()
			defer close(queue)
			buf := make([]byte, 65535)
			random := map[byte]*rand.Rand{}
			var next time.Time
			frames := 0
			for {
				n, err := local.Read(buf)
				if err != nil {
					return
				}
				p, err := s.opener.openPacket(buf[:n])
				if err != nil {
					s.fail(err)
					return
				}
				kind := p.payload[1]
				at := time.Now()
				if dialer && kind == fecStreamAck {
					atomic.AddUint64(&acks, 1)
				}
				if !dialer {
					atomic.AddUint64(&wireBytes, uint64(n+28))
				}
				if rate > 0 {
					if next.Sub(at) > 60*time.Millisecond {
						atomic.AddUint64(&overflows, 1)
						continue
					}
					if next.Before(at) {
						next = at
					}
					next = next.Add(time.Duration((n + 28) * 8000 / rate))
					at = next
				}
				frames++
				if (frames+250)%500 < burst {
					continue
				}
				if !repair && kind == fecParity {
					continue
				}
				if random[kind] == nil {
					random[kind] = rand.New(rand.NewSource(seed + int64(kind)))
				}
				if random[kind].Intn(100) < loss {
					continue
				}
				queue <- arrival{at.Add(rtt / 2), p}
			}
		}()
		go func() {
			defer wg.Done()
			for item := range queue {
				time.Sleep(time.Until(item.at))
				s.fec.accept(item.packet, addr)
			}
		}()
		return s
	}
	tx := end(left, right, true, 100)
	defer tx.Close()
	rx := end(right, left, false, 200)
	defer rx.Close()
	// The loss benchmark has no path-probe feedback channel. Model the
	// production clean-path promotion once loss is known to be absent.
	if loss == 0 {
		tx.largeChunks.Store(true)
	}

	payload := make([]byte, size)
	rand.New(rand.NewSource(42)).Read(payload)
	got := make([]byte, size)
	b.SetBytes(int64(size))
	b.ResetTimer()
	start := time.Now()
	for i := 0; i < b.N; i++ {
		deadline := time.Now().Add(30 * time.Second)
		tx.SetDeadline(deadline)
		rx.SetDeadline(deadline)
		written := make(chan error, 1)
		go func() { _, err := tx.Write(payload); written <- err }()
		if _, err := io.ReadFull(rx, got); err != nil || !bytes.Equal(got, payload) {
			b.Fatalf("data mismatch: %v", err)
		}
		if err := <-written; err != nil {
			b.Fatal(err)
		}
		// Include the final ACK so the last window is charged a full RTT.
		for {
			tx.sendMu.Lock()
			empty := len(tx.pending) == 0
			tx.sendMu.Unlock()
			if empty {
				break
			}
			if tx.closed.Load() || !tx.waitSignal(tx.writeWake, deadline) {
				b.Fatal("final ACK timeout")
			}
		}
	}
	elapsed := time.Since(start)
	b.StopTimer()
	b.ReportMetric(float64(b.N*size)*8/elapsed.Seconds()/1e6, "Mbps")
	rx.fec.mu.Lock()
	b.ReportMetric(float64(rx.fec.recovered)/float64(b.N), "recovered/op")
	rx.fec.mu.Unlock()
	tx.sendMu.Lock()
	b.ReportMetric(float64(tx.retries)/float64(b.N), "retries/op")
	b.ReportMetric(float64(tx.flow.window), "endWindow")
	b.ReportMetric(float64(tx.flow.rto())/1e6, "rto-ms")
	tx.sendMu.Unlock()
	b.ReportMetric(float64(atomic.LoadUint64(&acks))/float64(b.N), "acks/op")
	b.ReportMetric(float64(atomic.LoadUint64(&overflows))/float64(b.N), "overflow/op")
	b.ReportMetric(float64(atomic.LoadUint64(&wireBytes))/float64(b.N*size), "wire/payload")
}
