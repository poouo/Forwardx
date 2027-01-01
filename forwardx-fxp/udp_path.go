package main

import (
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// UDP connects (including the local WireGuard proxy) succeed even when the
// next hop is offline. Probe the configured peer without sending business
// traffic, opening a target session or replaying a client's first datagram.
const (
	fxpUDPPathRequest byte = 8
	fxpUDPPathReply   byte = 9
)

func answerUDPPathProbe(conn *net.UDPConn, addr *net.UDPAddr, raw []byte, cfg config) {
	if len(raw) != fxpUDPHeaderSize+fxpUDPAuthTagSize {
		return
	}
	packet, err := openFXPUDPPacket(raw, cfg.Key)
	if err != nil || packet.packetType != fxpUDPPathRequest || packet.tunnelID != cfg.TunnelID ||
		packet.ruleID != 0 || packet.fragments != 0 || packet.sequence != 1 {
		return
	}
	packet.packetType = fxpUDPPathReply
	if reply, err := sealFXPUDPPacket(packet, cfg.Key); err == nil {
		_, _ = conn.WriteToUDP(reply, addr)
	}
}

type udpPathKey struct {
	tunnel       int
	address, key string
}
type udpPathHealth struct {
	refs int
	stop chan struct{}
	down atomic.Bool
}

// An entry group can contain thousands of rules sharing the same next hop.
// Keep a single socket and probe timer per path for the life of the group.
var udpPaths = struct {
	sync.Mutex
	live map[udpPathKey]*udpPathHealth
}{live: make(map[udpPathKey]*udpPathHealth)}

func (s *exitEndpointSelector) watchUDPPaths(cfg config) func() {
	if len(s.endpoints) < 2 || (cfg.TransportVersion != "v2" && cfg.TransportVersion != "v2udp" && !protocolHas(cfg, "udp")) {
		return func() {}
	}
	s.udpCarrier = cfg.TransportVersion == "v2" || cfg.TransportVersion == "v2udp"
	var keys []udpPathKey
	udpPaths.Lock()
	for _, e := range s.endpoints {
		k := udpPathKey{cfg.TunnelID, net.JoinHostPort(e.Host, strconv.Itoa(e.UDPPort)), udpEndpointKey(e, cfg.Key)}
		p := udpPaths.live[k]
		if p == nil {
			p = &udpPathHealth{stop: make(chan struct{})}
			udpPaths.live[k] = p
			go p.watch(k)
		}
		p.refs++
		keys = append(keys, k)
		s.paths = append(s.paths, p)
	}
	udpPaths.Unlock()
	return func() {
		udpPaths.Lock()
		defer udpPaths.Unlock()
		for _, k := range keys {
			p := udpPaths.live[k]
			p.refs--
			if p.refs == 0 {
				delete(udpPaths.live, k)
				close(p.stop)
			}
		}
	}
}

func (p *udpPathHealth) watch(k udpPathKey) {
	var conn net.Conn
	defer func() {
		if conn != nil {
			_ = conn.Close()
		}
	}()
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	misses := 0
	for {
		if conn == nil {
			conn, _ = net.DialTimeout("udp", k.address, time.Second)
		}
		if conn != nil && probeUDPPath(conn, k) {
			misses = 0
			p.down.Store(false)
		} else {
			misses++
			if misses >= 2 {
				p.down.Store(true)
				if conn != nil {
					_ = conn.Close()
					conn = nil
				}
			}
		}
		select {
		case <-p.stop:
			return
		case <-tick.C:
		}
	}
}

func probeUDPPath(conn net.Conn, k udpPathKey) bool {
	id, err := randomUint64()
	if err != nil {
		return false
	}
	req, err := sealFXPUDPPacket(fxpUDPPacket{packetType: fxpUDPPathRequest, tunnelID: k.tunnel, sessionID: id, sequence: 1}, k.key)
	if err != nil {
		return false
	}
	if conn.SetDeadline(time.Now().Add(1500*time.Millisecond)) != nil {
		return false
	}
	if _, err = conn.Write(req); err != nil {
		return false
	}
	var buf [fxpUDPHeaderSize + fxpUDPAuthTagSize + 1]byte
	for {
		n, err := conn.Read(buf[:])
		if err != nil {
			return false
		}
		if n != len(req) {
			continue
		}
		reply, err := openFXPUDPPacket(buf[:n], k.key)
		if err == nil && reply.packetType == fxpUDPPathReply && reply.tunnelID == k.tunnel && reply.sessionID == id && reply.ruleID == 0 && reply.sequence == 1 {
			return true
		}
	}
}
