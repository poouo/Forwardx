package main

// Reliable byte streams for the v2udp transport.
//
// The regular FXP TCP path is deliberately kept for v1, WireGuard V2 and V3.
// v2udp uses this small ordered stream layer so TCP business connections share
// the same UDP carrier as UDP business traffic.  FXP's inner secureConn still
// provides the authenticated stream framing.  This layer only supplies an
// ordered, retransmitted byte pipe beneath it.

import (
	"github.com/poouo/Forwardx/shared/protocolguard"

	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type udpStreamConn struct {
	conn      *net.UDPConn
	remote    *net.UDPAddr
	ruleID    int
	sessionID uint64
	opener    *fxpUDPCodec
	fec       *fecLink
	wireSeq   atomic.Uint64
	ports     *udpStreamPorts

	sendMu                           sync.Mutex
	sendNext, cumulative, highestACK uint64
	pending                          map[uint64]*udpStreamPending
	flow                             streamFlow
	largeChunks                      atomic.Bool
	retryTimer                       *time.Timer
	retries                          uint64
	writeMu                          sync.Mutex

	recvMu       sync.Mutex
	recvNext     uint64
	recvBytes    int
	recvBuf      map[uint64][]byte
	readBuf      bytes.Buffer
	ackCount     int
	sackHigh     uint64
	ackHeld      bool
	readErr      error
	peerClosed   bool
	peerCloseSeq uint64
	readWake     chan struct{}
	writeWake    chan struct{}
	done         chan struct{}

	closing           atomic.Bool
	closed            atomic.Bool
	closeOnce         sync.Once
	lastReadDeadline  atomic.Int64
	lastWriteDeadline atomic.Int64
}

// Each hop owns one bidirectional FEC link per stream. The outer sequence
// advances for every transmission (including repairs and retransmissions).
// Only the inner stream sequence is reused when retrying a chunk.
func newUDPStreamConn(conn *net.UDPConn, remote *net.UDPAddr, cfg config, id uint64, budget *fxpUDPQueueRuleBudget, dialer bool) (*udpStreamConn, error) {
	if cfg.TransportVersion != "v2udp" {
		return nil, errors.New("UDP streams require v2udp")
	}
	tx, rx := fxpUDPTypeStreamFEC, fxpUDPTypeStreamReturn
	if !dialer {
		tx, rx = rx, tx
	}
	ctx := fxpUDPPacket{packetType: tx, tunnelID: cfg.TunnelID, ruleID: cfg.RuleID, sessionID: id}
	sealer, err := newFXPUDPCodec(cfg.Key, ctx)
	if err != nil {
		return nil, err
	}
	ctx.packetType = rx
	opener, err := newFXPUDPCodec(cfg.Key, ctx)
	if err != nil {
		return nil, err
	}
	seed, err := allocateFXPUDPSequenceSeed()
	if err != nil {
		return nil, err
	}
	stream := &udpStreamConn{
		conn: conn, remote: remote, ruleID: cfg.RuleID, sessionID: id, opener: opener,
		sendNext: 1, recvNext: 1, pending: make(map[uint64]*udpStreamPending), recvBuf: make(map[uint64][]byte),
		readWake: make(chan struct{}, 1), writeWake: make(chan struct{}, 1), done: make(chan struct{}),
	}
	stream.wireSeq.Store(seed)
	stream.fec = bindFEC(cfg, budget, conn, remote, sealer, &stream.wireSeq, stream.deliver)
	stream.fec.stream = stream
	stream.flow.window = udpStreamWindow
	stream.flow.startup = true
	return stream, nil
}

func (s *udpStreamConn) signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (s *udpStreamConn) fail(err error) { s.shutdown(err, false) }

func (s *udpStreamConn) shutdown(err error, graceful bool) {
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		s.signal(s.writeWake)
		s.sendMu.Lock()
		if s.retryTimer != nil {
			s.retryTimer.Stop()
		}
		streamExtraFlight.Add(-int64(max(0, len(s.pending)-udpStreamWindow)))
		s.pending = nil
		s.sendMu.Unlock()
		if graceful {
			s.sendClose()
		}
		s.fec.close()
		observeFXPUDPSequence(&s.wireSeq)
		s.recvMu.Lock()
		s.resizeReceive(0, false)
		s.recvBuf = nil
		if s.readErr == nil {
			s.readErr = err
		}
		s.recvMu.Unlock()
		close(s.done)
		if s.ports != nil {
			s.ports.detach(s)
		}
		s.signal(s.readWake)
		s.signal(s.writeWake)
	})
}

// Charge unread and out-of-order payload together. Moving a chunk from
// the reorder map to the application buffer does not free its reservation.
var streamExtraReceive atomic.Int64

func (s *udpStreamConn) resizeReceive(size int, head bool) bool {
	delta := int64(max(0, size-udpStreamReadLimit) - max(0, s.recvBytes-udpStreamReadLimit))
	if delta != 0 {
		used := streamExtraReceive.Add(delta)
		// Leave one chunk of headroom to fill the first gap even when the
		// shared pool is full. Otherwise no reader could release the backlog.
		if delta > 0 && used > 64<<20 && (s.readBuf.Len() >= udpStreamReadLimit || !head) {
			streamExtraReceive.Add(-delta)
			return false
		}
	}
	s.recvBytes = size
	return true
}

func (s *udpStreamConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		s.recvMu.Lock()
		if s.readBuf.Len() > 0 {
			n, _ := s.readBuf.Read(p)
			s.resizeReceive(max(0, s.recvBytes-n), false)
			resume := s.ackHeld && s.readBuf.Len() < udpStreamReadLimit/2
			if s.readBuf.Len() == 0 && s.readBuf.Cap() > udpStreamReadLimit {
				s.readBuf = bytes.Buffer{}
			}
			s.recvMu.Unlock()
			if resume {
				s.fec.mu.Lock()
				s.recvMu.Lock()
				if !s.fec.closed && s.ackHeld && s.readBuf.Len() < udpStreamReadLimit/2 {
					s.ackHeld = false
					s.flushACKLocked()
				}
				s.recvMu.Unlock()
				s.fec.mu.Unlock()
			}
			return n, nil
		}
		err := s.readErr
		s.recvMu.Unlock()
		if err != nil {
			return 0, err
		}
		if !s.waitSignal(s.readWake, s.readDeadline()) {
			return 0, osTimeout("udp stream read")
		}
	}
}

func (s *udpStreamConn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	written := 0
	for written < len(p) {
		chunk := udpStreamSafeChunk
		if s.largeChunks.Load() {
			chunk = udpStreamChunkSize
		}
		end := written + chunk
		if end > len(p) {
			end = len(p)
		}
		if err := s.sendData(p[written:end]); err != nil {
			return written, err
		}
		written = end
	}
	return written, nil
}

// Called under fec.mu. Only out-of-order chunks need a private copy.
func (s *udpStreamConn) deliver(record []byte) {
	if len(record) < 8 || len(record) > 8+udpStreamChunkSize {
		return
	}
	seq := binary.BigEndian.Uint64(record)
	s.recvMu.Lock()
	defer s.recvMu.Unlock()
	if s.readErr == io.EOF && seq < s.recvNext && !s.ackHeld {
		s.flushACKLocked()
		return
	}
	if s.readErr != nil || seq >= s.recvNext+streamMaxWindow {
		return
	}
	immediate := false
	next := s.recvNext
	switch {
	case len(record) == 8:
		if seq+1 < next || seq < s.sackHigh {
			return
		}
		s.peerClosed, s.peerCloseSeq = true, seq
		immediate = true
	case seq == 0 || s.peerClosed && seq > s.peerCloseSeq:
		return
	case seq < next:
		immediate = true
	case seq > next:
		if _, ok := s.recvBuf[seq]; !ok {
			if !s.resizeReceive(s.recvBytes+len(record)-8, false) {
				return
			}
			immediate = len(s.recvBuf) == 0
			s.recvBuf[seq] = bytes.Clone(record[8:])
			s.sackHigh = max(s.sackHigh, seq)
		}
	default:
		if s.readBuf.Len() >= udpStreamReadLimit+streamMaxWindow*udpStreamChunkSize || !s.resizeReceive(s.recvBytes+len(record)-8, true) {
			return
		}
		s.readBuf.Write(record[8:])
		s.recvNext++
		for len(s.recvBuf) > 0 {
			data, ok := s.recvBuf[s.recvNext]
			if !ok {
				break
			}
			s.readBuf.Write(data)
			delete(s.recvBuf, s.recvNext)
			s.recvNext++
		}
		if len(s.recvBuf) == 0 {
			s.sackHigh = 0
		}
		immediate = next == 1 || s.recvNext > next+1 || len(record) < 256 || s.readBuf.Len() >= udpStreamReadLimit-udpStreamChunkSize
	}
	if s.peerClosed && s.recvNext > s.peerCloseSeq {
		s.readErr = io.EOF
		immediate = true
	}
	if s.recvNext != next || s.readErr != nil {
		s.signal(s.readWake)
	}
	if s.readBuf.Len() >= udpStreamReadLimit {
		s.ackHeld = true
	}
	s.ackCount++
	if !s.ackHeld && (immediate || s.ackCount >= 8) {
		s.flushACKLocked()
	}
}

// Reuse the FEC tick to bound the wait for the last partial batch.
func (s *udpStreamConn) flushACK() {
	s.recvMu.Lock()
	defer s.recvMu.Unlock()
	if s.ackCount > 0 && !s.ackHeld {
		s.flushACKLocked()
	}
}

// Called under fec.mu then recvMu, including when a slow reader resumes.
func (s *udpStreamConn) flushACKLocked() {
	ack := s.recvNext - 1
	var sack [10]byte
	var body []byte
	if s.sackHigh > ack+1 {
		distance := s.sackHigh - ack
		var mask uint64
		for i := uint64(0); i < 64 && i+1 < distance; i++ {
			if _, ok := s.recvBuf[s.sackHigh-i]; ok {
				mask |= 1 << i
			}
		}
		binary.BigEndian.PutUint16(sack[:], uint16(distance))
		binary.BigEndian.PutUint64(sack[2:], mask)
		body = sack[:]
	}
	s.fec.sendWire(fecFrame(fecStreamAck, ack, 0, 0, body))
	s.ackCount = 0
}

func (s *udpStreamConn) Close() error {
	if !s.closing.CompareAndSwap(false, true) {
		return nil
	}
	// Allow an established stream to finish a repair and one timeout
	// retransmission before retiring its session and shared source ports.
	s.signal(s.writeWake)
	s.sendMu.Lock()
	wait := len(s.pending) > 0 && s.flow.rtt > 0
	deadline := time.Now().Add(min(2*time.Second, 3*s.flow.rto()))
	s.sendMu.Unlock()
	for wait && !s.closed.Load() && s.waitSignal(s.writeWake, deadline) {
		s.sendMu.Lock()
		wait = len(s.pending) > 0
		s.sendMu.Unlock()
	}
	s.shutdown(net.ErrClosed, true)
	return nil
}

func (s *udpStreamConn) sendClose() {
	s.sendMu.Lock()
	final := s.sendNext - 1
	s.sendMu.Unlock()
	var record [8]byte
	binary.BigEndian.PutUint64(record[:], final)
	l := s.fec
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	l.flushBatch(now)
	l.transmit(record[:], now)
	l.flush(now)
	for _, frame := range l.pendingRepairs {
		l.sendWire(frame)
	}
	l.pendingRepairs = nil
}

func (s *udpStreamConn) LocalAddr() net.Addr  { return s.conn.LocalAddr() }
func (s *udpStreamConn) RemoteAddr() net.Addr { return s.remote }
func (s *udpStreamConn) SetDeadline(t time.Time) error {
	if t.IsZero() {
		s.lastReadDeadline.Store(0)
		s.lastWriteDeadline.Store(0)
	} else {
		s.lastReadDeadline.Store(t.UnixNano())
		s.lastWriteDeadline.Store(t.UnixNano())
	}
	return nil
}
func (s *udpStreamConn) SetReadDeadline(t time.Time) error {
	if t.IsZero() {
		s.lastReadDeadline.Store(0)
	} else {
		s.lastReadDeadline.Store(t.UnixNano())
	}
	return nil
}
func (s *udpStreamConn) SetWriteDeadline(t time.Time) error {
	if t.IsZero() {
		s.lastWriteDeadline.Store(0)
	} else {
		s.lastWriteDeadline.Store(t.UnixNano())
	}
	return nil
}
func (s *udpStreamConn) readDeadline() time.Time {
	return deadlineFromAtomic(s.lastReadDeadline.Load())
}
func (s *udpStreamConn) writeDeadline() time.Time {
	return deadlineFromAtomic(s.lastWriteDeadline.Load())
}

func deadlineFromAtomic(v int64) time.Time {
	if v == 0 {
		return time.Time{}
	}
	return time.Unix(0, v)
}
func osTimeout(message string) error {
	return &net.OpError{Op: "read", Net: "udp", Err: timeoutError(message)}
}

type timeoutError string

func (e timeoutError) Error() string   { return string(e) }
func (e timeoutError) Timeout() bool   { return true }
func (e timeoutError) Temporary() bool { return true }

func (s *udpStreamConn) waitSignal(ch <-chan struct{}, deadline time.Time) bool {
	if deadline.IsZero() {
		select {
		case <-ch:
			return true
		case <-s.done:
			return true
		}
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return false
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-s.done:
		return true
	case <-timer.C:
		return false
	}
}

func dialUDPStream(selector *exitEndpointSelector, cfg config, selectionKey string) (*udpStreamConn, exitEndpoint, error) {
	if selector == nil || selector.count() == 0 {
		return nil, exitEndpoint{}, errors.New("no UDP exit endpoints")
	}
	attempted := map[int]bool{}
	var lastErr error
	for len(attempted) < selector.count() {
		endpoint, index, ok := selector.pick(attempted, selectionKey)
		if !ok {
			break
		}
		attempted[index] = true
		port := endpoint.UDPPort
		if port <= 0 {
			port = endpoint.Port
		}
		addr, err := net.ResolveUDPAddr("udp", net.JoinHostPort(endpoint.Host, fmtInt(port)))
		if err != nil {
			lastErr = err
			selector.markFailure(index, err)
			continue
		}
		dialCfg := cfg
		dialCfg.Key = udpEndpointKey(endpoint, cfg.Key)
		stream, err := selector.streamPorts.attach(dialCfg, addr)
		if err != nil {
			lastErr = err
			continue
		}
		return stream, endpoint, nil
	}
	if lastErr == nil {
		lastErr = errors.New("no UDP exit endpoint available")
	}
	return nil, exitEndpoint{}, lastErr
}

func handleEntryTCPOverUDP(client net.Conn, cfg config, selector *exitEndpointSelector, inLimiter, outLimiter *limiter) error {
	defer client.Close()
	var first []byte
	proxyInfo := proxyProtocolInfoFromConn(client)
	if cfg.ProxyProtocolReceive {
		initial, err := readInitialTCPPayload(client, 5*time.Second)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		parsed, remaining, ok, err := consumeProxyProtocolFromConn(client, initial, 5*time.Second)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("missing proxy protocol header")
		}
		proxyInfo, first = parsed, remaining
	}
	if !cfg.ProxyProtocolSend {
		proxyInfo = proxyProtocolInfo{}
	}
	selectionKey := endpointSelectionSource(client.RemoteAddr().String())
	stream, endpoint, err := dialUDPStream(selector, cfg, selectionKey)
	if err != nil {
		return fmt.Errorf("dial UDP exit: %w", err)
	}
	dialCfg := cfg
	if endpoint.Key != "" {
		dialCfg.Key = endpoint.Key
	}
	sec, err := newClientSecureConn(stream, dialCfg)
	if err != nil {
		_ = stream.Close()
		return fmt.Errorf("UDP FXP handshake: %w", err)
	}
	defer sec.conn.Close()
	hello, _ := json.Marshal(helloFrame{
		Network: "tcp", TargetIP: cfg.TargetIP, TargetPort: cfg.TargetPort,
		TunnelID: cfg.TunnelID, RuleID: cfg.RuleID, SelectionKey: selectionKey,
		ProxySourceIP: proxyInfo.SourceIP, ProxySourcePort: proxyInfo.SourcePort,
		ProxyDestIP: proxyInfo.DestIP, ProxyDestPort: proxyInfo.DestPort,
		ProxyProtocolExitReceive: cfg.ProxyProtocolExitReceive,
		ProxyProtocolExitSend:    cfg.ProxyProtocolExitSend,
		ProxyProtocolVersion:     normalizeProxyProtocolVersion(cfg.ProxyProtocolVersion),
	})
	if err := writeSecureHello(sec, hello); err != nil {
		return err
	}
	inspection := protocolguard.New(protocolPolicy{BlockHTTP: cfg.BlockHTTP, BlockSocks: cfg.BlockSocks, BlockTLS: cfg.BlockTLS})
	reportBlock := func(proto string) { reportProtocolBlock(cfg, proto) }
	if len(first) > 0 {
		if proto, blocked := inspection.Client(first); blocked {
			reportBlock(proto)
			return nil
		}
		if !inLimiter.waitDone(nil, len(first)) {
			return net.ErrClosed
		}
		if err := sec.writeFrame(first); err != nil {
			return err
		}
	}
	counter := &trafficCounter{}
	counter.connections.Store(1)
	counter.in.Add(uint64(len(first)))
	stopReporting := startTrafficReporter(cfg, counter)
	defer stopReporting()
	return proxyPlainSecureWithPolicy(client, sec, inLimiter, outLimiter, counter, inspection, reportBlock)
}

func handleRelayUDPStream(upStream *udpStreamConn, cfg config, selector *exitEndpointSelector) error {
	if upStream == nil {
		return errors.New("nil UDP relay stream")
	}
	upCfg := cfg
	upCfg.RuleID = upStream.ruleID
	upSec, err := newServerSecureConn(upStream, upCfg)
	if err != nil {
		return err
	}
	defer upSec.conn.Close()
	frame, err := readSecureHello(upSec)
	if err != nil {
		return err
	}
	var hello helloFrame
	if err := json.Unmarshal(frame, &hello); err != nil {
		return err
	}
	downCfg := cfg
	downCfg.Key = cfg.RelayKey
	downCfg.RuleID = hello.RuleID
	downCfg.TargetIP = hello.TargetIP
	downCfg.TargetPort = hello.TargetPort
	selectionKey := strings.TrimSpace(hello.SelectionKey)
	if selectionKey == "" {
		selectionKey = endpointSelectionSource(upStream.RemoteAddr().String())
	}
	downStream, endpoint, err := dialUDPStream(selector, downCfg, selectionKey)
	if err != nil {
		return fmt.Errorf("dial UDP downstream: %w", err)
	}
	if endpoint.Key != "" {
		downCfg.Key = endpoint.Key
	}
	downSec, err := newClientSecureConn(downStream, downCfg)
	if err != nil {
		_ = downStream.Close()
		return err
	}
	defer downSec.conn.Close()
	if err := writeSecureHello(downSec, frame); err != nil {
		return err
	}
	return relayBidir(upSec, downSec)
}

func fmtInt(value int) string { return strconv.Itoa(value) }

var _ net.Conn = (*udpStreamConn)(nil)
