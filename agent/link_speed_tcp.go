package main

import (
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"time"
)

type speedSample struct {
	Direction string  `json:"direction"`
	ElapsedMs int64   `json:"elapsedMs"`
	Bytes     uint64  `json:"bytes"`
	Mbps      float64 `json:"mbps"`
}

const speedSampleInterval = time.Second
const speedReportInterval = time.Second
const speedTCPHandshakeTimeout = 15 * time.Second
const speedTCPIdleTimeout = 30 * time.Second

type speedMeasurement struct {
	Bytes       uint64  `json:"bytes"`
	DurationMs  int64   `json:"durationMs"`
	Mbps        float64 `json:"mbps"`
	PeakMbps    float64 `json:"peakMbps"`
	Packets     uint64  `json:"packets,omitempty"`
	SentPackets uint64  `json:"sentPackets,omitempty"`
	LostPackets uint64  `json:"lostPackets,omitempty"`
	LossPercent float64 `json:"lossPercent,omitempty"`
	JitterMs    float64 `json:"jitterMs,omitempty"`
}
type speedMeter struct {
	start     time.Time
	last      time.Time
	bytes     uint64
	lastBytes uint64
	peak      float64
	direction string
	emit      func(speedSample)
}

func newSpeedMeter(direction string, emit func(speedSample)) *speedMeter {
	now := time.Now()
	return &speedMeter{start: now, last: now, direction: direction, emit: emit}
}
func (m *speedMeter) add(n int) {
	m.bytes += uint64(n)
	m.sampleIfDue(time.Now())
}
func (m *speedMeter) sampleIfDue(now time.Time) {
	elapsed := now.Sub(m.last)
	if elapsed < speedSampleInterval {
		return
	}
	mbps := float64(m.bytes-m.lastBytes) * 8 / elapsed.Seconds() / 1e6
	if mbps > m.peak {
		m.peak = mbps
	}
	if m.emit != nil {
		m.emit(speedSample{Direction: m.direction, ElapsedMs: now.Sub(m.start).Milliseconds(), Bytes: m.bytes, Mbps: mbps})
	}
	m.last = now
	m.lastBytes = m.bytes
}
func (m *speedMeter) result() speedMeasurement {
	duration := time.Since(m.start).Milliseconds()
	if duration < 1 {
		duration = 1
	}
	average := float64(m.bytes) * 8 / float64(duration) / 1000
	// Keep the complete byte count in the result. Only full sampling windows
	// contribute to the live curve and its peak.
	return speedMeasurement{Bytes: m.bytes, DurationMs: duration, Mbps: average, PeakMbps: max(m.peak, average)}
}

type speedTCPUpdate struct {
	Sample *speedSample      `json:"sample,omitempty"`
	Result *speedMeasurement `json:"result,omitempty"`
}

// Refresh each direction when it makes progress, including partial frames.
// The job context still puts a hard limit on the lifetime of the connection.
type speedTCPStream struct {
	net.Conn
	meter *speedMeter
}

func (c speedTCPStream) Read(p []byte) (int, error) {
	idleUntil := time.Now().Add(speedTCPIdleTimeout)
	if c.meter == nil {
		_ = c.SetReadDeadline(idleUntil)
		return c.Conn.Read(p)
	}
	for {
		sampleAt := c.meter.last.Add(speedSampleInterval)
		deadline := idleUntil
		if sampleAt.Before(idleUntil) {
			deadline = sampleAt
		}
		_ = c.SetReadDeadline(deadline)
		n, err := c.Conn.Read(p)
		now := time.Now()
		if !errors.Is(err, os.ErrDeadlineExceeded) || !now.Before(idleUntil) {
			return n, err
		}
		if n > 0 {
			return n, nil
		}
		// Account for seconds without payload while preserving the idle limit.
		c.meter.sampleIfDue(now)
	}
}

func (c speedTCPStream) Write(p []byte) (int, error) {
	written := 0
	for written < len(p) {
		_ = c.SetWriteDeadline(time.Now().Add(speedTCPIdleTimeout))
		n, err := c.Conn.Write(p[written:])
		written += n
		// A timed-out Write may have sent part of the frame. Keep going
		// from that offset so backpressure never duplicates payload.
		if err != nil && (n == 0 || !errors.Is(err, os.ErrDeadlineExceeded)) {
			return written, err
		}
	}
	return written, nil
}

func readSpeedFrames(conn speedTCPStream, meter *speedMeter) error {
	conn.meter = meter
	buffer := make([]byte, 64*1024)
	var length [4]byte
	for {
		if _, err := io.ReadFull(conn, length[:]); err != nil {
			return err
		}
		n := binary.BigEndian.Uint32(length[:])
		if n == 0 {
			return nil
		}
		if n > uint32(len(buffer)) {
			return errors.New("invalid speed payload frame")
		}
		for remaining := buffer[:n]; len(remaining) > 0; {
			read, err := conn.Read(remaining)
			remaining = remaining[read:]
			if read > 0 {
				meter.add(read)
			}
			if err != nil && len(remaining) > 0 {
				return err
			}
		}
	}
}
func sendSpeedFrames(ctx context.Context, conn net.Conn, duration time.Duration, rateMbps float64) error {
	size := speedFrameSize(rateMbps)
	frame := speedPayload(4 + size)
	binary.BigEndian.PutUint32(frame[:4], uint32(size))
	started := time.Now()
	var total uint64
	for time.Since(started) < duration {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, err := conn.Write(frame); err != nil {
			return err
		}
		total += uint64(size)
		if rateMbps > 0 {
			wait := time.Duration(float64(total) * 8 / rateMbps / 1e6 * float64(time.Second))
			if err := speedWait(ctx, started.Add(wait)); err != nil {
				return err
			}
		}
	}
	// The explicit terminator keeps the receiver independent of proxy EOF and
	// half-close behavior while queued data drains through the path.
	_, err := conn.Write([]byte{0, 0, 0, 0})
	return err
}

// Low rate limits use smaller frames (about 50 ms of payload) so pacing stays
// smooth and short samples do not read as bursts above the limit.
func speedFrameSize(rateMbps float64) int {
	const largest = 64 * 1024
	if rateMbps <= 0 {
		return largest
	}
	size := int(rateMbps * 1e6 / 8 / 20)
	if size >= largest {
		return largest
	}
	if size < 1024 {
		return 1024
	}
	return size
}
func serveSpeedTCP(ctx context.Context, task linkSpeedTask, conn net.Conn) {
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	_ = conn.SetDeadline(time.Now().Add(speedTCPHandshakeTimeout))
	var header [65]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return
	}
	if subtle.ConstantTimeCompare(header[:64], []byte(task.Token)) != 1 {
		return
	}
	if _, err := conn.Write([]byte{1}); err != nil {
		return
	}
	stream := speedTCPStream{Conn: conn}
	switch header[64] {
	case 'U':
		encoder := json.NewEncoder(stream)
		var writeErr error
		meter := newSpeedMeter("upload", func(sample speedSample) {
			if writeErr == nil {
				writeErr = encoder.Encode(speedTCPUpdate{Sample: &sample})
			}
		})
		if readSpeedFrames(stream, meter) != nil {
			return
		}
		result := meter.result()
		_ = encoder.Encode(speedTCPUpdate{Result: &result})
	case 'D':
		_ = sendSpeedFrames(ctx, stream, time.Duration(task.Duration)*time.Second, task.RateMbps)
	}
}

func authenticateSpeedTCP(ctx context.Context, conn net.Conn, request string) error {
	_ = conn.SetDeadline(time.Now().Add(speedTCPHandshakeTimeout))
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if _, err := io.WriteString(conn, request); err != nil {
		return err
	}
	var ack [1]byte
	if _, err := io.ReadFull(conn, ack[:]); err != nil {
		return err
	}
	if ack[0] != 1 {
		return errors.New("invalid speed test acknowledgement")
	}
	return ctx.Err()
}

func connectSpeedTCP(ctx context.Context, target, request string) (net.Conn, error) {
	setupCtx, cancel := context.WithTimeout(ctx, 2*speedTCPHandshakeTimeout)
	defer cancel()
	dialer := net.Dialer{Timeout: 3 * time.Second}
	var lastErr error
	// A local listener can accept before a remote hop is ready. Retry only
	// before the receiver acknowledges the handshake and payload starts.
	for attempt := 0; attempt < 5; attempt++ {
		conn, err := dialer.DialContext(setupCtx, "tcp", target)
		if err == nil {
			err = authenticateSpeedTCP(setupCtx, conn, request)
			if err == nil {
				return conn, nil
			}
			_ = conn.Close()
		}
		lastErr = err
		if attempt == 4 || speedWait(setupCtx, time.Now().Add(300*time.Millisecond)) != nil {
			break
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return nil, fmt.Errorf("TCP 测速接收端握手失败: %w", lastErr)
}

func runSpeedTCP(ctx context.Context, task linkSpeedTask, direction string, emit func(speedSample)) (speedMeasurement, error) {
	var zero speedMeasurement
	if !speedAddressValid(task.Target) {
		return zero, errors.New("invalid test target")
	}
	operation := "U"
	if direction == "download" {
		operation = "D"
	}
	conn, err := connectSpeedTCP(ctx, task.Target, task.Token+operation)
	if err != nil {
		return zero, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	stream := speedTCPStream{Conn: conn}
	if direction == "download" {
		meter := newSpeedMeter(direction, emit)
		if err := readSpeedFrames(stream, meter); err != nil {
			return zero, err
		}
		return meter.result(), nil
	}
	decoder := json.NewDecoder(stream)
	done := make(chan struct {
		result speedMeasurement
		err    error
	}, 1)
	go func() {
		var previous speedSample
		for {
			var update speedTCPUpdate
			if err := decoder.Decode(&update); err != nil {
				done <- struct {
					result speedMeasurement
					err    error
				}{zero, err}
				return
			}
			if update.Sample != nil {
				sample := *update.Sample
				// An older receiver may still return 100 ms samples and a short
				// tail. Derive a full window from its cumulative byte count.
				elapsedMs := sample.ElapsedMs - previous.ElapsedMs
				if sample.Direction == direction && elapsedMs >= speedSampleInterval.Milliseconds() && sample.Bytes >= previous.Bytes {
					sample.Mbps = float64(sample.Bytes-previous.Bytes) * 8 / float64(elapsedMs) / 1000
					previous = sample
					emit(sample)
				}
			}
			if update.Result != nil {
				done <- struct {
					result speedMeasurement
					err    error
				}{*update.Result, nil}
				return
			}
		}
	}()
	if err := sendSpeedFrames(ctx, stream, time.Duration(task.Duration)*time.Second, task.RateMbps); err != nil {
		return zero, err
	}
	select {
	case result := <-done:
		return result.result, result.err
	case <-ctx.Done():
		return zero, ctx.Err()
	}
}
