package main

import (
	"errors"
	"net"
	"sync"
)

// The dialing side shares one set of source ports across concurrent TCP
// connections to avoid allocating four sockets and readers per stream.
type udpStreamPorts struct {
	mu       sync.Mutex
	base     *net.UDPConn
	extras   []*net.UDPConn
	sessions map[uint64]*udpStreamConn
	budget   *fxpUDPQueueRuleBudget
}

func (p *udpStreamPorts) attach(cfg config, addr *net.UDPAddr) (*udpStreamConn, error) {
	id, err := randomUint64()
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sessions[id] != nil {
		return nil, errors.New("duplicate UDP stream session")
	}
	if p.base == nil {
		base, err := net.ListenUDP("udp", &net.UDPAddr{})
		if err != nil {
			return nil, err
		}
		tuneUDPConn(base, "stream entry", fxpUDPListenBufferBytes)
		tuneOptimizedUDPConn(base, 4<<20)
		p.base = base
		p.sessions = make(map[uint64]*udpStreamConn)
		p.budget = newDefaultFXPUDPQueueRuleBudget()
		startFECReader(base, nil, p.receive)
		p.extras = fecExtraSockets(cfg, base, nil, p.receive)
	}
	s, err := newUDPStreamConn(p.base, addr, cfg, id, p.budget, true)
	if err != nil {
		p.closeIfIdle()
		return nil, err
	}
	s.ports = p
	for i, extra := range p.extras {
		s.fec.paths.routes[i+1] = fecPath{conn: extra, peer: addr}
	}
	s.fec.enableMultipath()
	p.sessions[id] = s
	return s, nil
}

func (p *udpStreamPorts) receive(id uint64, src *net.UDPAddr, raw []byte) {
	p.mu.Lock()
	s := p.sessions[id]
	p.mu.Unlock()
	if s == nil || !udpAddrEqual(src, s.remote) {
		return
	}
	packet, err := s.opener.openPacket(raw)
	if err == nil {
		s.fec.accept(packet, nil)
	}
}

func (p *udpStreamPorts) detach(s *udpStreamConn) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.sessions, s.sessionID)
	p.closeIfIdle()
}

func (p *udpStreamPorts) closeIfIdle() {
	if len(p.sessions) != 0 {
		return
	}
	_ = p.base.Close()
	for _, conn := range p.extras {
		_ = conn.Close()
	}
	p.base, p.extras, p.sessions, p.budget = nil, nil, nil, nil
}

type udpStreamServer struct {
	conn     *net.UDPConn
	cfg      config
	budget   func(int) *fxpUDPQueueRuleBudget
	mu       sync.Mutex
	sessions map[string]*udpStreamConn
	recent   *replayCache
}

func newUDPStreamServer(conn *net.UDPConn, cfg config, budget func(int) *fxpUDPQueueRuleBudget) *udpStreamServer {
	return &udpStreamServer{conn: conn, cfg: cfg, budget: budget, sessions: make(map[string]*udpStreamConn),
		recent: newReplayCache(2*fecKeep, fxpListenerMaxConnections)}
}

// The listener owns the primary socket. Port changes are learned only by
// pathReceive after authentication and replay admission, never from the header.
func (s *udpStreamServer) handlePacket(raw []byte, addr *net.UDPAddr) (*udpStreamConn, error) {
	if s.cfg.TransportVersion != "v2udp" || len(raw) > fecWideWire {
		return nil, nil
	}
	header, err := parseFXPUDPHeader(raw)
	if err != nil || header.packetType != fxpUDPTypeStreamFEC || !packetMatchesConfig(header, s.cfg) || header.fragments != 0 || header.fragment != 0 {
		return nil, err
	}
	key := udpRuleSessionKey(fecPeer(s.cfg, addr), header.ruleID, header.sessionID)
	s.mu.Lock()
	stream := s.sessions[key]
	s.mu.Unlock()
	if stream != nil {
		packet, err := stream.opener.openParsedPacket(raw, header)
		if err == nil {
			stream.fec.accept(packet, addr)
		}
		return nil, err
	}
	// Authenticate before allocating a session. A parity frame can be the
	// first arrival when the initial handshake data was lost.
	packet, err := openFXPUDPPacket(raw, s.cfg.Key)
	if err != nil {
		return nil, err
	}
	b := packet.payload
	if len(b) < fecHeader+fecMeta || b[0] != fecVersion || int(b[12]) >= fecPathCount ||
		(b[1] != fecData && b[1] != fecDataRepair && b[1] != fecParity) {
		return nil, nil
	}
	if b[1] == fecParity {
		if b[3] == 0 || b[3] > fecK || b[2] >= fecMaxRepair {
			return nil, nil
		}
	} else if b[2] >= fecK || !validFECShard(b[fecHeader:]) {
		return nil, nil
	}
	cfg := s.cfg
	cfg.RuleID = header.ruleID
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions[key] != nil || len(s.sessions) >= fxpListenerMaxConnections || s.recent.contains(key) {
		return nil, nil
	}
	stream, err = newUDPStreamConn(s.conn, addr, cfg, header.sessionID, s.budget(header.ruleID), false)
	if err != nil {
		return nil, err
	}
	s.sessions[key] = stream
	stream.fec.accept(packet, addr)
	return stream, nil
}

func (s *udpStreamServer) remove(stream *udpStreamConn) {
	_ = stream.Close()
	key := udpRuleSessionKey(fecPeer(s.cfg, stream.remote), stream.ruleID, stream.sessionID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions[key] == stream {
		delete(s.sessions, key)
		// A late repair or close must not start a second handshake.
		s.recent.Add(key)
	}
}

func (s *udpStreamServer) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, stream := range s.sessions {
		stream.fail(net.ErrClosed)
	}
	clear(s.sessions)
}
