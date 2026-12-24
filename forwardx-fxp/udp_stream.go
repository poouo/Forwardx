package main

// Reliable byte streams for the v2udp transport.
//
// The regular FXP TCP path is deliberately kept for v1, WireGuard V2 and V3.
// v2udp uses this small ordered stream layer so TCP business connections share
// the same UDP carrier as UDP business traffic.  FXP's inner secureConn still
// provides the authenticated stream framing.  This layer only supplies an
// ordered, retransmitted byte pipe beneath it.

import (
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

const (
	udpStreamChunkSize = 1024
	udpStreamWindow    = 64
	udpStreamRTO       = 150 * time.Millisecond
	udpStreamMaxRetry  = 30
)

type udpStreamPending struct {
	seq     uint64
	payload []byte
	sentAt  time.Time
	retries int
}

type udpStreamConn struct {
	conn *net.UDPConn
	// ownsConn is false for streams demultiplexed from a shared UDP listener.
	// Closing one logical stream must never tear down that listener.
	ownsConn    bool
	remote      *net.UDPAddr
	key         string
	tunnelID    int
	ruleID      int
	sessionID   uint64
	dataSealer  *fxpUDPCodec
	dataOpener  *fxpUDPCodec
	ackSealer   *fxpUDPCodec
	ackOpener   *fxpUDPCodec
	closeSealer *fxpUDPCodec
	closeOpener *fxpUDPCodec

	sendMu   sync.Mutex
	sendNext uint64
	pending  map[uint64]*udpStreamPending
	ackNext  uint64

	recvMu       sync.Mutex
	recvNext     uint64
	recvBuf      map[uint64][]byte
	readBuf      []byte
	readErr      error
	peerClosed   bool
	peerCloseSeq uint64
	readWake     chan struct{}
	writeWake    chan struct{}
	done         chan struct{}

	closed            atomic.Bool
	closeOnce         sync.Once
	lastReadDeadline  atomic.Int64
	lastWriteDeadline atomic.Int64
}

func newUDPStreamConn(conn *net.UDPConn, remote *net.UDPAddr, key string, tunnelID, ruleID int, sessionID uint64) (*udpStreamConn, error) {
	return newUDPStreamConnWithOwnership(conn, remote, key, tunnelID, ruleID, sessionID, true)
}

func newUDPStreamConnWithOwnership(conn *net.UDPConn, remote *net.UDPAddr, key string, tunnelID, ruleID int, sessionID uint64, ownsConn bool) (*udpStreamConn, error) {
	dataSealer, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamData, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	dataOpener, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamData, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	ackSealer, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamAck, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	ackOpener, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamAck, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	closeSealer, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamClose, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	closeOpener, err := newFXPUDPCodec(key, fxpUDPPacket{packetType: fxpUDPTypeStreamClose, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID})
	if err != nil {
		return nil, err
	}
	stream := &udpStreamConn{
		conn: conn, ownsConn: ownsConn, remote: remote, key: key, tunnelID: tunnelID, ruleID: ruleID, sessionID: sessionID,
		dataSealer: dataSealer, dataOpener: dataOpener, ackSealer: ackSealer, ackOpener: ackOpener,
		closeSealer: closeSealer, closeOpener: closeOpener,
		sendNext: 1, recvNext: 1, pending: make(map[uint64]*udpStreamPending), recvBuf: make(map[uint64][]byte),
		readWake: make(chan struct{}, 1), writeWake: make(chan struct{}, 1), done: make(chan struct{}),
	}
	go stream.retransmitLoop(stream.done)
	return stream, nil
}

func (s *udpStreamConn) signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (s *udpStreamConn) sendData(payload []byte) error {
	if len(payload) == 0 {
		return nil
	}
	for {
		s.sendMu.Lock()
		if s.closed.Load() {
			s.sendMu.Unlock()
			return net.ErrClosed
		}
		if len(s.pending) < udpStreamWindow {
			seq := s.sendNext
			s.sendNext++
			copyPayload := append([]byte(nil), payload...)
			pending := &udpStreamPending{seq: seq, payload: copyPayload, sentAt: time.Now()}
			s.pending[seq] = pending
			s.sendMu.Unlock()
			if err := s.writeDataPacket(pending); err != nil {
				s.fail(err)
				return err
			}
			return nil
		}
		s.sendMu.Unlock()
		deadline := s.writeDeadline()
		if !s.waitSignal(s.writeWake, deadline) {
			return osTimeout("udp stream write window")
		}
	}
}

func (s *udpStreamConn) writeDataPacket(p *udpStreamPending) error {
	packet := fxpUDPPacket{packetType: fxpUDPTypeStreamData, tunnelID: s.tunnelID, ruleID: s.ruleID, sessionID: s.sessionID, sequence: p.seq, payload: p.payload}
	wire, err := s.dataSealer.sealPacket(packet)
	if err != nil {
		return err
	}
	_, err = s.conn.WriteToUDP(wire, s.remote)
	return err
}

func (s *udpStreamConn) sendAck(ack uint64) error {
	var payload [8]byte
	binary.BigEndian.PutUint64(payload[:], ack)
	s.sendMu.Lock()
	seq := s.ackNext + 1
	s.ackNext = seq
	s.sendMu.Unlock()
	wire, err := s.ackSealer.sealPacket(fxpUDPPacket{packetType: fxpUDPTypeStreamAck, tunnelID: s.tunnelID, ruleID: s.ruleID, sessionID: s.sessionID, sequence: seq, payload: payload[:]})
	if err != nil {
		return err
	}
	_, err = s.conn.WriteToUDP(wire, s.remote)
	return err
}

func (s *udpStreamConn) handleWire(raw []byte) error {
	header, err := parseFXPUDPHeader(raw)
	if err != nil || header.tunnelID != s.tunnelID || header.ruleID != s.ruleID || header.sessionID != s.sessionID {
		return err
	}
	s.recvMu.Lock()
	defer s.recvMu.Unlock()
	switch header.packetType {
	case fxpUDPTypeStreamAck:
		packet, err := s.ackOpener.openParsedPacket(raw, header)
		if err != nil || len(packet.payload) != 8 {
			return err
		}
		ack := binary.BigEndian.Uint64(packet.payload)
		s.sendMu.Lock()
		for seq := range s.pending {
			if seq <= ack {
				delete(s.pending, seq)
			}
		}
		s.sendMu.Unlock()
		s.signal(s.writeWake)
		return nil
	case fxpUDPTypeStreamData:
		packet, err := s.dataOpener.openParsedPacket(raw, header)
		if err != nil {
			return err
		}
		if packet.sequence < s.recvNext {
			_ = s.sendAck(s.recvNext - 1)
			return nil
		}
		if _, exists := s.recvBuf[packet.sequence]; !exists {
			s.recvBuf[packet.sequence] = append([]byte(nil), packet.payload...)
		}
		for {
			payload, ok := s.recvBuf[s.recvNext]
			if !ok {
				break
			}
			delete(s.recvBuf, s.recvNext)
			s.readBuf = append(s.readBuf, payload...)
			s.recvNext++
		}
		if s.peerClosed && s.recvNext > s.peerCloseSeq && s.readErr == nil {
			s.readErr = io.EOF
		}
		_ = s.sendAck(s.recvNext - 1)
		s.signal(s.readWake)
		return nil
	case fxpUDPTypeStreamClose:
		packet, err := s.closeOpener.openParsedPacket(raw, header)
		if err != nil {
			return err
		}
		if len(packet.payload) != 8 {
			return errors.New("invalid udp stream close payload")
		}
		s.peerClosed = true
		s.peerCloseSeq = binary.BigEndian.Uint64(packet.payload)
		if s.recvNext > s.peerCloseSeq && s.readErr == nil {
			s.readErr = io.EOF
		}
		s.signal(s.readWake)
		return nil
	default:
		return errors.New("unexpected udp stream packet type")
	}
}

func (s *udpStreamConn) retransmitLoop(done <-chan struct{}) {
	ticker := time.NewTicker(udpStreamRTO / 2)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case now := <-ticker.C:
			var resend []*udpStreamPending
			s.sendMu.Lock()
			for _, pending := range s.pending {
				if now.Sub(pending.sentAt) < udpStreamRTO {
					continue
				}
				if pending.retries >= udpStreamMaxRetry {
					s.sendMu.Unlock()
					s.fail(errors.New("udp stream retransmit limit exceeded"))
					return
				}
				pending.retries++
				pending.sentAt = now
				resend = append(resend, pending)
			}
			s.sendMu.Unlock()
			for _, pending := range resend {
				if err := s.writeDataPacket(pending); err != nil {
					s.fail(err)
					return
				}
			}
		}
	}
}

func (s *udpStreamConn) fail(err error) {
	s.closeOnce.Do(func() {
		s.readMuSetError(err)
		s.closed.Store(true)
		close(s.done)
		if s.ownsConn {
			_ = s.conn.Close()
		}
		s.signal(s.readWake)
		s.signal(s.writeWake)
	})
}

func (s *udpStreamConn) readMuSetError(err error) {
	s.recvMu.Lock()
	defer s.recvMu.Unlock()
	if s.readErr == nil {
		s.readErr = err
	}
}

func (s *udpStreamConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		s.recvMu.Lock()
		if len(s.readBuf) > 0 {
			n := copy(p, s.readBuf)
			s.readBuf = s.readBuf[n:]
			s.recvMu.Unlock()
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
	written := 0
	for written < len(p) {
		end := written + udpStreamChunkSize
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

func (s *udpStreamConn) Close() error {
	s.closeOnce.Do(func() {
		if !s.closed.Load() {
			_ = s.sendClose()
		}
		s.readMuSetError(net.ErrClosed)
		s.closed.Store(true)
		close(s.done)
		if s.ownsConn {
			_ = s.conn.Close()
		}
		s.signal(s.readWake)
		s.signal(s.writeWake)
	})
	return nil
}

func (s *udpStreamConn) sendClose() error {
	s.sendMu.Lock()
	seq := s.ackNext + 1
	s.ackNext = seq
	finalDataSeq := s.sendNext - 1
	s.sendMu.Unlock()
	var payload [8]byte
	binary.BigEndian.PutUint64(payload[:], finalDataSeq)
	wire, err := s.closeSealer.sealPacket(fxpUDPPacket{
		packetType: fxpUDPTypeStreamClose, tunnelID: s.tunnelID, ruleID: s.ruleID,
		sessionID: s.sessionID, sequence: seq, payload: payload[:],
	})
	if err != nil {
		return err
	}
	_, err = s.conn.WriteToUDP(wire, s.remote)
	return err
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

type udpStreamServer struct {
	conn     *net.UDPConn
	cfg      config
	mu       sync.Mutex
	sessions map[string]*udpStreamConn
	started  map[string]bool
}

func newUDPStreamServer(conn *net.UDPConn, cfg config) *udpStreamServer {
	return &udpStreamServer{conn: conn, cfg: cfg, sessions: make(map[string]*udpStreamConn), started: make(map[string]bool)}
}

func udpStreamSessionKey(addr *net.UDPAddr, ruleID int, sessionID uint64) string {
	return udpRuleSessionKey(addr, ruleID, sessionID)
}

// handlePacket returns a newly accepted stream connection on the first data
// packet. The caller must run the connection handler and then close it.
func (s *udpStreamServer) handlePacket(raw []byte, addr *net.UDPAddr) (*udpStreamConn, error) {
	header, err := parseFXPUDPHeader(raw)
	if err != nil || (header.packetType != fxpUDPTypeStreamData && header.packetType != fxpUDPTypeStreamAck && header.packetType != fxpUDPTypeStreamClose) || !packetMatchesConfig(header, s.cfg) {
		return nil, err
	}
	key := udpStreamSessionKey(addr, header.ruleID, header.sessionID)
	s.mu.Lock()
	stream := s.sessions[key]
	if stream == nil && header.packetType == fxpUDPTypeStreamData {
		stream, err = newUDPStreamConnWithOwnership(s.conn, addr, s.cfg.Key, s.cfg.TunnelID, header.ruleID, header.sessionID, false)
		if err == nil {
			s.sessions[key] = stream
		}
	}
	s.mu.Unlock()
	if stream == nil {
		return nil, nil
	}
	if err := stream.handleWire(raw); err != nil {
		return nil, err
	}
	if header.packetType == fxpUDPTypeStreamData {
		s.mu.Lock()
		if !s.started[key] {
			s.started[key] = true
			s.mu.Unlock()
			return stream, nil
		}
		s.mu.Unlock()
	}
	return nil, nil
}

func (s *udpStreamServer) remove(stream *udpStreamConn) {
	if stream == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, candidate := range s.sessions {
		if candidate == stream {
			delete(s.sessions, key)
			delete(s.started, key)
		}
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
		local, err := net.ListenUDP("udp", &net.UDPAddr{})
		if err != nil {
			lastErr = err
			continue
		}
		tuneUDPConn(local, "stream entry", fxpUDPListenBufferBytes)
		tuneOptimizedUDPConn(local, 4<<20)
		sessionID, err := randomUint64()
		if err != nil {
			_ = local.Close()
			lastErr = err
			continue
		}
		stream, err := newUDPStreamConn(local, addr, endpoint.Key, cfg.TunnelID, cfg.RuleID, sessionID)
		if err != nil {
			_ = local.Close()
			lastErr = err
			continue
		}
		go udpStreamReadLoop(stream)
		return stream, endpoint, nil
	}
	if lastErr == nil {
		lastErr = errors.New("no UDP exit endpoint available")
	}
	return nil, exitEndpoint{}, lastErr
}

func udpStreamReadLoop(stream *udpStreamConn) {
	if stream == nil || stream.conn == nil {
		return
	}
	buf := make([]byte, 65535)
	for {
		n, addr, err := stream.conn.ReadFromUDP(buf)
		if err != nil {
			if !stream.closed.Load() {
				stream.fail(err)
			}
			return
		}
		if stream.remote != nil && !udpAddrEqual(addr, stream.remote) {
			continue
		}
		if err := stream.handleWire(buf[:n]); err != nil && !stream.closed.Load() {
			stream.fail(err)
			return
		}
	}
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
	policy := protocolPolicy{BlockHTTP: cfg.BlockHTTP, BlockSocks: cfg.BlockSocks, BlockTLS: cfg.BlockTLS}
	reportBlock := func(proto string) { reportProtocolBlock(cfg, proto) }
	if len(first) > 0 {
		if proto := detectBlockedProtocol(first, policy); proto != "" {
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
	return proxyPlainSecureWithPolicy(client, sec, inLimiter, outLimiter, counter, policy, reportBlock, first)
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
