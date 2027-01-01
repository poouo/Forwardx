package main

import (
	"github.com/poouo/Forwardx/shared/protocolguard"

	"bytes"
	"container/heap"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/poouo/Forwardx/forwardx-fxp/internal/v3"
	"lukechampine.com/blake3"
)

type helloFrame struct {
	Network                  string `json:"network"`
	TargetIP                 string `json:"targetIp"`
	TargetPort               int    `json:"targetPort"`
	TunnelID                 int    `json:"tunnelId"`
	RuleID                   int    `json:"ruleId"`
	SelectionKey             string `json:"selectionKey,omitempty"`
	ProxySourceIP            string `json:"proxySourceIp,omitempty"`
	ProxySourcePort          int    `json:"proxySourcePort,omitempty"`
	ProxyDestIP              string `json:"proxyDestIp,omitempty"`
	ProxyDestPort            int    `json:"proxyDestPort,omitempty"`
	ProxyProtocolExitReceive bool   `json:"proxyProtocolExitReceive,omitempty"`
	ProxyProtocolExitSend    bool   `json:"proxyProtocolExitSend,omitempty"`
	ProxyProtocolVersion     int    `json:"proxyProtocolVersion,omitempty"`
}

type protocolPolicy = protocolguard.Policy

type envelope struct {
	V   int    `json:"v"`
	IV  string `json:"iv"`
	CT  string `json:"ct"`
	MAC string `json:"mac"`
	TS  int64  `json:"ts"`
}

type fxpHandshake struct {
	V        int   `json:"v"`
	TS       int64 `json:"ts"`
	TunnelID int   `json:"tunnelId"`
}

type secureConn struct {
	conn net.Conn
	// V3 logical streams are already protected by the physical session AEAD.
	// Their record framing preserves the existing business EOF/UDP semantics.
	logicalFrames bool
	maxReadFrame  uint32
	lenWriteAEAD  cipher.AEAD
	dataWriteAEAD cipher.AEAD
	lenReadAEAD   cipher.AEAD
	dataReadAEAD  cipher.AEAD
	lengthAD      []byte
	payloadAD     []byte
	writeDir      uint32
	readDir       uint32
	writeCounter  uint64
	readCounter   uint64
	// A secure connection can be written by the data and control goroutines
	// concurrently. Keep complete encrypted frames serialized so their length
	// and payload records cannot interleave on the underlying stream.
	writeMu sync.Mutex
}

type replayCache struct {
	ttl    time.Duration
	max    int
	mu     sync.Mutex
	seen   map[string]time.Time
	expiry replayExpiryHeap
}

type replayExpiry struct {
	key       string
	expiresAt time.Time
}

type replayExpiryHeap []replayExpiry

func (h replayExpiryHeap) Len() int           { return len(h) }
func (h replayExpiryHeap) Less(i, j int) bool { return h[i].expiresAt.Before(h[j].expiresAt) }
func (h replayExpiryHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *replayExpiryHeap) Push(value any)    { *h = append(*h, value.(replayExpiry)) }
func (h *replayExpiryHeap) Pop() any {
	old := *h
	last := len(old) - 1
	value := old[last]
	old[last] = replayExpiry{}
	*h = old[:last]
	return value
}

const (
	fxpHandshakeVersion = 2
	fxpSaltSize         = 32
	fxpMaxFrame         = 16 * 1024 * 1024
	fxpEntryToExit      = uint32(1)
	fxpExitToEntry      = uint32(2)
	fxpHandshakeWindow  = 5 * time.Minute
	fxpHandshakeTimeout = 10 * time.Second
	fxpHelloTimeout     = 10 * time.Second
	fxpTCPKeepAlive     = 30 * time.Second
	fxpHalfCloseLinger  = 30 * time.Second
	fxpUDPIdleTimeout   = 5 * time.Minute
	fxpMasterContext    = "forwardx-fxp-v2 master"
	fxpRuntimeVersion   = "2.2.127"
	fxpFallbackRetry    = 5 * time.Second
	fxpFallbackRetryMax = time.Minute
	fxpFallbackDial     = 3 * time.Second
	fxpShutdownDrain    = 5 * time.Second

	// Exit and relay ports are reachable by other nodes and must remain bounded
	// even when user-facing access limits are disabled. The active limits are
	// intentionally well above the standard plan limits; the lower pending
	// limits only cover the short handshake/hello phase.
	fxpListenerMaxConnections        = 8192
	fxpListenerMaxPendingConnections = 512
	fxpListenerMaxPendingPerIP       = 256
)

var (
	fxpSessionInfo = []byte("forwardx-fxp-v2 session")
	fxpLengthAD    = []byte("forwardx-fxp-v2 length")
	fxpPayloadAD   = []byte("forwardx-fxp-v2 payload")
	fxpReplaySeen  = newReplayCache(fxpHandshakeWindow, 100000)
)

type connGate struct {
	maxConnections int64
	maxPerIP       int
	active         int64
	mu             sync.Mutex
	ips            map[string]int
}

type listenerConnGates struct {
	pending *connGate
	active  *connGate
}

type exitEndpointSelector struct {
	paths       []*udpPathHealth
	udpCarrier  bool
	streamPorts udpStreamPorts

	endpoints  []exitEndpoint
	healthy    []bool
	retryAfter []time.Time
	probeDelay []time.Duration
	probing    bool
	latency    []time.Duration
	latencyN   []uint32
	latencyAt  []time.Time
	selectN    uint64
	setupLogs  uint64
	strategy   string
	next       int
	mu         sync.Mutex
}

func newConnGate(maxConnections, maxIPs int) *connGate {
	return &connGate{
		maxConnections: int64(maxConnections),
		maxPerIP:       maxIPs,
		ips:            make(map[string]int),
	}
}

func newListenerConnGates(cfg config) *listenerConnGates {
	maxConnections := cfg.MaxConnections
	if maxConnections <= 0 || maxConnections > fxpListenerMaxConnections {
		maxConnections = fxpListenerMaxConnections
	}
	// Exit and relay listeners see the entry/previous-hop node address rather
	// than the end user's address. The user-facing per-IP limit is enforced at
	// the entry; applying it here would cap an entire node as one user. Keep the
	// listener-level protection global instead of tracking the upstream address
	// as a per-user address. In a multi-hop route all clients can legitimately
	// arrive from the same entry Agent IP.
	maxPerIP := 0
	pendingConnections := minInt(maxConnections, fxpListenerMaxPendingConnections)
	pendingPerIP := minInt(pendingConnections, fxpListenerMaxPendingPerIP)
	return &listenerConnGates{
		pending: newConnGate(pendingConnections, pendingPerIP),
		active:  newConnGate(maxConnections, maxPerIP),
	}
}

func newExitEndpointSelector(exits []exitEndpoint, fallback exitEndpoint, strategy string) *exitEndpointSelector {
	endpoints := make([]exitEndpoint, 0, len(exits)+1)
	seen := map[string]bool{}
	add := func(endpoint exitEndpoint) {
		endpoint.Host = strings.TrimSpace(endpoint.Host)
		if endpoint.UDPPort <= 0 {
			endpoint.UDPPort = endpoint.Port
		}
		if endpoint.Key == "" {
			endpoint.Key = fallback.Key
		}
		if endpoint.Host == "" || endpoint.Port <= 0 || endpoint.Port > 65535 || endpoint.UDPPort <= 0 || endpoint.UDPPort > 65535 {
			return
		}
		key := endpoint.Host + ":" + strconv.Itoa(endpoint.Port) + ":" + strconv.Itoa(endpoint.UDPPort) + ":" + endpoint.Key
		if seen[key] {
			return
		}
		seen[key] = true
		endpoints = append(endpoints, endpoint)
	}
	add(fallback)
	for _, endpoint := range exits {
		add(endpoint)
	}
	healthy := make([]bool, len(endpoints))
	retryAfter := make([]time.Time, len(endpoints))
	for i := range healthy {
		healthy[i] = true
	}
	return &exitEndpointSelector{
		endpoints:  endpoints,
		healthy:    healthy,
		retryAfter: retryAfter,
		probeDelay: make([]time.Duration, len(endpoints)),
		latency:    make([]time.Duration, len(endpoints)),
		latencyN:   make([]uint32, len(endpoints)),
		latencyAt:  make([]time.Time, len(endpoints)),
		strategy:   normalizeExitStrategy(strategy),
	}
}

func (s *exitEndpointSelector) count() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.endpoints)
}

func (s *exitEndpointSelector) pick(excluded map[int]bool, selectionKeys ...string) (exitEndpoint, int, bool) {
	return s.pickEndpoint(excluded, false, selectionKeys...)
}

func (s *exitEndpointSelector) pickEndpoint(excluded map[int]bool, healthyOnly bool, selectionKeys ...string) (exitEndpoint, int, bool) {
	if s == nil {
		return exitEndpoint{}, -1, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.endpoints) == 0 {
		return exitEndpoint{}, -1, false
	}
	now := time.Now()
	usePaths := s.udpCarrier || len(selectionKeys) > 1 && selectionKeys[1] == "udp"
	// Older peers ignore path probes. If no path answers, retain normal
	// endpoint selection and recovery instead of disabling the tunnel.
	hasLivePath := false
	if usePaths {
		for i, p := range s.paths {
			if !excluded[i] && !p.down.Load() {
				hasLivePath = true
				break
			}
		}
	}
	eligible := func(index int) bool {
		if hasLivePath && s.paths[index].down.Load() {
			return false
		}
		if healthyOnly {
			return s.healthy[index]
		}
		return s.healthy[index] || s.retryAfter[index].IsZero() || !now.Before(s.retryAfter[index])
	}
	if s.strategy == "fallback" {
		for i := range s.endpoints {
			if excluded != nil && excluded[i] {
				continue
			}
			if eligible(i) {
				return s.endpoints[i], i, true
			}
		}
		if !healthyOnly {
			for i := range s.endpoints {
				if excluded == nil || !excluded[i] {
					return s.endpoints[i], i, true
				}
			}
		}
		return exitEndpoint{}, -1, false
	}
	candidates := make([]int, 0, len(s.endpoints))
	for i := range s.endpoints {
		if excluded != nil && excluded[i] {
			continue
		}
		if eligible(i) {
			candidates = append(candidates, i)
		}
	}
	if len(candidates) == 0 && !healthyOnly {
		for i := range s.endpoints {
			if excluded != nil && excluded[i] {
				continue
			}
			candidates = append(candidates, i)
		}
	}
	if len(candidates) == 0 {
		return exitEndpoint{}, -1, false
	}
	if s.strategy == "random" {
		if value, err := randomUint64(); err == nil {
			index := candidates[int(value%uint64(len(candidates)))]
			return s.endpoints[index], index, true
		}
	}
	if s.strategy == "latency" {
		// Warm up every endpoint, then periodically sample the stalest endpoint
		// so route-quality changes can correct the EWMA without probing every flow.
		s.selectN++
		unmeasured := make([]int, 0, len(candidates))
		best, bestLatency := -1, time.Duration(1<<63-1)
		stalest, stalestAt := -1, now
		for _, index := range candidates {
			if s.latencyN[index] == 0 {
				unmeasured = append(unmeasured, index)
				continue
			}
			if stalest < 0 || s.latencyAt[index].Before(stalestAt) {
				stalest, stalestAt = index, s.latencyAt[index]
			}
			if s.latency[index] < bestLatency {
				best, bestLatency = index, s.latency[index]
			}
		}
		if len(unmeasured) > 0 {
			index := unmeasured[s.next%len(unmeasured)]
			s.next = (s.next + 1) % 1000000
			return s.endpoints[index], index, true
		}
		if stalest >= 0 && s.selectN%32 == 0 {
			return s.endpoints[stalest], stalest, true
		}
		if best >= 0 {
			return s.endpoints[best], best, true
		}
	}
	if s.strategy == "ip_hash" {
		selectionKey := ""
		if len(selectionKeys) > 0 {
			selectionKey = strings.TrimSpace(selectionKeys[0])
		}
		if selectionKey != "" {
			hash := fnv.New64a()
			_, _ = hash.Write([]byte(selectionKey))
			index := candidates[int(hash.Sum64()%uint64(len(candidates)))]
			return s.endpoints[index], index, true
		}
	}
	index := candidates[s.next%len(candidates)]
	s.next = (s.next + 1) % 1000000
	return s.endpoints[index], index, true
}

func (s *exitEndpointSelector) pickBusinessEndpoint(excluded map[int]bool, key string, probe func(exitEndpoint) error) (exitEndpoint, int, bool) {
	if s.strategy == "fallback" || s.strategy == "latency" {
		if endpoint, index, ok := s.pickEndpoint(excluded, true, key); ok {
			s.probeFailedEndpoint(index, probe)
			return endpoint, index, true
		}
	}
	// If every candidate has failed, keep the normal recovery path so a new
	// connection can use the first reachable exit.
	return s.pick(excluded, key)
}

func (s *exitEndpointSelector) probeFailedEndpoint(selected int, probe func(exitEndpoint) error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.probing || probe == nil {
		return
	}
	now := time.Now()
	for i, endpoint := range s.endpoints {
		if s.strategy == "fallback" && i >= selected {
			break
		}
		if s.healthy[i] || now.Before(s.retryAfter[i]) {
			continue
		}
		s.probing = true
		retryAfter := s.retryAfter[i]
		go func() {
			started := time.Now()
			err := probe(endpoint)
			s.mu.Lock()
			defer s.mu.Unlock()
			s.probing = false
			// A newer business result takes precedence over this probe.
			if s.healthy[i] || !s.retryAfter[i].Equal(retryAfter) {
				return
			}
			if err == nil {
				s.markHealthyLocked(i, time.Since(started))
				return
			}
			s.probeDelay[i] = min(max(s.probeDelay[i]*2, fxpFallbackRetry), fxpFallbackRetryMax)
			s.retryAfter[i] = time.Now().Add(s.probeDelay[i])
		}()
		return
	}
}

func (s *exitEndpointSelector) markFailure(index int, err error) {
	if s == nil || index < 0 {
		return
	}
	s.mu.Lock()
	if index >= len(s.endpoints) {
		s.mu.Unlock()
		return
	}
	endpoint := s.endpoints[index]
	wasHealthy := s.healthy[index]
	s.healthy[index] = false
	s.retryAfter[index] = time.Now().Add(max(s.probeDelay[index], fxpFallbackRetry))
	s.mu.Unlock()
	if wasHealthy {
		log.Printf("exit endpoint unhealthy index=%d endpoint=%s:%d reason=%v", index, endpoint.Host, endpoint.Port, err)
	}
}

func (s *exitEndpointSelector) markHealthy(index int, setupLatency ...time.Duration) {
	if s == nil || index < 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if index >= len(s.endpoints) {
		return
	}
	s.markHealthyLocked(index, setupLatency...)
}

func (s *exitEndpointSelector) markHealthyLocked(index int, setupLatency ...time.Duration) {
	endpoint := s.endpoints[index]
	wasHealthy := s.healthy[index]
	s.healthy[index] = true
	s.retryAfter[index] = time.Time{}
	s.probeDelay[index] = 0
	if len(setupLatency) > 0 && setupLatency[0] > 0 {
		if s.latencyN[index] == 0 {
			s.latency[index] = setupLatency[0]
		} else {
			s.latency[index] = (s.latency[index]*4 + setupLatency[0]) / 5
		}
		if s.latencyN[index] < 64 {
			s.latencyN[index]++
		}
		s.latencyAt[index] = time.Now()
	}
	if !wasHealthy {
		log.Printf("exit endpoint recovered index=%d endpoint=%s:%d", index, endpoint.Host, endpoint.Port)
	}
}

// dialSelectedSecureTCP picks a healthy exit endpoint and opens a business
// connection to it.
//
// Selection stays outside the pool so the returned endpoint is exact, including
// endpoints on different hosts that happen to use the same port.
func dialSelectedSecureTCP(selector *exitEndpointSelector, cfg config, selectionKey string) (net.Conn, *secureConn, exitEndpoint, error) {
	if selector == nil || selector.count() == 0 {
		return nil, nil, exitEndpoint{}, errors.New("no exit endpoints")
	}
	return dialSelectedEndpointLoop(selector, cfg, selectionKey)
}

func dialSelectedEndpointLoop(selector *exitEndpointSelector, cfg config, selectionKey string) (net.Conn, *secureConn, exitEndpoint, error) {
	return dialSelectedSetup(selector, cfg, selectionKey, nil, dialSecureTCP)
}

// Only setup may be retried. No payload has been consumed from the client yet;
// once this returns, an I/O failure MUST terminate the stream, not replay bytes
// into a new target connection. Active-stream resumption needs end-to-end ACKs.
func dialSelectedSecureHello(selector *exitEndpointSelector, cfg config, selectionKey string, hello []byte) (net.Conn, *secureConn, exitEndpoint, error) {
	return dialSelectedSetup(selector, cfg, selectionKey, func(sec *secureConn) error { return writeSecureHello(sec, hello) }, dialSecureTCP)
}

func dialSelectedSetup(selector *exitEndpointSelector, cfg config, selectionKey string, setup func(*secureConn) error,
	dial func(string, int, config, *exitEndpointSelector, string) (net.Conn, *secureConn, error)) (net.Conn, *secureConn, exitEndpoint, error) {
	attempted := map[int]bool{}
	var lastErr error
	// Verify the real transport and key, without sending a business hello.
	probe := func(endpoint exitEndpoint) error {
		probeCfg := cfg
		if endpoint.Key != "" {
			probeCfg.Key = endpoint.Key
		}
		conn, _, err := dial(endpoint.Host, endpoint.Port, probeCfg, nil, "")
		if err == nil {
			_ = conn.Close()
		}
		return err
	}
	for len(attempted) < selector.count() {
		endpoint, index, ok := selector.pickBusinessEndpoint(attempted, selectionKey, probe)
		if !ok {
			break
		}
		attempted[index] = true
		dialCfg := cfg
		if endpoint.Key != "" {
			dialCfg.Key = endpoint.Key
		}
		// nil selector: this loop owns the endpoint choice, so the pool must not
		// run a second selection pass on top of it.
		started := time.Now()
		conn, sec, err := dial(endpoint.Host, endpoint.Port, dialCfg, nil, "")
		if err == nil && setup != nil {
			err = setup(sec)
			if err != nil {
				_ = conn.Close()
			}
		}
		if err == nil {
			setupLatency := time.Since(started)
			selector.markHealthy(index, setupLatency)
			selector.mu.Lock()
			selector.setupLogs++
			shouldLog := selector.setupLogs <= 3 || selector.setupLogs%64 == 0
			selector.mu.Unlock()
			if shouldLog {
				log.Printf("exit endpoint setup index=%d endpoint=%s:%d setupMs=%d", index, endpoint.Host, endpoint.Port, setupLatency.Milliseconds())
			}
			return conn, sec, endpoint, nil
		}
		lastErr = err
		if v3MuxEnabled(cfg) && !v3EndpointFailureIsRetryable(err) {
			return nil, nil, exitEndpoint{}, err
		}
		selector.markFailure(index, err)
	}
	if lastErr == nil {
		lastErr = errors.New("no exit endpoint available")
	}
	return nil, nil, exitEndpoint{}, lastErr
}

func endpointSelectionSource(address string) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(address))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(address)
}

func formatEndpointList(selector *exitEndpointSelector) string {
	if selector == nil {
		return ""
	}
	selector.mu.Lock()
	defer selector.mu.Unlock()
	parts := make([]string, 0, len(selector.endpoints))
	for _, endpoint := range selector.endpoints {
		part := endpoint.Host + ":" + strconv.Itoa(endpoint.Port)
		if endpoint.UDPPort != endpoint.Port {
			part += "/udp:" + strconv.Itoa(endpoint.UDPPort)
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, ",")
}

func udpListenPort(cfg config) int {
	if cfg.UDPListenPort > 0 {
		return cfg.UDPListenPort
	}
	return cfg.ListenPort
}

func listenAddress(host string, port int) string {
	return net.JoinHostPort(strings.TrimSpace(host), strconv.Itoa(port))
}

func (g *connGate) acquire(remoteAddr net.Addr) (func(), bool, string) {
	ip := remoteIP(remoteAddr)
	trackIP := g.maxPerIP > 0 && ip != ""
	g.mu.Lock()
	if g.maxConnections > 0 && g.active >= g.maxConnections {
		g.mu.Unlock()
		return func() {}, false, "maxConnections"
	}
	if trackIP && g.ips[ip] >= g.maxPerIP {
		g.mu.Unlock()
		return func() {}, false, "maxIPs"
	}
	g.active++
	if trackIP {
		g.ips[ip]++
	}
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			if g.active > 0 {
				g.active--
			}
			if trackIP {
				if g.ips[ip] <= 1 {
					delete(g.ips, ip)
				} else {
					g.ips[ip]--
				}
			}
			g.mu.Unlock()
		})
	}, true, ""
}

func (g *connGate) stats() (int64, int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active, len(g.ips)
}

func (g *connGate) statsFor(remoteAddr net.Addr) (int64, int, int) {
	ip := remoteIP(remoteAddr)
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active, len(g.ips), g.ips[ip]
}

func (g *listenerConnGates) acquire(remoteAddr net.Addr) (func(), func(), bool, string) {
	releasePending, ok, reason := g.pending.acquire(remoteAddr)
	if !ok {
		return func() {}, func() {}, false, "pending/" + reason
	}
	releaseActive, ok, reason := g.active.acquire(remoteAddr)
	if !ok {
		releasePending()
		return func() {}, func() {}, false, "active/" + reason
	}
	return releasePending, func() {
		releasePending()
		releaseActive()
	}, true, ""
}

func logListenerConnGateRejection(role string, cfg config, remoteAddr net.Addr, gates *listenerConnGates, reason string) {
	pending, pendingIPs, pendingForIP := gates.pending.statsFor(remoteAddr)
	active, activeIPs, activeForIP := gates.active.statsFor(remoteAddr)
	log.Printf("%s tcp rejected by connection gate tunnel=%d client=%s reason=%s pending=%d/%d pendingIPs=%d pendingForIP=%d/%d active=%d/%d activeIPs=%d activeForIP=%d/%d", role, cfg.TunnelID, remoteAddr, reason, pending, gates.pending.maxConnections, pendingIPs, pendingForIP, gates.pending.maxPerIP, active, gates.active.maxConnections, activeIPs, activeForIP, gates.active.maxPerIP)
}

func main() {
	defer v3Outbound.Close()
	configureFXPLogging()
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	configPath := flag.String("config", "", "config file")
	flag.Parse()
	if *configPath == "" {
		log.Fatal("missing -config")
	}
	cfg, err := readConfig(*configPath)
	if err != nil {
		log.Fatalf("read config: %v", err)
	}
	if err := validateConfig(cfg); err != nil {
		log.Fatalf("invalid config: %v", err)
	}
	log.Printf(
		"forwardx-fxp runtime version=%s role=%s tunnel=%d rule=%d listen=:%d udpListen=:%d protocol=%s exit=%s:%d udpExit=%d relayNext=%s:%d udpRelayNext=%d target=%s:%d proxyReceive=%v proxySend=%v proxyExitReceive=%v proxyExitSend=%v limits=maxConnections:%d,maxIPs:%d,limitIn:%d,limitOut:%d",
		fxpRuntimeVersion,
		cfg.Role,
		cfg.TunnelID,
		cfg.RuleID,
		cfg.ListenPort,
		cfg.UDPListenPort,
		cfg.Protocol,
		cfg.ExitHost,
		cfg.ExitPort,
		cfg.UDPExitPort,
		cfg.RelayExitHost,
		cfg.RelayExitPort,
		cfg.UDPRelayExitPort,
		cfg.TargetIP,
		cfg.TargetPort,
		cfg.ProxyProtocolReceive,
		cfg.ProxyProtocolSend,
		cfg.ProxyProtocolExitReceive,
		cfg.ProxyProtocolExitSend,
		cfg.MaxConnections,
		cfg.MaxIPs,
		cfg.LimitIn,
		cfg.LimitOut,
	)
	if cfg.TransportVersion == "v3" {
		log.Printf("fxp V3 transport=%s role=%s tunnel=%d auth=forwardx-aead mux=%v maxStreamsPerSession=128 maxPhysicalSessions=%d maxBusinessConnections=%d", cfg.V3Transport, cfg.Role, cfg.TunnelID, v3MuxEnabled(cfg), v3PoolSessionLimit, fxpListenerMaxConnections)
	}
	if cfg.TransportVersion == "v2udp" {
		log.Printf("fxp V2 UDP optimized transport role=%s tunnel=%d mode=direct-fxp-udp fec=adaptive-rs sources=%d harq=true auth=aes-gcm wireguard=false", cfg.Role, cfg.TunnelID, fecK)
	}
	ctx := shutdownContext()
	if cfg.ControlSocket != "" && !strings.EqualFold(cfg.Role, "reverse-entry-group") && !strings.EqualFold(cfg.Role, "reverse-exit") && (cfg.Role == "entry-group" || cfg.Role == "exit") {
		err = runControlledFXP(ctx.done, cfg)
		if err != nil && !errors.Is(err, net.ErrClosed) {
			log.Fatal(err)
		}
		return
	}
	switch strings.ToLower(cfg.Role) {
	case "entry":
		err = runEntry(ctx.done, cfg)
	case "entry-group":
		err = runEntryGroup(ctx.done, cfg)
	case "reverse-entry-group":
		err = runReverseEntryGroup(ctx.done, cfg)
	case "exit":
		err = runExit(ctx.done, cfg)
	case "reverse-exit":
		err = runReverseExit(ctx.done, cfg)
	case "relay":
		err = runRelay(ctx.done, cfg)
	default:
		err = fmt.Errorf("unknown role %q", cfg.Role)
	}
	if err != nil && !errors.Is(err, net.ErrClosed) {
		log.Fatal(err)
	}
}

type signalContext struct {
	done <-chan struct{}
}

func shutdownContext() signalContext {
	done := make(chan struct{})
	ch := make(chan os.Signal, 2)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-ch
		close(done)
	}()
	return signalContext{done: done}
}

func waitForFXPSessionDrain(role string, cfg config, sessions *sync.WaitGroup) {
	if sessions == nil {
		return
	}
	if waitForWaitGroup(sessions, fxpShutdownDrain) {
		log.Printf("%s tcp sessions drained tunnel=%d rule=%d", role, cfg.TunnelID, cfg.RuleID)
		return
	}
	log.Printf("%s tcp session drain timeout tunnel=%d rule=%d timeout=%s", role, cfg.TunnelID, cfg.RuleID, fxpShutdownDrain)
}

func waitForWaitGroup(group *sync.WaitGroup, timeout time.Duration) bool {
	drained := make(chan struct{})
	go func() {
		group.Wait()
		close(drained)
	}()
	select {
	case <-drained:
		return true
	case <-time.After(timeout):
		return false
	}
}

func normalizeProtocol(protocol string) string {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "udp":
		return "udp"
	case "both", "tcp+udp":
		return "both"
	default:
		return "tcp"
	}
}

func protocolHas(cfg config, network string) bool {
	return cfg.Protocol == "both" || cfg.Protocol == network
}

func dialTCP(host string, port int, timeout time.Duration) (net.Conn, error) {
	d := net.Dialer{Timeout: timeout, KeepAlive: fxpTCPKeepAlive}
	conn, err := d.Dial("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return nil, err
	}
	enableTCPKeepAlive(conn)
	return conn, nil
}

func secureDialTimeout(cfg config) time.Duration {
	// The panel includes the primary endpoint in Exits even when no extra
	// endpoint is configured. Treat a duplicate primary entry as a single
	// endpoint so ordinary routes retain the normal dial grace period.
	fallback := exitEndpoint{
		Host:    cfg.ExitHost,
		Port:    cfg.ExitPort,
		UDPPort: cfg.UDPExitPort,
		Key:     cfg.Key,
	}
	if strings.EqualFold(strings.TrimSpace(cfg.Role), "relay") {
		fallback = exitEndpoint{
			Host:    cfg.RelayExitHost,
			Port:    cfg.RelayExitPort,
			UDPPort: cfg.UDPRelayExitPort,
			Key:     cfg.RelayKey,
		}
	}
	selector := newExitEndpointSelector(cfg.Exits, fallback, cfg.ExitStrategy)
	if selector.count() > 1 {
		return fxpFallbackDial
	}
	return 10 * time.Second
}

func dialSecureTCP(host string, port int, cfg config, selector *exitEndpointSelector, selectionKey string) (net.Conn, *secureConn, error) {
	if v3MuxEnabled(cfg) {
		return v3Outbound.open(host, port, cfg, selector, selectionKey)
	}
	if cfg.TransportVersion == "v3" {
		return dialV3SingleStream(host, port, cfg)
	}
	return dialPhysicalSecureTCP(host, port, cfg)
}

// dialV3SingleStream opens one V3 physical connection dedicated to a single
// business session. It uses the same inner handshake and record layer as the
// multiplexed path, just without the stream multiplexer.
func dialV3SingleStream(host string, port int, cfg config) (net.Conn, *secureConn, error) {
	conn, err := dialV3Physical(host, port, cfg)
	if err != nil {
		return nil, nil, err
	}
	if err := setFXPConnDeadline(conn, fxpHandshakeTimeout); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	inner, err := v3.InnerClient(conn, cfg.Key)
	if err != nil {
		return nil, nil, err
	}
	if err := clearFXPConnDeadline(conn); err != nil {
		_ = inner.Close()
		return nil, nil, err
	}
	return inner, &secureConn{conn: inner, logicalFrames: true}, nil
}

func dialPhysicalSecureTCP(host string, port int, cfg config) (net.Conn, *secureConn, error) {
	conn, err := dialTCP(host, port, secureDialTimeout(cfg))
	if err != nil {
		return nil, nil, err
	}
	sec, err := newClientSecureConn(conn, cfg)
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	return conn, sec, nil
}

func enableTCPKeepAlive(conn net.Conn) {
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		return
	}
	_ = tcp.SetNoDelay(true)
	_ = tcp.SetKeepAlive(true)
	_ = tcp.SetKeepAlivePeriod(fxpTCPKeepAlive)
}

func closeWriteConn(conn net.Conn) {
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.CloseWrite()
	}
}

type entryServer struct {
	serve func() error
	close func() error
}

type entryRuntime struct {
	cfg       config
	servers   []entryServer
	sessionWG sync.WaitGroup
	stopPaths func()
	clients   *sync.Map // TCP sessions shared across edits of this rule
	closeOnce sync.Once
	closed    atomic.Bool
}

func prepareEntryRuntime(cfg config) (*entryRuntime, error) {
	return prepareEntryRuntimeWithReversePool(cfg, nil)
}

// prepareEntryRuntimeWithReversePool shares the normal listener setup with
// reverse entries. A reverse entry never dials the private host directly. It
// takes an authenticated peer from the control connection pool instead.
func prepareEntryRuntimeWithReversePool(cfg config, reversePool *reversePeerPool) (*entryRuntime, error) {
	runtime := &entryRuntime{cfg: cfg, servers: make([]entryServer, 0, 2), clients: &sync.Map{}}
	gate := newConnGate(cfg.MaxConnections, cfg.MaxIPs)
	selector := newExitEndpointSelector(cfg.Exits, exitEndpoint{Host: cfg.ExitHost, Port: cfg.ExitPort, UDPPort: cfg.UDPExitPort, Key: cfg.Key}, cfg.ExitStrategy)
	inLimiter := newLimiter(cfg.LimitIn)
	outLimiter := newLimiter(cfg.LimitOut)
	if selector.count() > 1 {
		log.Printf("entry exit selector exits=%s strategy=%s", formatEndpointList(selector), normalizeExitStrategy(cfg.ExitStrategy))
	}
	if protocolHas(cfg, "tcp") {
		ln, err := listenTCP(cfg.ListenHost, cfg.ListenPort, cfg.TCPFastOpen)
		if err != nil {
			return nil, fmt.Errorf("entry tcp listen :%d: %w", cfg.ListenPort, err)
		}
		runtime.servers = append(runtime.servers, entryServer{
			serve: func() error {
				if reversePool != nil {
					return acceptReverseEntryTCP(ln, cfg, reversePool, gate, inLimiter, outLimiter, &runtime.sessionWG)
				}
				return acceptEntryTCP(ln, cfg, gate, selector, inLimiter, outLimiter, runtime)
			},
			close: ln.Close,
		})
	}
	if protocolHas(cfg, "udp") {
		port := udpListenPort(cfg)
		addr, err := net.ResolveUDPAddr("udp", listenAddress(cfg.ListenHost, port))
		if err != nil {
			runtime.close()
			return nil, err
		}
		udpConn, err := net.ListenUDP("udp", addr)
		if err != nil {
			runtime.close()
			return nil, fmt.Errorf("entry udp listen :%d: %w", port, err)
		}
		tuneUDPConn(udpConn, "entry", fxpUDPListenBufferBytes)
		if cfg.TransportVersion == "v2udp" {
			tuneOptimizedUDPConn(udpConn, 4<<20)
		}
		runtime.servers = append(runtime.servers, entryServer{
			serve: func() error {
				if reversePool != nil {
					return serveReverseEntryUDP(udpConn, cfg, reversePool, inLimiter, outLimiter)
				}
				return serveEntryUDPDirect(udpConn, cfg, selector, inLimiter, outLimiter)
			},
			close: udpConn.Close,
		})
	}
	if reversePool == nil {
		runtime.stopPaths = selector.watchUDPPaths(cfg)
	}
	return runtime, nil
}

func (runtime *entryRuntime) close() {
	if runtime == nil {
		return
	}
	runtime.closeOnce.Do(func() {
		runtime.closed.Store(true)
		if runtime.stopPaths != nil {
			runtime.stopPaths()
		}
		for _, server := range runtime.servers {
			_ = server.close()
		}
	})
}

func (runtime *entryRuntime) serve(done <-chan struct{}) error {
	if runtime == nil {
		return errors.New("entry runtime is nil")
	}
	select {
	case <-done:
		runtime.close()
		return nil
	default:
	}
	cfg := runtime.cfg
	for _, protocol := range []string{"tcp", "udp"} {
		if protocolHas(cfg, protocol) {
			port := cfg.ListenPort
			if protocol == "udp" {
				port = udpListenPort(cfg)
			}
			log.Printf("entry %s listening on :%d tunnel=%d rule=%d", protocol, port, cfg.TunnelID, cfg.RuleID)
		}
	}

	runtimeDone := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			close(runtimeDone)
			runtime.close()
		})
	}
	go func() {
		select {
		case <-done:
			stop()
		case <-runtimeDone:
		}
	}()

	errCh := make(chan error, len(runtime.servers))
	var serverWG sync.WaitGroup
	for _, server := range runtime.servers {
		server := server
		serverWG.Add(1)
		go func() {
			defer serverWG.Done()
			errCh <- server.serve()
			stop()
		}()
	}
	serverWG.Wait()
	stop()
	waitForFXPSessionDrain("entry", cfg, &runtime.sessionWG)
	close(errCh)
	for err := range errCh {
		if err != nil && !errors.Is(err, net.ErrClosed) {
			return err
		}
	}
	return nil
}

func runEntry(done <-chan struct{}, cfg config) error {
	runtime, err := prepareEntryRuntime(cfg)
	if err != nil {
		return err
	}
	return runtime.serve(done)
}

func runEntryGroup(done <-chan struct{}, cfg config) error {
	runtimes := make([]*entryRuntime, 0, len(cfg.Entries))
	closeRuntimes := func() {
		for _, runtime := range runtimes {
			runtime.close()
		}
	}
	for index, entry := range cfg.Entries {
		select {
		case <-done:
			closeRuntimes()
			return nil
		default:
		}
		runtime, err := prepareEntryRuntime(entry)
		if err != nil {
			closeRuntimes()
			return fmt.Errorf("entry-group entry %d rule=%d listen=%d: %w", index, entry.RuleID, entry.ListenPort, err)
		}
		runtimes = append(runtimes, runtime)
	}

	groupDone := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() { close(groupDone) })
	}
	go func() {
		select {
		case <-done:
			stop()
		case <-groupDone:
		}
	}()

	type entryResult struct {
		index int
		err   error
	}
	results := make(chan entryResult, len(runtimes))
	for i, runtime := range runtimes {
		i, runtime := i, runtime
		go func() {
			err := runtime.serve(groupDone)
			if err == nil {
				select {
				case <-groupDone:
				default:
					err = errors.New("entry runtime stopped unexpectedly")
				}
			}
			stop()
			results <- entryResult{index: i, err: err}
		}()
	}

	var firstErr error
	for range runtimes {
		result := <-results
		if result.err != nil && firstErr == nil {
			entry := cfg.Entries[result.index]
			firstErr = fmt.Errorf("entry-group entry %d rule=%d listen=%d: %w", result.index, entry.RuleID, entry.ListenPort, result.err)
		}
	}
	return firstErr
}

// reversePeer is one short-lived business channel created by the private
// Agent. Keeping one peer per business stream avoids multiplexing state
// corruption and lets the private Agent reconnect after every completed flow.
type reversePeer struct {
	conn net.Conn
	sec  *secureConn
}

func (p *reversePeer) close() {
	if p == nil {
		return
	}
	if p.sec != nil && p.sec.conn != nil {
		_ = p.sec.conn.Close()
	}
	if p.conn != nil {
		_ = p.conn.Close()
	}
}

// The exit keeps a registered stream open until an actual client arrives.
// Watch for a disconnected exit while the peer is idle. Replay the first
// byte to the normal frame decoder when the peer has been assigned.
type reversePendingConn struct {
	net.Conn
	ready chan struct{}
	first [1]byte
	n     int
	err   error
}

func (c *reversePendingConn) Read(b []byte) (int, error) {
	if c.ready != nil {
		<-c.ready
		if len(b) == 0 {
			return 0, nil
		}
		c.ready = nil
		return copy(b, c.first[:c.n]), c.err
	}
	return c.Conn.Read(b)
}

type reversePeerPool struct {
	done     chan struct{}
	mu       sync.Mutex
	changed  chan struct{}
	capacity int
	peers    map[*reversePeer]struct{}
}

func newReversePeerPool(capacity int) *reversePeerPool {
	if capacity <= 0 {
		capacity = 128
	}
	return &reversePeerPool{capacity: capacity, changed: make(chan struct{}), done: make(chan struct{}), peers: make(map[*reversePeer]struct{})}
}

func (p *reversePeerPool) add(peer *reversePeer) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.peers == nil || len(p.peers) >= p.capacity {
		return false
	}
	pending := &reversePendingConn{Conn: peer.sec.conn, ready: make(chan struct{})}
	peer.sec.conn = pending
	p.peers[peer] = struct{}{}
	go func() {
		pending.n, pending.err = pending.Conn.Read(pending.first[:])
		// An exit cannot send business data before it has received a hello.
		p.mu.Lock()
		_, idle := p.peers[peer]
		delete(p.peers, peer)
		p.mu.Unlock()
		close(pending.ready)
		if idle {
			peer.close()
		}
	}()
	close(p.changed)
	p.changed = make(chan struct{})
	return true
}

func (p *reversePeerPool) acquire(done <-chan struct{}) (*reversePeer, error) {
	if p == nil {
		return nil, errors.New("reverse peer pool unavailable")
	}
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for {
		p.mu.Lock()
		for peer := range p.peers {
			delete(p.peers, peer)
			p.mu.Unlock()
			return peer, nil
		}
		changed := p.changed
		p.mu.Unlock()
		select {
		case <-changed:
		case <-p.done:
			return nil, net.ErrClosed
		case <-done:
			return nil, net.ErrClosed
		case <-timeout.C:
			return nil, errors.New("reverse private Agent is not connected")
		}
	}
}

func (p *reversePeerPool) close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	peers := p.peers
	if peers != nil {
		p.peers = nil
		close(p.done)
	}
	p.mu.Unlock()
	for peer := range peers {
		peer.close()
	}
}

func reverseServerSecureConn(conn net.Conn, cfg config) (*secureConn, error) {
	if cfg.TransportVersion == "v3" {
		wrapped, err := wrapV3Server(conn, cfg)
		if err != nil {
			return nil, err
		}
		inner, err := v3.InnerServer(wrapped, cfg.Key)
		if err != nil {
			_ = wrapped.Close()
			return nil, err
		}
		return &secureConn{conn: inner, logicalFrames: true}, nil
	}
	return newExitSecureConn(conn, cfg)
}

func acceptReverseControl(ln net.Listener, cfg config, pool *reversePeerPool) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		enableTCPKeepAlive(conn)
		go func() {
			sec, err := reverseServerSecureConn(conn, cfg)
			if err != nil {
				_ = conn.Close()
				return
			}
			_ = sec.conn.SetReadDeadline(time.Now().Add(fxpHelloTimeout))
			frame, err := readSecureHello(sec)
			_ = sec.conn.SetReadDeadline(time.Time{})
			if err != nil {
				_ = conn.Close()
				return
			}
			var hello helloFrame
			if json.Unmarshal(frame, &hello) != nil || hello.Network != "reverse-register" || hello.TunnelID != cfg.TunnelID {
				_ = conn.Close()
				return
			}
			if !pool.add(&reversePeer{conn: conn, sec: sec}) {
				_ = conn.Close()
			}
		}()
	}
}

func runReverseEntryGroup(done <-chan struct{}, cfg config) error {
	if cfg.ReverseListenPort <= 0 || cfg.Key == "" {
		return errors.New("reverse entry requires reverseListenPort and key")
	}
	pool := newReversePeerPool(maxInt(128, cfg.MaxConnections))
	ln, err := listenTCP(cfg.ListenHost, cfg.ReverseListenPort, cfg.TCPFastOpen)
	if err != nil {
		return fmt.Errorf("reverse control listen :%d: %w", cfg.ReverseListenPort, err)
	}
	defer ln.Close()
	defer pool.close()
	if os.Getenv("FORWARDX_REVERSE_PROBE") == "1" {
		go serveReverseProbes(pool, cfg)
	}
	controlErr := make(chan error, 1)
	go func() { controlErr <- acceptReverseControl(ln, cfg, pool) }()
	runtimes := make([]*entryRuntime, 0, len(cfg.Entries))
	for _, entry := range cfg.Entries {
		runtime, err := prepareEntryRuntimeWithReversePool(entry, pool)
		if err != nil {
			for _, r := range runtimes {
				r.close()
			}
			return err
		}
		runtimes = append(runtimes, runtime)
	}
	groupDone := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			close(groupDone)
			_ = ln.Close()
			pool.close()
			for _, r := range runtimes {
				r.close()
			}
		})
	}
	go func() {
		select {
		case <-done:
			stop()
		case <-groupDone:
		}
	}()
	var wg sync.WaitGroup
	for _, runtime := range runtimes {
		runtime := runtime
		wg.Add(1)
		go func() { defer wg.Done(); _ = runtime.serve(groupDone); stop() }()
	}
	wg.Wait()
	stop()
	select {
	case err := <-controlErr:
		if err != nil && !errors.Is(err, net.ErrClosed) {
			return err
		}
	default:
	}
	return nil
}

func runReverseEntry(done <-chan struct{}, cfg config, pool *reversePeerPool) error {
	if pool == nil {
		return errors.New("reverse entry requires a peer pool")
	}
	runtime, err := prepareEntryRuntimeWithReversePool(cfg, pool)
	if err != nil {
		return err
	}
	return runtime.serve(done)
}

func acceptReverseEntryTCP(ln net.Listener, cfg config, pool *reversePeerPool, gate *connGate, inLimiter, outLimiter *limiter, sessionWG *sync.WaitGroup) error {
	for {
		client, err := ln.Accept()
		if err != nil {
			return err
		}
		enableTCPKeepAlive(client)
		release, ok, _ := gate.acquire(client.RemoteAddr())
		if !ok {
			_ = client.Close()
			continue
		}
		sessionWG.Add(1)
		go func() {
			defer sessionWG.Done()
			defer release()
			if err := handleReverseEntryTCP(client, cfg, pool, inLimiter, outLimiter); err != nil && !isClosedErr(err) {
				log.Printf("reverse entry tcp session error: %v", err)
			}
		}()
	}
}

func handleReverseEntryTCP(client net.Conn, cfg config, pool *reversePeerPool, inLimiter, outLimiter *limiter) error {
	defer client.Close()
	peer, err := pool.acquire(nil)
	if err != nil {
		return err
	}
	defer peer.close()
	info := proxyProtocolInfoFromConn(client)
	helloBytes, _ := json.Marshal(helloFrame{Network: "tcp", TargetIP: cfg.TargetIP, TargetPort: cfg.TargetPort, TunnelID: cfg.TunnelID, RuleID: cfg.RuleID, ProxySourceIP: info.SourceIP, ProxySourcePort: info.SourcePort, ProxyDestIP: info.DestIP, ProxyDestPort: info.DestPort, ProxyProtocolExitReceive: cfg.ProxyProtocolExitReceive, ProxyProtocolExitSend: cfg.ProxyProtocolExitSend, ProxyProtocolVersion: normalizeProxyProtocolVersion(cfg.ProxyProtocolVersion)})
	if err := writeSecureHello(peer.sec, helloBytes); err != nil {
		return err
	}
	counter := &trafficCounter{}
	counter.connections.Store(1)
	return proxyPlainSecureWithPolicy(client, peer.sec, inLimiter, outLimiter, counter, protocolguard.New(protocolPolicy{BlockHTTP: cfg.BlockHTTP, BlockSocks: cfg.BlockSocks, BlockTLS: cfg.BlockTLS}), func(proto string) { reportProtocolBlock(cfg, proto) })
}

// serveReverseEntryUDP keeps one authenticated stream per client address. The
// private Agent turns each secure frame into one UDP datagram at the target and
// frames the target responses back over the same stream. This preserves UDP
// message boundaries and avoids exposing the private host to inbound traffic.
func serveReverseEntryUDP(conn *net.UDPConn, cfg config, pool *reversePeerPool, inLimiter, outLimiter *limiter) error {
	type session struct {
		peer       *reversePeer
		clientAddr *net.UDPAddr
		last       atomic.Int64
		mu         sync.Mutex
		closed     atomic.Bool
	}
	sessions := make(map[string]*session)
	var mu sync.Mutex
	closeSession := func(s *session) {
		if s == nil || !s.closed.CompareAndSwap(false, true) {
			return
		}
		if s.peer != nil {
			s.peer.close()
		}
	}
	defer func() {
		mu.Lock()
		all := make([]*session, 0, len(sessions))
		for key, s := range sessions {
			delete(sessions, key)
			all = append(all, s)
		}
		mu.Unlock()
		for _, s := range all {
			closeSession(s)
		}
	}()
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			now := time.Now()
			mu.Lock()
			for key, s := range sessions {
				if now.Sub(time.Unix(0, s.last.Load())) >= fxpUDPIdleTimeout {
					delete(sessions, key)
					go closeSession(s)
				}
			}
			mu.Unlock()
		}
	}()
	buf := make([]byte, fxpUDPMaxDatagramPayload)
	for {
		n, addr, err := conn.ReadFromUDP(buf)
		if err != nil {
			return err
		}
		if n <= 0 || addr == nil {
			continue
		}
		key := addr.String()
		mu.Lock()
		s := sessions[key]
		if s == nil {
			peerErr := error(nil)
			var peer *reversePeer
			peer, peerErr = pool.acquire(nil)
			if peerErr == nil {
				s = &session{peer: peer, clientAddr: addr}
				s.last.Store(time.Now().UnixNano())
				sessions[key] = s
			}
			if peerErr != nil {
				mu.Unlock()
				continue
			}
			hello, _ := json.Marshal(helloFrame{Network: "udp", TargetIP: cfg.TargetIP, TargetPort: cfg.TargetPort, TunnelID: cfg.TunnelID, RuleID: cfg.RuleID})
			if err := writeSecureHello(peer.sec, hello); err != nil {
				delete(sessions, key)
				mu.Unlock()
				closeSession(s)
				continue
			}
			go func(s *session, key string) {
				reader := &secureFrameReader{conn: s.peer.sec}
				defer reader.release()
				for {
					frame, readErr := reader.readFrame()
					if readErr != nil || len(frame) == 0 {
						break
					}
					s.last.Store(time.Now().UnixNano())
					if outLimiter != nil {
						_ = outLimiter.waitDone(nil, len(frame))
					}
					_, _ = conn.WriteToUDP(frame, s.clientAddr)
				}
				mu.Lock()
				if sessions[key] == s {
					delete(sessions, key)
				}
				mu.Unlock()
				closeSession(s)
			}(s, key)
		}
		s.last.Store(time.Now().UnixNano())
		s.mu.Lock()
		if inLimiter != nil {
			_ = inLimiter.waitDone(nil, n)
		}
		writeErr := s.peer.sec.writeFrame(buf[:n])
		s.mu.Unlock()
		mu.Unlock()
		if writeErr != nil {
			mu.Lock()
			if sessions[key] == s {
				delete(sessions, key)
			}
			mu.Unlock()
			closeSession(s)
		}
	}
}

func runReverseExit(done <-chan struct{}, cfg config) error {
	host := strings.TrimSpace(cfg.ReverseConnectHost)
	port := cfg.ReverseConnectPort
	if port <= 0 {
		port = cfg.ReverseListenPort
	}
	if host == "" || port <= 0 || cfg.Key == "" {
		return errors.New("reverse exit requires reverseConnectHost, reverseConnectPort, and key")
	}
	active := make(chan struct{}, fxpListenerMaxConnections)
	delay := time.Second
	for {
		select {
		case <-done:
			return nil
		default:
		}
		conn, sec, err := dialSecureTCP(host, port, cfg, nil, "")
		if err != nil {
			select {
			case <-done:
				return nil
			case <-time.After(delay):
			}
			if delay < time.Minute {
				delay *= 2
			}
			continue
		}
		register, _ := json.Marshal(helloFrame{Network: "reverse-register", TunnelID: cfg.TunnelID, RuleID: 0})
		if err := writeSecureHello(sec, register); err != nil {
			_ = conn.Close()
			continue
		}
		// Registration completed. Idle time waiting for a client is not a
		// handshake timeout. Closing the runtime must still unblock this read.
		stop := make(chan struct{})
		go func(c net.Conn) {
			select {
			case <-done:
				_ = c.Close()
			case <-stop:
			}
		}(conn)
		frame, err := sec.readFrame()
		if err != nil {
			close(stop)
			_ = conn.Close()
			select {
			case <-done:
				return nil
			case <-time.After(delay):
			}
			if delay < 30*time.Second {
				delay *= 2
			}
			continue
		}
		delay = time.Second
		// Replenish the registration immediately, even if the current
		// business connection or UDP session stays active for hours.
		select {
		case active <- struct{}{}:
			go func() {
				defer func() { <-active; close(stop); _ = conn.Close() }()
				serveReverseExitSession(cfg, sec, frame)
			}()
		case <-done:
			close(stop)
			_ = conn.Close()
			return nil
		}
	}
}

func serveReverseExitSession(cfg config, sec *secureConn, frame []byte) {
	var hello helloFrame
	var err error
	if json.Unmarshal(frame, &hello) == nil && hello.TunnelID == cfg.TunnelID {
		if hello.Network == "reverse-health" && hello.RuleID == 0 {
			_ = sec.conn.SetWriteDeadline(time.Now().Add(4 * time.Second))
			_ = sec.writeFrame([]byte("ok"))
			return
		}
		if hello.Network != "tcp" && hello.Network != "udp" {
			return
		}
		// Reverse business requests are authorized by the exit-side rule
		// table. Never trust a target supplied by the public entry Agent.
		allowed := false
		for _, rule := range cfg.Entries {
			if rule.RuleID != hello.RuleID || rule.TargetIP == "" || rule.TargetPort <= 0 {
				continue
			}
			proto := strings.ToLower(strings.TrimSpace(rule.Protocol))
			network := strings.ToLower(strings.TrimSpace(hello.Network))
			if proto != "both" && proto != network {
				continue
			}
			hello.TargetIP = rule.TargetIP
			hello.TargetPort = rule.TargetPort
			allowed = true
			break
		}
		// Older single-rule reverse specs may still provide a fixed target.
		if len(cfg.Entries) == 0 && cfg.TargetIP != "" && cfg.TargetPort > 0 {
			hello.TargetIP, hello.TargetPort, allowed = cfg.TargetIP, cfg.TargetPort, true
		}
		if !allowed {
			log.Printf("reverse exit rejected unconfigured target tunnel=%d rule=%d network=%s", cfg.TunnelID, hello.RuleID, hello.Network)
			return
		}
		if strings.EqualFold(hello.Network, "udp") {
			err = handleExitUDP(sec, hello)
		} else {
			err = handleExitTCP(sec, hello)
		}
	}
	if err != nil && !isClosedErr(err) {
		log.Printf("reverse exit business error tunnel=%d: %v", cfg.TunnelID, err)
	}
}

func acceptEntryTCP(ln net.Listener, cfg config, gate *connGate, selector *exitEndpointSelector, inLimiter, outLimiter *limiter, runtime *entryRuntime) error {
	for {
		client, err := ln.Accept()
		if err != nil {
			return err
		}
		enableTCPKeepAlive(client)
		release, ok, reason := gate.acquire(client.RemoteAddr())
		if !ok {
			active, ips, connectionsForIP := gate.statsFor(client.RemoteAddr())
			log.Printf("entry tcp rejected by connection gate tunnel=%d rule=%d client=%s reason=%s active=%d maxConnections=%d distinctIPs=%d connectionsForIP=%d maxIPs=%d", cfg.TunnelID, cfg.RuleID, client.RemoteAddr(), reason, active, cfg.MaxConnections, ips, connectionsForIP, cfg.MaxIPs)
			_ = client.Close()
			continue
		}
		runtime.clients.Store(client, struct{}{})
		if runtime.closed.Load() {
			runtime.clients.Delete(client)
			release()
			_ = client.Close()
			return net.ErrClosed
		}
		runtime.sessionWG.Add(1)
		go func() {
			defer runtime.sessionWG.Done()
			defer runtime.clients.Delete(client)
			defer release()
			if err := handleEntryTCP(client, cfg, selector, inLimiter, outLimiter); err != nil && !isClosedErr(err) {
				log.Printf("entry tcp session error: %v", err)
			}
		}()
	}
}

func handleEntryTCP(client net.Conn, cfg config, selector *exitEndpointSelector, inLimiter, outLimiter *limiter) error {
	if cfg.TransportVersion == "v2udp" {
		return handleEntryTCPOverUDP(client, cfg, selector, inLimiter, outLimiter)
	}
	defer client.Close()
	var first []byte
	proxyInfo := proxyProtocolInfoFromConn(client)
	if cfg.ProxyProtocolReceive {
		// Only PROXY header parsing requires a pre-read. Otherwise establish
		// the downstream immediately, including for server-first protocols.
		initialTimeout := 5 * time.Second
		initial, err := readInitialTCPPayload(client, initialTimeout)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		parsed, remaining, ok, err := consumeProxyProtocolFromConn(client, initial, initialTimeout)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("missing proxy protocol header")
		}
		proxyInfo = parsed
		first = remaining
	}
	if cfg.ProxyProtocolReceive || cfg.ProxyProtocolSend {
		fxpVerbosef(
			"entry proxy protocol tunnel=%d rule=%d receive=%v send=%v client=%s parsed=%v proxySource=%s:%d proxyDest=%s:%d",
			cfg.TunnelID,
			cfg.RuleID,
			cfg.ProxyProtocolReceive,
			cfg.ProxyProtocolSend,
			client.RemoteAddr(),
			proxyInfo.SourceIP != "",
			proxyInfo.SourceIP,
			proxyInfo.SourcePort,
			proxyInfo.DestIP,
			proxyInfo.DestPort,
		)
	}
	if !cfg.ProxyProtocolSend {
		proxyInfo = proxyProtocolInfo{}
	}
	selectionKey := endpointSelectionSource(client.RemoteAddr().String())
	hello, _ := json.Marshal(helloFrame{
		Network:                  "tcp",
		TargetIP:                 cfg.TargetIP,
		TargetPort:               cfg.TargetPort,
		TunnelID:                 cfg.TunnelID,
		RuleID:                   cfg.RuleID,
		SelectionKey:             selectionKey,
		ProxySourceIP:            proxyInfo.SourceIP,
		ProxySourcePort:          proxyInfo.SourcePort,
		ProxyDestIP:              proxyInfo.DestIP,
		ProxyDestPort:            proxyInfo.DestPort,
		ProxyProtocolExitReceive: cfg.ProxyProtocolExitReceive,
		ProxyProtocolExitSend:    cfg.ProxyProtocolExitSend,
		ProxyProtocolVersion:     normalizeProxyProtocolVersion(cfg.ProxyProtocolVersion),
	})
	exit, sec, endpoint, err := dialSelectedSecureHello(selector, cfg, selectionKey, hello)
	if err != nil {
		return fmt.Errorf("dial exit and hello: %w", err)
	}
	defer exit.Close()
	fxpVerbosef("entry tcp routed tunnel=%d rule=%d client=%s exit=%s:%d target=%s:%d", cfg.TunnelID, cfg.RuleID, client.RemoteAddr(), endpoint.Host, endpoint.Port, cfg.TargetIP, cfg.TargetPort)
	inspection := protocolguard.New(protocolPolicy{BlockHTTP: cfg.BlockHTTP, BlockSocks: cfg.BlockSocks, BlockTLS: cfg.BlockTLS})
	reportBlock := func(proto string) {
		reportProtocolBlock(cfg, proto)
	}
	if len(first) > 0 {
		if proto, blocked := inspection.Client(first); blocked {
			reportBlock(proto)
			return nil
		}
		inLimiter.wait(len(first))
		if err := sec.writeFrame(first); err != nil {
			return err
		}
	}
	counter := &trafficCounter{}
	// Count the accepted FXP client session even when it carries no payload.
	counter.connections.Store(1)
	counter.in.Add(uint64(len(first)))
	stopReporting := startTrafficReporter(cfg, counter)
	defer stopReporting()
	return proxyPlainSecureWithPolicy(client, sec, inLimiter, outLimiter, counter, inspection, reportBlock)
}

func readInitialTCPPayload(conn net.Conn, timeout time.Duration) ([]byte, error) {
	if timeout > 0 {
		_ = conn.SetReadDeadline(time.Now().Add(timeout))
	}
	buf := make([]byte, 4096)
	n, err := conn.Read(buf)
	_ = conn.SetReadDeadline(time.Time{})
	if n > 0 {
		return append([]byte(nil), buf[:n]...), nil
	}
	if err != nil {
		if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
			return nil, nil
		}
		return nil, err
	}
	return nil, nil
}

type proxyProtocolInfo struct {
	SourceIP   string
	SourcePort int
	DestIP     string
	DestPort   int
}

func proxyProtocolInfoFromConn(conn net.Conn) proxyProtocolInfo {
	info := proxyProtocolInfo{}
	if conn == nil {
		return info
	}
	if host, port := splitAddrHostPort(conn.RemoteAddr()); host != "" {
		info.SourceIP = host
		info.SourcePort = port
	}
	if host, port := splitAddrHostPort(conn.LocalAddr()); host != "" {
		info.DestIP = host
		info.DestPort = port
	}
	return info
}

func splitAddrHostPort(addr net.Addr) (string, int) {
	if addr == nil {
		return "", 0
	}
	host, portText, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String(), 0
	}
	port, _ := strconv.Atoi(portText)
	return host, port
}

func consumeProxyProtocolV1(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if !bytes.HasPrefix(data, []byte("PROXY ")) {
		return proxyProtocolInfo{}, data, false, nil
	}
	end := bytes.Index(data, []byte("\r\n"))
	if end < 0 {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol header")
	}
	line := string(data[:end])
	parts := strings.Fields(line)
	if len(parts) < 2 || parts[0] != "PROXY" {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol header")
	}
	if parts[1] == "UNKNOWN" {
		return proxyProtocolInfo{}, data[end+2:], true, nil
	}
	if len(parts) != 6 || (parts[1] != "TCP4" && parts[1] != "TCP6") {
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol header")
	}
	srcPort, err := strconv.Atoi(parts[4])
	if err != nil || srcPort <= 0 || srcPort > 65535 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol source port")
	}
	dstPort, err := strconv.Atoi(parts[5])
	if err != nil || dstPort <= 0 || dstPort > 65535 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol destination port")
	}
	return proxyProtocolInfo{
		SourceIP:   parts[2],
		DestIP:     parts[3],
		SourcePort: srcPort,
		DestPort:   dstPort,
	}, data[end+2:], true, nil
}

func consumeProxyProtocolV1FromConn(conn net.Conn, data []byte, timeout time.Duration) (proxyProtocolInfo, []byte, bool, error) {
	buf := append([]byte(nil), data...)
	for len(buf) > 0 && len(buf) < 108 && (bytes.HasPrefix(buf, []byte("PROXY ")) || bytes.HasPrefix([]byte("PROXY "), buf)) && bytes.Index(buf, []byte("\r\n")) < 0 {
		if timeout > 0 {
			_ = conn.SetReadDeadline(time.Now().Add(timeout))
		}
		tmp := make([]byte, 108-len(buf))
		n, err := conn.Read(tmp)
		_ = conn.SetReadDeadline(time.Time{})
		if n > 0 {
			buf = append(buf, tmp[:n]...)
		}
		if err != nil {
			if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
				break
			}
			return proxyProtocolInfo{}, nil, false, err
		}
		if n == 0 {
			break
		}
	}
	return consumeProxyProtocolV1(buf)
}

var proxyProtocolV2Signature = []byte{0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a}

func normalizeProxyProtocolVersion(version int) int {
	if version == 2 {
		return 2
	}
	return 1
}

func consumeProxyProtocol(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if bytes.HasPrefix(data, []byte("PROXY ")) {
		return consumeProxyProtocolV1(data)
	}
	if bytes.HasPrefix(data, proxyProtocolV2Signature) {
		return consumeProxyProtocolV2(data)
	}
	if len(data) > 0 && len(data) < len(proxyProtocolV2Signature) && bytes.HasPrefix(proxyProtocolV2Signature, data) {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 header")
	}
	return proxyProtocolInfo{}, data, false, nil
}

func consumeProxyProtocolFromConn(conn net.Conn, data []byte, timeout time.Duration) (proxyProtocolInfo, []byte, bool, error) {
	buf := append([]byte(nil), data...)
	if len(buf) == 0 {
		return consumeProxyProtocol(buf)
	}
	if bytes.HasPrefix(buf, []byte("PROXY ")) || bytes.HasPrefix([]byte("PROXY "), buf) {
		return consumeProxyProtocolV1FromConn(conn, buf, timeout)
	}
	if bytes.HasPrefix(buf, proxyProtocolV2Signature) || bytes.HasPrefix(proxyProtocolV2Signature, buf) {
		for len(buf) < 16 {
			more, err := readProxyProtocolMore(conn, timeout, 16-len(buf))
			if len(more) > 0 {
				buf = append(buf, more...)
			}
			if err != nil {
				return proxyProtocolInfo{}, nil, false, err
			}
			if len(more) == 0 {
				return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 header")
			}
		}
		length := int(binary.BigEndian.Uint16(buf[14:16]))
		need := 16 + length
		for len(buf) < need {
			more, err := readProxyProtocolMore(conn, timeout, need-len(buf))
			if len(more) > 0 {
				buf = append(buf, more...)
			}
			if err != nil {
				return proxyProtocolInfo{}, nil, false, err
			}
			if len(more) == 0 {
				return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 payload")
			}
		}
	}
	return consumeProxyProtocol(buf)
}

func readProxyProtocolMore(conn net.Conn, timeout time.Duration, limit int) ([]byte, error) {
	if limit <= 0 {
		return nil, nil
	}
	if timeout > 0 {
		_ = conn.SetReadDeadline(time.Now().Add(timeout))
	}
	tmp := make([]byte, limit)
	n, err := conn.Read(tmp)
	_ = conn.SetReadDeadline(time.Time{})
	if n > 0 {
		return tmp[:n], err
	}
	return nil, err
}

func consumeProxyProtocolV2(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if !bytes.HasPrefix(data, proxyProtocolV2Signature) {
		return proxyProtocolInfo{}, data, false, nil
	}
	if len(data) < 16 {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 header")
	}
	versionCommand := data[12]
	if versionCommand>>4 != 0x2 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 version")
	}
	command := versionCommand & 0x0f
	familyProtocol := data[13]
	length := int(binary.BigEndian.Uint16(data[14:16]))
	if len(data) < 16+length {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 payload")
	}
	payload := data[16 : 16+length]
	remaining := data[16+length:]
	if command == 0x0 {
		return proxyProtocolInfo{}, remaining, true, nil
	}
	if command != 0x1 {
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol v2 command")
	}
	switch familyProtocol {
	case 0x11:
		if len(payload) < 12 {
			return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 tcp4 payload")
		}
		return proxyProtocolInfo{SourceIP: net.IP(payload[0:4]).String(), DestIP: net.IP(payload[4:8]).String(), SourcePort: int(binary.BigEndian.Uint16(payload[8:10])), DestPort: int(binary.BigEndian.Uint16(payload[10:12]))}, remaining, true, nil
	case 0x21:
		if len(payload) < 36 {
			return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 tcp6 payload")
		}
		return proxyProtocolInfo{SourceIP: net.IP(payload[0:16]).String(), DestIP: net.IP(payload[16:32]).String(), SourcePort: int(binary.BigEndian.Uint16(payload[32:34])), DestPort: int(binary.BigEndian.Uint16(payload[34:36]))}, remaining, true, nil
	case 0x00:
		return proxyProtocolInfo{}, remaining, true, nil
	default:
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol v2 address family")
	}
}

func formatProxyProtocol(hello helloFrame) []byte {
	if normalizeProxyProtocolVersion(hello.ProxyProtocolVersion) == 2 {
		return formatProxyProtocolV2(hello)
	}
	return []byte(formatProxyProtocolV1(hello))
}

func formatProxyProtocolV2(hello helloFrame) []byte {
	sourceIP, destIP, sourcePort, destPort := proxyProtocolHelloValues(hello)
	src := net.ParseIP(sourceIP)
	dst := net.ParseIP(destIP)
	if src == nil || dst == nil || sourcePort <= 0 || destPort <= 0 {
		return formatProxyProtocolV2Local()
	}
	if src4, dst4 := src.To4(), dst.To4(); src4 != nil && dst4 != nil {
		buf := make([]byte, 28)
		copy(buf, proxyProtocolV2Signature)
		buf[12] = 0x21
		buf[13] = 0x11
		binary.BigEndian.PutUint16(buf[14:16], 12)
		copy(buf[16:20], src4)
		copy(buf[20:24], dst4)
		binary.BigEndian.PutUint16(buf[24:26], uint16(sourcePort))
		binary.BigEndian.PutUint16(buf[26:28], uint16(destPort))
		return buf
	}
	src16 := src.To16()
	dst16 := dst.To16()
	if src16 == nil || dst16 == nil || src.To4() != nil || dst.To4() != nil {
		return formatProxyProtocolV2Local()
	}
	buf := make([]byte, 52)
	copy(buf, proxyProtocolV2Signature)
	buf[12] = 0x21
	buf[13] = 0x21
	binary.BigEndian.PutUint16(buf[14:16], 36)
	copy(buf[16:32], src16)
	copy(buf[32:48], dst16)
	binary.BigEndian.PutUint16(buf[48:50], uint16(sourcePort))
	binary.BigEndian.PutUint16(buf[50:52], uint16(destPort))
	return buf
}

func formatProxyProtocolV2Local() []byte {
	buf := make([]byte, 16)
	copy(buf, proxyProtocolV2Signature)
	buf[12] = 0x20
	buf[13] = 0x00
	return buf
}

func proxyProtocolHelloValues(hello helloFrame) (string, string, int, int) {
	sourceIP := strings.TrimSpace(hello.ProxySourceIP)
	destIP := strings.TrimSpace(hello.ProxyDestIP)
	if destIP == "" {
		destIP = strings.TrimSpace(hello.TargetIP)
	}
	sourcePort := hello.ProxySourcePort
	destPort := hello.ProxyDestPort
	if destPort <= 0 {
		destPort = hello.TargetPort
	}
	return sourceIP, destIP, sourcePort, destPort
}
func formatProxyProtocolV1(hello helloFrame) string {
	sourceIP := strings.TrimSpace(hello.ProxySourceIP)
	destIP := strings.TrimSpace(hello.ProxyDestIP)
	if destIP == "" {
		destIP = strings.TrimSpace(hello.TargetIP)
	}
	sourcePort := hello.ProxySourcePort
	destPort := hello.ProxyDestPort
	if destPort <= 0 {
		destPort = hello.TargetPort
	}
	family := "TCP4"
	if strings.Contains(sourceIP, ":") || strings.Contains(destIP, ":") {
		family = "TCP6"
	}
	return fmt.Sprintf("PROXY %s %s %s %d %d\r\n", family, sourceIP, destIP, sourcePort, destPort)
}

type udpEntrySession struct {
	key          string
	clientAddr   *net.UDPAddr
	conn         *net.UDPConn
	exit         net.Conn
	sec          *secureConn
	cfg          config
	endpoint     exitEndpoint
	inLimiter    *limiter
	outLimiter   *limiter
	counter      *trafficCounter
	send         *fxpUDPQueue
	done         chan struct{}
	closeOnce    sync.Once
	lastActivity atomic.Int64
	inFlight     atomic.Int64
	remove       func(*udpEntrySession)
}

func udpEntrySessionSnapshot(session *udpEntrySession) fxpUDPSessionSnapshot {
	state := fxpUDPSessionSnapshot{}
	if session == nil {
		return state
	}
	if session.clientAddr != nil {
		state.sourceIP = session.clientAddr.IP.String()
	}
	state.lastActivity = session.lastActivity.Load()
	if session.send != nil {
		state.pending = session.send.pending()
	}
	state.pending += int(session.inFlight.Load())
	return state
}

func serveEntryUDP(conn *net.UDPConn, cfg config, selector *exitEndpointSelector, inLimiter, outLimiter *limiter) error {
	sessions := map[string]*udpEntrySession{}
	sessionsPerIP := map[string]int{}
	policy := defaultFXPUDPSessionPolicy()
	var sessionsMu sync.Mutex
	var workerWG sync.WaitGroup
	counter := &trafficCounter{}
	stopReporting := startTrafficReporter(cfg, counter)
	defer stopReporting()
	queueBudget := newDefaultFXPUDPQueueRuleBudget()
	detachSessionLocked := func(session *udpEntrySession) bool {
		if session == nil || sessions[session.key] != session {
			return false
		}
		delete(sessions, session.key)
		if session.clientAddr != nil {
			sourceIP := session.clientAddr.IP.String()
			if sessionsPerIP[sourceIP] <= 1 {
				delete(sessionsPerIP, sourceIP)
			} else {
				sessionsPerIP[sourceIP]--
			}
		}
		return true
	}
	removeSession := func(session *udpEntrySession) {
		sessionsMu.Lock()
		detachSessionLocked(session)
		sessionsMu.Unlock()
	}
	stopSweeper, wakeSweeper := startFXPUDPSessionSweeper(func(now time.Time) {
		var expired []*udpEntrySession
		var reclaimed []*udpEntrySession
		sessionsMu.Lock()
		for key, session := range sessions {
			state := udpEntrySessionSnapshot(session)
			if session != nil && fxpUDPSessionExpiredAt(now, state.lastActivity, state.pending) {
				if sessions[key] == session && detachSessionLocked(session) {
					expired = append(expired, session)
				}
			}
		}
		for _, victim := range planFXPUDPPressureReclamation(now, sessions, policy, udpEntrySessionSnapshot) {
			if sessions[victim.key] == victim.session && detachSessionLocked(victim.session) {
				reclaimed = append(reclaimed, victim.session)
			}
		}
		sessionsMu.Unlock()
		for _, session := range expired {
			fxpVerbosef("entry udp session idle timeout tunnel=%d rule=%d client=%s", session.cfg.TunnelID, session.cfg.RuleID, session.clientAddr)
			session.close()
		}
		for _, session := range reclaimed {
			session.close()
			fxpUDPDropLog.Printf("entry udp stream reclaimed idle session tunnel=%d rule=%d client=%s reason=capacity-pressure", session.cfg.TunnelID, session.cfg.RuleID, session.clientAddr)
		}
	})
	defer stopSweeper()
	buf := make([]byte, 65535)
	for {
		n, clientAddr, err := conn.ReadFromUDP(buf)
		if err != nil {
			var closing []*udpEntrySession
			sessionsMu.Lock()
			for _, session := range sessions {
				closing = append(closing, session)
			}
			sessionsMu.Unlock()
			for _, session := range closing {
				session.close()
			}
			workerWG.Wait()
			return err
		}
		key := clientAddr.String()
		sourceIP := clientAddr.IP.String()
		sessionsMu.Lock()
		session := sessions[key]
		if session != nil {
			session.touch()
		}
		preflight := fxpUDPAdmission{allow: true}
		if session == nil {
			preflight = checkFXPUDPSessionCapacity(len(sessions), sessionsPerIP[sourceIP], sourceIP, policy)
		}
		sessionsMu.Unlock()
		if !preflight.allow {
			wakeSweeper()
			fxpUDPDropLog.Printf("entry udp stream rejected new session tunnel=%d rule=%d client=%s reason=%s sessions=%d perIP=%d hardSessions=%d hardPerIP=%d", cfg.TunnelID, cfg.RuleID, clientAddr, preflight.reason, preflight.total, preflight.perIP, policy.hardSessions, policy.hardPerIP)
			continue
		}
		startSession := false
		if session == nil {
			created, err := newUDPEntrySession(conn, clientAddr, cfg, selector, inLimiter, outLimiter, counter, queueBudget, removeSession)
			if err != nil {
				if !isClosedErr(err) {
					log.Printf("entry udp session create failed tunnel=%d rule=%d client=%s: %v", cfg.TunnelID, cfg.RuleID, clientAddr, err)
				}
				continue
			}
			var closeCreated *udpEntrySession
			var admission fxpUDPAdmission
			rejected := false
			pressure := false
			sessionsMu.Lock()
			if existing := sessions[key]; existing != nil {
				session = existing
				session.touch()
				closeCreated = created
			} else {
				admission = checkFXPUDPSessionCapacity(len(sessions), sessionsPerIP[sourceIP], sourceIP, policy)
				if !admission.allow {
					closeCreated = created
					rejected = true
				} else {
					sessions[key] = created
					sessionsPerIP[sourceIP]++
					session = created
					startSession = true
					pressure = fxpUDPSessionPressure(len(sessions), sessionsPerIP[sourceIP], sourceIP, policy)
				}
			}
			sessionsMu.Unlock()
			if closeCreated != nil {
				closeCreated.close()
			}
			if rejected {
				wakeSweeper()
				fxpUDPDropLog.Printf("entry udp stream rejected new session tunnel=%d rule=%d client=%s reason=%s sessions=%d perIP=%d hardSessions=%d hardPerIP=%d", cfg.TunnelID, cfg.RuleID, clientAddr, admission.reason, admission.total, admission.perIP, policy.hardSessions, policy.hardPerIP)
				continue
			}
			if pressure {
				wakeSweeper()
			}
		}
		if startSession {
			session.counter.connections.Add(1)
			session.start(&workerWG)
		}
		session.enqueue(append([]byte(nil), buf[:n]...))
	}
}

func newUDPEntrySession(conn *net.UDPConn, clientAddr *net.UDPAddr, cfg config, selector *exitEndpointSelector, inLimiter, outLimiter *limiter, counter *trafficCounter, queueBudget *fxpUDPQueueRuleBudget, remove func(*udpEntrySession)) (*udpEntrySession, error) {
	selectionKey := clientAddr.IP.String()
	hello, _ := json.Marshal(helloFrame{
		Network:      "udp",
		TargetIP:     cfg.TargetIP,
		TargetPort:   cfg.TargetPort,
		TunnelID:     cfg.TunnelID,
		RuleID:       cfg.RuleID,
		SelectionKey: selectionKey,
	})
	exit, sec, endpoint, err := dialSelectedSecureHello(selector, cfg, selectionKey, hello)
	if err != nil {
		return nil, err
	}
	if counter == nil {
		counter = &trafficCounter{}
	}
	session := &udpEntrySession{
		key:        clientAddr.String(),
		clientAddr: clientAddr,
		conn:       conn,
		exit:       exit,
		sec:        sec,
		cfg:        cfg,
		endpoint:   endpoint,
		inLimiter:  inLimiter,
		outLimiter: outLimiter,
		counter:    counter,
		send:       newFXPUDPQueueWithBudget(fxpUDPStreamQueueSize, fxpUDPQueueMaxBytes, queueBudget),
		done:       make(chan struct{}),
		remove:     remove,
	}
	session.touch()
	return session, nil
}

func (s *udpEntrySession) touch() {
	s.lastActivity.Store(time.Now().UnixNano())
}

func (s *udpEntrySession) start(workerWG *sync.WaitGroup) {
	startFXPUDPSessionWorker(workerWG, s.writeLoop)
	startFXPUDPSessionWorker(workerWG, s.readLoop)
	fxpVerbosef("entry udp session started tunnel=%d rule=%d client=%s exit=%s:%d target=%s:%d", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr, s.endpoint.Host, s.endpoint.Port, s.cfg.TargetIP, s.cfg.TargetPort)
}

func (s *udpEntrySession) enqueue(payload []byte) {
	s.touch()
	select {
	case <-s.done:
		return
	default:
		if s.send.enqueue(payload) {
			fxpUDPDropLog.Printf("entry udp session queue congested tunnel=%d rule=%d client=%s; packet dropped", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr)
		}
	}
}

func (s *udpEntrySession) writeLoop() {
	for {
		packet, ok := s.send.nextTracked(s.done, &s.inFlight)
		if !ok {
			return
		}
		if packet.superseded(time.Now(), s.send.pending()) {
			fxpUDPDropLog.Printf("entry udp queued packet expired tunnel=%d rule=%d client=%s; dropping stale packet", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr)
			packet.done()
			continue
		}
		payload := packet.payload
		s.touch()
		if !s.inLimiter.waitDone(s.done, len(payload)) {
			packet.done()
			return
		}
		if packet.superseded(time.Now(), s.send.pending()) {
			fxpUDPDropLog.Printf("entry udp queued packet expired after wait tunnel=%d rule=%d client=%s; dropping stale packet", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr)
			packet.done()
			continue
		}
		if err := s.sec.writeFrame(payload); err != nil {
			if !isClosedErr(err) {
				log.Printf("entry udp write failed tunnel=%d rule=%d client=%s: %v", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr, err)
			}
			packet.done()
			s.close()
			return
		}
		s.counter.in.Add(uint64(len(payload)))
		packet.done()
	}
}

func (s *udpEntrySession) readLoop() {
	reader := &secureFrameReader{conn: s.sec}
	defer reader.release()
	for {
		frame, err := reader.readFrame()
		if err != nil {
			if !isClosedErr(err) {
				log.Printf("entry udp read failed tunnel=%d rule=%d client=%s: %v", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr, err)
			}
			s.close()
			return
		}
		if len(frame) == 0 {
			s.close()
			return
		}
		s.touch()
		s.inFlight.Add(1)
		if !s.outLimiter.waitDone(s.done, len(frame)) {
			s.inFlight.Add(-1)
			return
		}
		if _, err := s.conn.WriteToUDP(frame, s.clientAddr); err != nil {
			if !isClosedErr(err) {
				log.Printf("entry udp client write failed tunnel=%d rule=%d client=%s: %v", s.cfg.TunnelID, s.cfg.RuleID, s.clientAddr, err)
			}
			s.inFlight.Add(-1)
			s.close()
			return
		}
		s.counter.out.Add(uint64(len(frame)))
		s.touch()
		s.inFlight.Add(-1)
	}
}

func (s *udpEntrySession) close() {
	s.closeOnce.Do(func() {
		close(s.done)
		s.send.close()
		if s.remove != nil {
			s.remove(s)
		}
		_ = s.exit.Close()
	})
}

func runExit(done <-chan struct{}, cfg config) error {
	var wg sync.WaitGroup
	var sessionWG sync.WaitGroup
	errCh := make(chan error, 2)
	if protocolHas(cfg, "tcp") {
		gates := newListenerConnGates(cfg)
		ln, err := listenTCP(cfg.ListenHost, cfg.ListenPort, cfg.TCPFastOpen)
		if err != nil {
			return fmt.Errorf("exit tcp listen :%d: %w", cfg.ListenPort, err)
		}
		log.Printf("exit tcp listening on :%d tunnel=%d", cfg.ListenPort, cfg.TunnelID)
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-done
			_ = ln.Close()
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			errCh <- acceptExitTCP(ln, cfg, gates, &sessionWG)
		}()
	}
	if protocolHas(cfg, "udp") || cfg.TransportVersion == "v2udp" {
		port := udpListenPort(cfg)
		addr, err := net.ResolveUDPAddr("udp", listenAddress(cfg.ListenHost, port))
		if err != nil {
			return err
		}
		udpConn, err := net.ListenUDP("udp", addr)
		if err != nil {
			return fmt.Errorf("exit udp listen :%d: %w", port, err)
		}
		tuneUDPConn(udpConn, "exit", fxpUDPListenBufferBytes)
		if cfg.TransportVersion == "v2udp" {
			tuneOptimizedUDPConn(udpConn, 4<<20)
		}
		log.Printf("exit udp listening on :%d tunnel=%d", port, cfg.TunnelID)
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-done
			_ = udpConn.Close()
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			errCh <- serveExitUDPDirect(udpConn, cfg)
		}()
	}
	wg.Wait()
	waitForFXPSessionDrain("exit", cfg, &sessionWG)
	select {
	case err := <-errCh:
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		return err
	default:
		return nil
	}
}

func acceptExitTCP(ln net.Listener, cfg config, gates *listenerConnGates, sessionWG *sync.WaitGroup) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		enableTCPKeepAlive(conn)
		startupComplete, release, ok, reason := gates.acquire(conn.RemoteAddr())
		if !ok {
			logListenerConnGateRejection("exit", cfg, conn.RemoteAddr(), gates, reason)
			_ = conn.Close()
			continue
		}
		sessionWG.Add(1)
		go func(conn net.Conn) {
			defer sessionWG.Done()
			defer release()
			if err := handleExitSessionWithStartup(conn, cfg, startupComplete); err != nil && !isClosedErr(err) {
				log.Printf("exit session error: %v", err)
			}
		}(conn)
	}
}

func handleExitSession(conn net.Conn, cfg config) error {
	return handleExitSessionWithStartup(conn, cfg, nil)
}

func handleExitSessionWithStartup(conn net.Conn, cfg config, startupComplete func()) error {
	defer conn.Close()
	if cfg.TransportVersion == "v3" {
		// V3 always uses the inner handshake and record layer, whether or not the
		// stream multiplexer is enabled. Only the outer transport wrapper differs.
		wrapped, err := wrapV3Server(conn, cfg)
		if err != nil {
			probeDelay()
			return err
		}
		if v3MuxEnabled(cfg) {
			if startupComplete != nil {
				startupComplete()
			}
			return serveV3Session(wrapped, cfg, func(logical *secureConn) error {
				return handleExitBusiness(logical, cfg, nil)
			})
		}
		inner, err := v3.InnerServer(wrapped, cfg.Key)
		if err != nil {
			probeDelay()
			return err
		}
		return handleExitBusiness(&secureConn{conn: inner, logicalFrames: true}, cfg, startupComplete)
	}
	sec, err := newExitSecureConn(conn, cfg)
	if err != nil {
		probeDelay()
		return err
	}
	return handleExitBusiness(sec, cfg, startupComplete)
}

func handleExitBusiness(sec *secureConn, cfg config, startupComplete func()) error {
	frame, err := readSecureHello(sec)
	if err != nil {
		probeDelay()
		return err
	}
	var hello helloFrame
	if err := json.Unmarshal(frame, &hello); err != nil {
		probeDelay()
		return err
	}
	if startupComplete != nil {
		startupComplete()
	}
	if hello.TargetIP == "" {
		hello.TargetIP = cfg.TargetIP
	}
	if hello.TargetPort <= 0 {
		hello.TargetPort = cfg.TargetPort
	}
	if !hello.ProxyProtocolExitReceive {
		hello.ProxySourceIP = ""
		hello.ProxySourcePort = 0
		hello.ProxyDestIP = ""
		hello.ProxyDestPort = 0
	}
	switch strings.ToLower(hello.Network) {
	case "udp":
		return handleExitUDP(sec, hello)
	default:
		return handleExitTCP(sec, hello)
	}
}

func handleExitTCP(sec *secureConn, hello helloFrame) error {
	target, err := dialTCP(hello.TargetIP, hello.TargetPort, 10*time.Second)
	if err != nil {
		return fmt.Errorf("dial target: %w", err)
	}
	defer target.Close()
	if hello.ProxyProtocolExitSend && hello.ProxySourceIP != "" && hello.ProxySourcePort > 0 {
		fxpVerbosef(
			"exit proxy protocol send tunnel=%d rule=%d source=%s:%d dest=%s:%d target=%s:%d",
			hello.TunnelID,
			hello.RuleID,
			hello.ProxySourceIP,
			hello.ProxySourcePort,
			hello.ProxyDestIP,
			hello.ProxyDestPort,
			hello.TargetIP,
			hello.TargetPort,
		)
		if _, err := target.Write(formatProxyProtocol(hello)); err != nil {
			return fmt.Errorf("write proxy protocol: %w", err)
		}
	} else if hello.ProxyProtocolExitSend {
		fxpVerbosef("exit proxy protocol skipped tunnel=%d rule=%d target=%s:%d missingSource=%v", hello.TunnelID, hello.RuleID, hello.TargetIP, hello.TargetPort, hello.ProxySourceIP == "" || hello.ProxySourcePort <= 0)
	}
	fxpVerbosef("exit tcp routed tunnel=%d rule=%d peer=%s target=%s:%d", hello.TunnelID, hello.RuleID, sec.conn.RemoteAddr(), hello.TargetIP, hello.TargetPort)
	return proxyPlainSecure(target, sec, nil, nil, nil)
}

func handleExitUDP(sec *secureConn, hello helloFrame) error {
	targetAddr, err := net.ResolveUDPAddr("udp", net.JoinHostPort(hello.TargetIP, strconv.Itoa(hello.TargetPort)))
	if err != nil {
		return err
	}
	target, err := net.DialUDP("udp", nil, targetAddr)
	if err != nil {
		return err
	}
	tuneUDPConn(target, "exit target", fxpUDPSessionBufferBytes)
	defer target.Close()
	fxpVerbosef("exit udp session routed tunnel=%d rule=%d peer=%s target=%s:%d", hello.TunnelID, hello.RuleID, sec.conn.RemoteAddr(), hello.TargetIP, hello.TargetPort)
	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())
	touch := func() { lastActivity.Store(time.Now().UnixNano()) }
	errCh := make(chan error, 2)
	go func() {
		reader := &secureFrameReader{conn: sec}
		defer reader.release()
		for {
			frame, err := reader.readFrame()
			if err != nil {
				errCh <- err
				return
			}
			if len(frame) == 0 {
				errCh <- nil
				return
			}
			if _, err := target.Write(frame); err != nil {
				errCh <- err
				return
			}
			touch()
		}
	}()
	go func() {
		buf := getFXPByteBuffer(fxpUDPMaxDatagramPayload)
		defer putFXPByteBuffer(buf)
		for {
			_ = target.SetReadDeadline(time.Now().Add(5 * time.Second))
			n, err := target.Read(buf)
			if err != nil {
				if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
					last := time.Unix(0, lastActivity.Load())
					if time.Since(last) >= fxpUDPIdleTimeout {
						errCh <- nil
						return
					}
					continue
				}
				errCh <- err
				return
			}
			if n <= 0 {
				continue
			}
			if err := sec.writeFrame(buf[:n]); err != nil {
				errCh <- err
				return
			}
			touch()
		}
	}()
	err = <-errCh
	_ = target.Close()
	_ = sec.conn.Close()
	if err != nil && !isClosedErr(err) {
		return err
	}
	return nil
}

// runRelay acts as an intermediate hop in a multi-hop FXP chain.
// It listens for encrypted connections from the upstream, reads the helloFrame,
// connects to the next downstream hop with a new key, re-sends the helloFrame,
// and bidirectionally relays decrypted frames between the two secure connections.
func runRelay(done <-chan struct{}, cfg config) error {
	if cfg.RelayExitHost == "" || cfg.RelayExitPort <= 0 || cfg.RelayKey == "" {
		return fmt.Errorf("relay requires relayExitHost, relayExitPort, and relayKey")
	}
	selector := newExitEndpointSelector(cfg.Exits, exitEndpoint{Host: cfg.RelayExitHost, Port: cfg.RelayExitPort, UDPPort: cfg.UDPRelayExitPort, Key: cfg.RelayKey}, cfg.ExitStrategy)
	stopPaths := selector.watchUDPPaths(cfg)
	defer stopPaths()
	var wg sync.WaitGroup
	var sessionWG sync.WaitGroup
	errCh := make(chan error, 2)
	if selector.count() > 1 {
		log.Printf("relay exit selector exits=%s strategy=%s", formatEndpointList(selector), normalizeExitStrategy(cfg.ExitStrategy))
	}
	if protocolHas(cfg, "tcp") {
		gates := newListenerConnGates(cfg)
		ln, err := listenTCP(cfg.ListenHost, cfg.ListenPort, cfg.TCPFastOpen)
		if err != nil {
			return fmt.Errorf("relay tcp listen :%d: %w", cfg.ListenPort, err)
		}
		log.Printf("relay tcp listening on :%d tunnel=%d next=%s:%d", cfg.ListenPort, cfg.TunnelID, cfg.RelayExitHost, cfg.RelayExitPort)
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-done
			_ = ln.Close()
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			errCh <- acceptRelayTCP(ln, cfg, selector, gates, &sessionWG)
		}()
	}
	if protocolHas(cfg, "udp") || cfg.TransportVersion == "v2udp" {
		port := udpListenPort(cfg)
		addr, err := net.ResolveUDPAddr("udp", listenAddress(cfg.ListenHost, port))
		if err != nil {
			return err
		}
		udpConn, err := net.ListenUDP("udp", addr)
		if err != nil {
			return fmt.Errorf("relay udp listen :%d: %w", port, err)
		}
		tuneUDPConn(udpConn, "relay", fxpUDPListenBufferBytes)
		if cfg.TransportVersion == "v2udp" {
			tuneOptimizedUDPConn(udpConn, 4<<20)
		}
		downstreamPort := cfg.UDPRelayExitPort
		if downstreamPort <= 0 {
			downstreamPort = cfg.RelayExitPort
		}
		log.Printf("relay udp listening on :%d tunnel=%d next=%s:%d", port, cfg.TunnelID, cfg.RelayExitHost, downstreamPort)
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-done
			_ = udpConn.Close()
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			errCh <- serveRelayUDPDirect(udpConn, cfg, selector)
		}()
	}
	wg.Wait()
	waitForFXPSessionDrain("relay", cfg, &sessionWG)
	select {
	case err := <-errCh:
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		return err
	default:
		return nil
	}
}

func acceptRelayTCP(ln net.Listener, cfg config, selector *exitEndpointSelector, gates *listenerConnGates, sessionWG *sync.WaitGroup) error {
	for {
		upConn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		enableTCPKeepAlive(upConn)
		startupComplete, release, ok, reason := gates.acquire(upConn.RemoteAddr())
		if !ok {
			logListenerConnGateRejection("relay", cfg, upConn.RemoteAddr(), gates, reason)
			_ = upConn.Close()
			continue
		}
		sessionWG.Add(1)
		go func(upConn net.Conn) {
			defer sessionWG.Done()
			defer release()
			if err := handleRelaySessionWithStartup(upConn, cfg, selector, startupComplete); err != nil && !isClosedErr(err) {
				log.Printf("relay session error: %v", err)
			}
		}(upConn)
	}
}

func handleRelaySession(upConn net.Conn, cfg config, selector *exitEndpointSelector) error {
	return handleRelaySessionWithStartup(upConn, cfg, selector, nil)
}

func handleRelaySessionWithStartup(upConn net.Conn, cfg config, selector *exitEndpointSelector, startupComplete func()) error {
	defer upConn.Close()
	// Accept upstream encrypted connection (like exit)
	if cfg.TransportVersion == "v3" {
		wrapped, err := wrapV3Server(upConn, cfg)
		if err != nil {
			probeDelay()
			return err
		}
		if v3MuxEnabled(cfg) {
			if startupComplete != nil {
				startupComplete()
			}
			return serveV3Session(wrapped, cfg, func(logical *secureConn) error {
				return handleRelayBusiness(logical, cfg, selector, nil)
			})
		}
		inner, err := v3.InnerServer(wrapped, cfg.Key)
		if err != nil {
			probeDelay()
			return err
		}
		return handleRelayBusiness(&secureConn{conn: inner, logicalFrames: true}, cfg, selector, startupComplete)
	}
	upSec, err := newExitSecureConn(upConn, cfg)
	if err != nil {
		probeDelay()
		return err
	}
	return handleRelayBusiness(upSec, cfg, selector, startupComplete)
}

func handleRelayBusiness(upSec *secureConn, cfg config, selector *exitEndpointSelector, startupComplete func()) error {
	upConn := upSec.conn
	frame, err := readSecureHello(upSec)
	if err != nil {
		probeDelay()
		return err
	}
	var hello helloFrame
	if err := json.Unmarshal(frame, &hello); err != nil {
		probeDelay()
		return err
	}
	if startupComplete != nil {
		startupComplete()
	}
	fxpVerbosef(
		"relay proxy protocol tunnel=%d rule=%d upstream=%s downstream=%s:%d hasProxy=%v source=%s:%d dest=%s:%d",
		cfg.TunnelID,
		hello.RuleID,
		upConn.RemoteAddr(),
		cfg.RelayExitHost,
		cfg.RelayExitPort,
		hello.ProxySourceIP != "" && hello.ProxySourcePort > 0,
		hello.ProxySourceIP,
		hello.ProxySourcePort,
		hello.ProxyDestIP,
		hello.ProxyDestPort,
	)
	// Connect to downstream (like entry)
	downCfg := cfg
	downCfg.Key = cfg.RelayKey
	selectionKey := strings.TrimSpace(hello.SelectionKey)
	if selectionKey == "" {
		selectionKey = strings.TrimSpace(hello.ProxySourceIP)
	}
	if selectionKey == "" {
		selectionKey = endpointSelectionSource(upConn.RemoteAddr().String())
	}
	// Relay only retries downstream establishment, before forwarding business frames.
	helloBytes, _ := json.Marshal(hello)
	downConn, downSec, endpoint, err := dialSelectedSecureHello(selector, downCfg, selectionKey, helloBytes)
	if err != nil {
		log.Printf("relay dial downstream %s:%d: %v", cfg.RelayExitHost, cfg.RelayExitPort, err)
		return err
	}
	defer downConn.Close()
	fxpVerbosef("relay tcp routed tunnel=%d upstream=%s downstream=%s:%d target=%s:%d", cfg.TunnelID, upConn.RemoteAddr(), endpoint.Host, endpoint.Port, hello.TargetIP, hello.TargetPort)
	// Bidirectional relay: upstream ↔ downstream
	return relayBidir(upSec, downSec)
}

func relayBidir(up *secureConn, down *secureConn) error {
	errCh := make(chan error, 2)
	go func() { errCh <- relayCopy(up, down) }()
	go func() { errCh <- relayCopy(down, up) }()
	linger := fxpHalfCloseLinger
	if up.logicalFrames || down.logicalFrames {
		linger = 0
	}
	return waitBidirectionalWithLinger(errCh, func() {
		_ = up.conn.Close()
		_ = down.conn.Close()
	}, linger)
}

func relayCopy(src, dst *secureConn) error {
	reader := &secureFrameReader{conn: src}
	defer reader.release()
	for {
		frame, err := reader.readFrame()
		if err != nil {
			return err
		}
		if len(frame) == 0 {
			return dst.writeFrame(nil)
		}
		if err := dst.writeFrame(frame); err != nil {
			return err
		}
	}
}

func proxyPlainSecure(plain net.Conn, sec *secureConn, inLimiter, outLimiter *limiter, counter *trafficCounter) error {
	return proxyPlainSecureWithPolicy(plain, sec, inLimiter, outLimiter, counter, nil, nil)
}

func proxyPlainSecureWithPolicy(plain net.Conn, sec *secureConn, inLimiter, outLimiter *limiter, counter *trafficCounter, inspection *protocolguard.Inspection, onBlock func(string)) error {
	errCh := make(chan error, 2)
	var inCounter, outCounter *atomic.Uint64
	if counter != nil {
		inCounter = &counter.in
		outCounter = &counter.out
	}
	go func() {
		errCh <- copyPlainToSecureWithPolicy(sec, plain, inLimiter, inCounter, inspection, onBlock)
	}()
	go func() { errCh <- copySecureToPlainWithPolicy(plain, sec, outLimiter, outCounter, inspection, onBlock) }()
	linger := fxpHalfCloseLinger
	if sec.logicalFrames {
		linger = 0
	}
	return waitBidirectionalWithLinger(errCh, func() {
		_ = plain.Close()
		_ = sec.conn.Close()
	}, linger)
}

func waitBidirectional(errCh <-chan error, closeAll func()) error {
	return waitBidirectionalWithLinger(errCh, closeAll, fxpHalfCloseLinger)
}

func waitBidirectionalWithLinger(errCh <-chan error, closeAll func(), halfCloseLinger time.Duration) error {
	first := <-errCh
	if first == nil {
		second := <-errCh
		if second != nil && !isClosedErr(second) {
			closeAll()
			return second
		}
		return nil
	}
	if !isClosedErr(first) {
		closeAll()
		return first
	}
	timer := time.NewTimer(halfCloseLinger)
	defer timer.Stop()
	select {
	case second := <-errCh:
		if second != nil && !isClosedErr(second) {
			closeAll()
			return second
		}
		return nil
	case <-timer.C:
		closeAll()
		if first != nil && !isClosedErr(first) {
			return first
		}
		return nil
	}
}

func copyPlainToSecure(dst *secureConn, src net.Conn, limiter *limiter, counter *atomic.Uint64) error {
	return copyPlainToSecureWithPolicy(dst, src, limiter, counter, nil, nil)
}

func copyPlainToSecureWithPolicy(dst *secureConn, src net.Conn, limiter *limiter, counter *atomic.Uint64, inspection *protocolguard.Inspection, onBlock func(string)) error {
	buf := getFXPByteBuffer(32 * 1024)
	defer putFXPByteBuffer(buf)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if proto, blocked := inspection.Client(chunk); blocked {
				if onBlock != nil {
					go onBlock(proto)
				}
				return fmt.Errorf("protocol blocked: %s", proto)
			}
			limiter.wait(n)
			if wErr := dst.writeFrame(chunk); wErr != nil {
				return wErr
			}
			if counter != nil {
				counter.Add(uint64(n))
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return dst.writeFrame(nil)
			}
			return err
		}
	}
}

func copySecureToPlain(dst net.Conn, src *secureConn, limiter *limiter, counter *atomic.Uint64) error {
	return copySecureToPlainWithPolicy(dst, src, limiter, counter, nil, nil)
}

func copySecureToPlainWithPolicy(dst net.Conn, src *secureConn, limiter *limiter, counter *atomic.Uint64, inspection *protocolguard.Inspection, onBlock func(string)) error {
	reader := &secureFrameReader{conn: src}
	defer reader.release()
	for {
		frame, err := reader.readFrame()
		if err != nil {
			if errors.Is(err, io.EOF) && !src.logicalFrames {
				return nil
			}
			return err
		}
		if len(frame) == 0 {
			closeWriteConn(dst)
			return nil
		}
		if proto, blocked := inspection.Server(frame); blocked {
			if onBlock != nil {
				go onBlock(proto)
			}
			return fmt.Errorf("protocol blocked: %s", proto)
		}
		limiter.wait(len(frame))
		if _, err := dst.Write(frame); err != nil {
			return err
		}
		if counter != nil {
			counter.Add(uint64(len(frame)))
		}
	}
}

type limiter struct {
	rate   int64
	burst  int64
	mu     sync.Mutex
	tokens float64
	last   time.Time
}

func newLimiter(rate int64) *limiter {
	limiter := &limiter{rate: rate}
	if rate > 0 {
		limiter.burst = rate
		if limiter.burst < 64*1024 {
			limiter.burst = 64 * 1024
		}
		limiter.tokens = float64(limiter.burst)
		limiter.last = time.Now()
	}
	return limiter
}

func (l *limiter) wait(n int) {
	_ = l.waitDone(nil, n)
}

func (l *limiter) waitDone(done <-chan struct{}, n int) bool {
	if l == nil || l.rate <= 0 || n <= 0 {
		return true
	}
	remaining := int64(n)
	for remaining > 0 {
		wanted := remaining
		if wanted > l.burst {
			wanted = l.burst
		}
		for {
			select {
			case <-done:
				return false
			default:
			}
			l.mu.Lock()
			now := time.Now()
			if l.last.IsZero() {
				l.last = now
			}
			if now.After(l.last) {
				l.tokens += now.Sub(l.last).Seconds() * float64(l.rate)
				if l.tokens > float64(l.burst) {
					l.tokens = float64(l.burst)
				}
				l.last = now
			}
			if l.tokens >= float64(wanted) {
				l.tokens -= float64(wanted)
				l.mu.Unlock()
				break
			}
			deficit := float64(wanted) - l.tokens
			waitFor := time.Duration(deficit * float64(time.Second) / float64(l.rate))
			if waitFor <= 0 {
				waitFor = time.Nanosecond
			}
			l.mu.Unlock()
			timer := time.NewTimer(waitFor)
			select {
			case <-timer.C:
			case <-done:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				return false
			}
		}
		remaining -= wanted
	}
	select {
	case <-done:
		return false
	default:
		return true
	}
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func newEntrySecureConn(conn net.Conn, cfg config) (*secureConn, error) {
	sec, err := newClientSecureConn(conn, cfg)
	if err == nil {
		return sec, nil
	}
	_ = conn.Close()
	return nil, err
}

func newExitSecureConn(conn net.Conn, cfg config) (*secureConn, error) {
	return newServerSecureConn(conn, cfg)
}

func newClientSecureConn(conn net.Conn, cfg config) (*secureConn, error) {
	if err := setFXPConnDeadline(conn, fxpHandshakeTimeout); err != nil {
		return nil, err
	}
	var err error
	conn, err = wrapV3Client(conn, cfg)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, fxpSaltSize)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	if _, err := writeFull(conn, salt); err != nil {
		return nil, err
	}
	sec, err := newSessionSecureConn(conn, cfg.Key, salt, true)
	if err != nil {
		return nil, err
	}
	hs, _ := json.Marshal(fxpHandshake{V: fxpHandshakeVersion, TS: time.Now().Unix(), TunnelID: cfg.TunnelID})
	if err := sec.writeFrame(hs); err != nil {
		return nil, err
	}
	ack, err := sec.readFrame()
	if err != nil {
		return nil, err
	}
	var reply fxpHandshake
	if err := json.Unmarshal(ack, &reply); err != nil || reply.V != fxpHandshakeVersion || reply.TunnelID != cfg.TunnelID {
		return nil, errors.New("fxp handshake rejected")
	}
	if err := clearFXPConnDeadline(conn); err != nil && !isClosedErr(err) {
		return nil, err
	}
	return sec, nil
}

func newServerSecureConn(conn net.Conn, cfg config) (*secureConn, error) {
	if err := setFXPConnDeadline(conn, fxpHandshakeTimeout); err != nil {
		return nil, err
	}
	var err error
	conn, err = wrapV3Server(conn, cfg)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, fxpSaltSize)
	if _, err := io.ReadFull(conn, salt); err != nil {
		return nil, err
	}
	var lenCipher [64]byte
	lenSize := 4 + 16
	if _, err := io.ReadFull(conn, lenCipher[:lenSize]); err != nil {
		return nil, err
	}
	sec, err := newSessionSecureConn(conn, cfg.Key, salt, false)
	if err != nil {
		return nil, err
	}
	n, err := sec.decryptFrameLength(0, lenCipher[:lenSize])
	if err != nil {
		return nil, err
	}
	dataCipher := getFXPByteBuffer(int(n) + sec.dataReadAEAD.Overhead())
	if _, err := io.ReadFull(conn, dataCipher); err != nil {
		putFXPByteBuffer(dataCipher)
		return nil, err
	}
	ack, err := sec.decryptFrameData(0, dataCipher)
	putFXPByteBuffer(dataCipher)
	if err != nil {
		return nil, err
	}
	// Do not let unauthenticated connections populate the replay cache.
	// The AEAD-authenticated first frame proves knowledge of the tunnel key;
	// Add remains atomic, so concurrent replays still admit only one request.
	if !fxpReplaySeen.Add(replayKey(cfg, salt)) {
		return nil, errors.New("fxp replay detected")
	}
	sec.readCounter = 1
	sec, err = finishServerHandshake(sec, cfg, ack)
	if err != nil {
		return nil, err
	}
	if err := clearFXPConnDeadline(conn); err != nil && !isClosedErr(err) {
		return nil, err
	}
	return sec, nil
}

func setFXPConnDeadline(conn net.Conn, timeout time.Duration) error {
	if conn == nil {
		return errors.New("fxp connection is nil")
	}
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return fmt.Errorf("set fxp connection deadline: %w", err)
	}
	return nil
}

func clearFXPConnDeadline(conn net.Conn) error {
	if conn == nil {
		return errors.New("fxp connection is nil")
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return fmt.Errorf("clear fxp connection deadline: %w", err)
	}
	return nil
}

func writeSecureHello(sec *secureConn, hello []byte) error {
	if sec == nil {
		return errors.New("fxp secure connection is nil")
	}
	if err := setFXPConnDeadline(sec.conn, fxpHelloTimeout); err != nil {
		return err
	}
	if err := sec.writeFrame(hello); err != nil {
		return err
	}
	if err := clearFXPConnDeadline(sec.conn); err != nil && !isClosedErr(err) {
		return err
	}
	return nil
}

func readSecureHello(sec *secureConn) ([]byte, error) {
	if sec == nil {
		return nil, errors.New("fxp secure connection is nil")
	}
	if err := setFXPConnDeadline(sec.conn, fxpHelloTimeout); err != nil {
		return nil, err
	}
	hello, err := sec.readFrame()
	if err != nil {
		return nil, err
	}
	if err := clearFXPConnDeadline(sec.conn); err != nil && !isClosedErr(err) {
		return nil, err
	}
	return hello, nil
}

func finishServerHandshake(sec *secureConn, cfg config, ack []byte) (*secureConn, error) {
	var hs fxpHandshake
	if err := json.Unmarshal(ack, &hs); err != nil || hs.V != fxpHandshakeVersion || hs.TunnelID != cfg.TunnelID {
		return nil, errors.New("fxp handshake rejected")
	}
	if hs.TS <= 0 {
		return nil, errors.New("fxp handshake rejected")
	}
	if ts := time.Unix(hs.TS, 0); time.Since(ts) > fxpHandshakeWindow || time.Until(ts) > fxpHandshakeWindow {
		log.Printf("fxp handshake clock skew tunnel=%d skew=%s; accepting because salt replay protection is independent of wall-clock sync", cfg.TunnelID, time.Since(ts))
	}
	reply, _ := json.Marshal(fxpHandshake{V: fxpHandshakeVersion, TS: time.Now().Unix(), TunnelID: cfg.TunnelID})
	if err := sec.writeFrame(reply); err != nil {
		return nil, err
	}
	return sec, nil
}

func newSessionSecureConn(conn net.Conn, key string, salt []byte, client bool) (*secureConn, error) {
	master := sha256.Sum256([]byte(key))
	material := blake3Derive(master[:], salt, fxpSessionInfo, fxpMasterContext, 128)
	c2sLen, err := newAEAD(material[0:32])
	if err != nil {
		return nil, err
	}
	c2sData, err := newAEAD(material[32:64])
	if err != nil {
		return nil, err
	}
	s2cLen, err := newAEAD(material[64:96])
	if err != nil {
		return nil, err
	}
	s2cData, err := newAEAD(material[96:128])
	if err != nil {
		return nil, err
	}
	sec := &secureConn{conn: conn, lengthAD: fxpLengthAD, payloadAD: fxpPayloadAD}
	if client {
		sec.lenWriteAEAD, sec.dataWriteAEAD = c2sLen, c2sData
		sec.lenReadAEAD, sec.dataReadAEAD = s2cLen, s2cData
		sec.writeDir, sec.readDir = fxpEntryToExit, fxpExitToEntry
	} else {
		sec.lenWriteAEAD, sec.dataWriteAEAD = s2cLen, s2cData
		sec.lenReadAEAD, sec.dataReadAEAD = c2sLen, c2sData
		sec.writeDir, sec.readDir = fxpExitToEntry, fxpEntryToExit
	}
	return sec, nil
}

func blake3Derive(secret, salt, context []byte, masterContext string, length int) []byte {
	material := make([]byte, 0, len(secret)+len(salt))
	material = append(material, secret...)
	material = append(material, salt...)
	keyMaterial := make([]byte, 32)
	blake3.DeriveKey(keyMaterial, masterContext, context)
	deriver := blake3.New(length, keyMaterial)
	_, _ = deriver.Write(material)
	out := make([]byte, length)
	reader := deriver.XOF()
	_, _ = io.ReadFull(reader, out)
	return out
}

func (c *secureConn) writeFrame(plain []byte) error {
	if c.logicalFrames {
		return c.writeV3LogicalFrame(plain)
	}
	return c.writeEncryptedFrame(plain)
}

func (c *secureConn) readFrame() ([]byte, error) {
	if c.logicalFrames {
		return c.readV3LogicalFrame()
	}
	return c.readEncryptedFrame()
}

func (c *secureConn) writeEncryptedFrame(plain []byte) error {
	if c == nil {
		return errors.New("nil secure connection")
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if len(plain) > fxpMaxFrame {
		return errors.New("frame too large")
	}
	counter := c.writeCounter
	var lenPlain [4]byte
	binary.BigEndian.PutUint32(lenPlain[:], uint32(len(plain)))
	wireSize := 4 + c.lenWriteAEAD.Overhead() + len(plain) + c.dataWriteAEAD.Overhead()
	wire := getFXPByteBuffer(wireSize)
	defer putFXPByteBuffer(wire)
	wire = wire[:0]
	var lenNonce [12]byte
	var dataNonce [12]byte
	fillFXPNonce(lenNonce[:], c.writeDir, counter, 0)
	fillFXPNonce(dataNonce[:], c.writeDir, counter, 1)
	wire = c.lenWriteAEAD.Seal(wire, lenNonce[:], lenPlain[:], c.lengthAD)
	wire = c.dataWriteAEAD.Seal(wire, dataNonce[:], plain, c.payloadAD)
	written, err := writeFull(c.conn, wire)
	if err != nil {
		return err
	}
	if written != len(wire) {
		return io.ErrShortWrite
	}
	c.writeCounter++
	return err
}

func (c *secureConn) readEncryptedFrame() ([]byte, error) {
	counter := c.readCounter
	c.readCounter++
	var lenCipher [64]byte
	lenSize := 4 + c.lenReadAEAD.Overhead()
	if lenSize > len(lenCipher) {
		return nil, errors.New("invalid encrypted frame length")
	}
	if _, err := io.ReadFull(c.conn, lenCipher[:lenSize]); err != nil {
		return nil, err
	}
	n, err := c.decryptFrameLength(counter, lenCipher[:lenSize])
	if err != nil {
		return nil, err
	}
	dataCipher := getFXPByteBuffer(int(n) + c.dataReadAEAD.Overhead())
	defer putFXPByteBuffer(dataCipher)
	if _, err := io.ReadFull(c.conn, dataCipher); err != nil {
		return nil, err
	}
	return c.decryptFrameData(counter, dataCipher)
}

func (c *secureConn) decryptFrameLength(counter uint64, lenCipher []byte) (uint32, error) {
	var nonce [12]byte
	var plain [4]byte
	fillFXPNonce(nonce[:], c.readDir, counter, 0)
	lenPlain, err := c.lenReadAEAD.Open(plain[:0], nonce[:], lenCipher, c.lengthAD)
	if err != nil {
		return 0, err
	}
	if len(lenPlain) != 4 {
		return 0, errors.New("invalid frame length")
	}
	n := binary.BigEndian.Uint32(lenPlain)
	if n > fxpMaxFrame || (c.maxReadFrame > 0 && n > c.maxReadFrame) {
		return 0, fmt.Errorf("invalid frame size %d", n)
	}
	return n, nil
}

func (c *secureConn) decryptFrameData(counter uint64, dataCipher []byte) ([]byte, error) {
	var nonce [12]byte
	fillFXPNonce(nonce[:], c.readDir, counter, 1)
	return c.dataReadAEAD.Open(nil, nonce[:], dataCipher, c.payloadAD)
}

func fxpNonce(direction uint32, counter uint64, kind byte) []byte {
	nonce := make([]byte, 12)
	fillFXPNonce(nonce, direction, counter, kind)
	return nonce
}

func fillFXPNonce(nonce []byte, direction uint32, counter uint64, kind byte) {
	if len(nonce) < 12 {
		return
	}
	binary.BigEndian.PutUint32(nonce[0:4], direction)
	binary.BigEndian.PutUint64(nonce[4:12], counter)
	nonce[3] ^= kind
}

func replayKey(cfg config, salt []byte) string {
	scope := fmt.Sprintf("%d:%d:%d:", cfg.TunnelID, cfg.RuleID, cfg.ListenPort)
	return scope + hex.EncodeToString(salt)
}

func newReplayCache(ttl time.Duration, max int) *replayCache {
	return &replayCache{ttl: ttl, max: max, seen: make(map[string]time.Time)}
}

func (c *replayCache) contains(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seen[key].After(time.Now())
}

func (c *replayCache) Add(key string) bool {
	return c.addAt(key, time.Now())
}

func (c *replayCache) addAt(key string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweepLocked(now)
	if expiresAt, ok := c.seen[key]; ok && expiresAt.After(now) {
		return false
	}
	expiresAt := now.Add(c.ttl)
	c.seen[key] = expiresAt
	heap.Push(&c.expiry, replayExpiry{key: key, expiresAt: expiresAt})
	for len(c.seen) > c.max {
		if !c.evictOldestLocked() {
			break
		}
	}
	return true
}

func (c *replayCache) sweepLocked(now time.Time) {
	for len(c.expiry) > 0 && !c.expiry[0].expiresAt.After(now) {
		entry := heap.Pop(&c.expiry).(replayExpiry)
		if expiresAt, ok := c.seen[entry.key]; ok && expiresAt.Equal(entry.expiresAt) {
			delete(c.seen, entry.key)
		}
	}
}

func (c *replayCache) evictOldestLocked() bool {
	for len(c.expiry) > 0 {
		entry := heap.Pop(&c.expiry).(replayExpiry)
		if expiresAt, ok := c.seen[entry.key]; ok && expiresAt.Equal(entry.expiresAt) {
			delete(c.seen, entry.key)
			return true
		}
	}
	return false
}

func probeDelay() {
	var b [1]byte
	_, _ = rand.Read(b[:])
	time.Sleep(time.Duration(150+int(b[0])%350) * time.Millisecond)
}

func remoteIP(addr net.Addr) string {
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

func reportProtocolBlock(cfg config, proto string) {
	if cfg.PanelURL == "" || cfg.Token == "" || cfg.RuleID <= 0 {
		log.Printf("protocol blocked rule=%d tunnel=%d protocol=%s", cfg.RuleID, cfg.TunnelID, proto)
		return
	}
	payload := map[string]any{
		"installationId": cfg.InstallationID,
		"ruleId":         cfg.RuleID,
		"tunnelId":       cfg.TunnelID,
		"sourcePort":     cfg.ListenPort,
		"protocol":       proto,
	}
	env, err := encryptEnvelope(payload, cfg.Token)
	if err != nil {
		log.Printf("protocol block encrypt failed: %v", err)
		return
	}
	body, _ := json.Marshal(env)
	resp, err := postFXPEncryptedPanelRequest(
		trafficHTTPClient,
		cfg.PanelURL,
		cfg.Token,
		"/api/agent/protocol-block",
		body,
	)
	if err != nil {
		log.Printf("protocol block report failed: %v", err)
		return
	}
	log.Printf("protocol block reported rule=%d tunnel=%d protocol=%s status=%s", cfg.RuleID, cfg.TunnelID, proto, resp.Status)
}

func encryptEnvelope(payload any, token string) (envelope, error) {
	return encryptEnvelopeAt(payload, token, time.Now().UnixMilli())
}

func encryptEnvelopeAt(payload any, token string, timestamp int64) (envelope, error) {
	plain, _ := json.Marshal(payload)
	keyEnc := sha256.Sum256([]byte(token + "|forwardx-agent-v1"))
	keyMac := sha256.Sum256([]byte(token + "|forwardx-agent-mac"))
	iv := make([]byte, aes.BlockSize)
	if _, err := rand.Read(iv); err != nil {
		return envelope{}, err
	}
	block, err := aes.NewCipher(keyEnc[:])
	if err != nil {
		return envelope{}, err
	}
	ct := make([]byte, len(plain))
	cipher.NewCTR(block, iv).XORKeyStream(ct, plain)
	mac := calcMAC(keyMac[:], iv, ct, timestamp)
	return envelope{
		V: 1, IV: hex.EncodeToString(iv), CT: hex.EncodeToString(ct),
		MAC: hex.EncodeToString(mac), TS: timestamp,
	}, nil
}

func calcMAC(key, iv, ct []byte, ts int64) []byte {
	buf := bytes.NewBufferString("v1")
	buf.Write(iv)
	buf.Write(ct)
	tsb := make([]byte, 8)
	binary.BigEndian.PutUint64(tsb, uint64(ts))
	buf.Write(tsb)
	m := hmac.New(sha256.New, key)
	m.Write(buf.Bytes())
	return m.Sum(nil)
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func writeFull(w io.Writer, b []byte) (int, error) {
	written := 0
	for written < len(b) {
		n, err := w.Write(b[written:])
		written += n
		if err != nil {
			return written, err
		}
		if n == 0 {
			return written, io.ErrShortWrite
		}
	}
	return written, nil
}

func isClosedErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrClosedPipe) || errors.Is(err, net.ErrClosed) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "use of closed network connection") ||
		strings.Contains(msg, "connection reset by peer") ||
		strings.Contains(msg, "broken pipe")
}
