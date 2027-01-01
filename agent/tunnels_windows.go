package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Only the packaged engines are executed. The panel supplies typed tunnel
// settings, never executable names, paths, command lines or script bodies.
type windowsGost struct {
	Mode    string              `json:"mode"`
	Address string              `json:"address"`
	Target  string              `json:"target"`
	Auth    windowsAuth         `json:"auth"`
	Hops    []windowsGostHop    `json:"hops,omitempty"`
	Reverse *windowsReverseGost `json:"reverse,omitempty"`
	UDP     map[string]any      `json:"udp"`
}
type windowsLink struct {
	FXP       *fxpSpec       `json:"fxp"`
	Gost      *windowsGost   `json:"gost"`
	WireGuard *wireGuardSpec `json:"wireGuard"`
}
type windowsExit struct {
	EntryService bool         `json:"entryService"`
	Passive      bool         `json:"passive"`
	TunnelID     int          `json:"tunnelId"`
	SourcePort   int          `json:"sourcePort"`
	ForwardType  string       `json:"forwardType"`
	Op           string       `json:"op"`
	Running      bool         `json:"running"`
	IssuedAt     int64        `json:"issuedAt"`
	Unsupported  string       `json:"unsupported"`
	Link         *windowsLink `json:"link"`
}
type windowsLane struct {
	RuleID   int
	Protocol string
	Link     *windowsLink
}
type windowsTunnel struct {
	Endpoint    *windowsLink
	ID          int
	ExitPort    int
	ForwardType string
	Lanes       []windowsLane
}

func (link *windowsLink) valid(id, rule int) bool {
	if link == nil || (link.FXP == nil) == (link.Gost == nil) {
		return false
	}
	if g := link.Gost; g != nil {
		switch g.Mode {
		case "tls", "wss", "tcp", "mtls", "mwss", "mtcp":
		default:
			return false
		}
		if link.WireGuard != nil || g.Auth.Username == "" || g.Auth.Password == "" {
			return false
		}
		if r := g.Reverse; r != nil {
			if r.Endpoint == "" || r.Health == "" || (!r.Entry && (rule > 0 || r.PrivateKey != "")) {
				return false
			}
			for _, route := range r.Routes {
				if route.ID == "" || (route.Protocol != "tcp" && route.Protocol != "udp") || (!r.Entry && route.Target == "") {
					return false
				}
			}
			return true
		}
		for _, hop := range g.Hops {
			if len(hop.Nodes) == 0 {
				return false
			}
			for _, node := range hop.Nodes {
				if node.Addr == "" || node.Connector.Type != "relay" || node.Dialer.Type != g.Mode || node.Connector.Auth.Password == "" {
					return false
				}
			}
		}
		return rule == 0 || (g.Address != "" && g.Target != "")
	}
	f := link.FXP
	if f.TunnelID != id || f.RuleID != rule || f.Key == "" || f.ControlSocket != "" || f.Token != "" || f.PanelURL != "" || f.ListenHost != "" {
		return false
	}
	if f.Reverse {
		if f.ReverseConnectHost == "" || f.TransportVersion == "v2" || link.WireGuard != nil {
			return false
		}
		if rule == 0 {
			if f.Role != "reverse-exit" || f.ReverseConnectPort < 1 || f.ReverseConnectPort > 65535 {
				return false
			}
			for _, r := range f.Entries {
				if r.RuleID <= 0 || r.TunnelID != id || r.Role != "entry" || r.TargetIP == "" || r.TargetPort < 1 || r.TargetPort > 65535 || r.ControlSocket != "" || r.Token != "" || r.PanelURL != "" || len(r.Entries) > 0 {
					return false
				}
			}
		} else if f.Role != "entry" || len(f.Entries) > 0 || f.ReverseListenPort < 1 || f.ReverseListenPort > 65535 {
			return false
		}
	} else if len(f.Entries) > 0 || (rule == 0 && f.Role != "exit" && f.Role != "relay") || (rule > 0 && f.Role != "entry") {
		return false
	}
	switch f.TransportVersion {
	case "v2":
		return link.WireGuard != nil && link.WireGuard.TunnelID == id
	case "v1", "v2udp", "v3":
		return link.WireGuard == nil
	default:
		return false
	}
}

// Heartbeats own this map. The waiter only closes done and requests a refresh.
type windowsChild struct {
	files     []string
	running   atomic.Bool
	signature [32]byte
	cmd       *exec.Cmd
	done      chan struct{}
	path      string
	ports     map[int]int
	ref       string
	exit      localRuntimeTunnelState
}

var windowsChildren = map[int]*windowsChild{}
var windowsPeers = map[int]*wireGuardRuntime{}

func (c *windowsChild) alive() bool {
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}
func (c *windowsChild) stop(id int) {
	c.running.Store(false)
	if c.cmd != nil && c.cmd.Process != nil && c.alive() {
		_ = c.cmd.Process.Kill()
		<-c.done
	}
	for _, path := range c.files {
		_ = os.Remove(path)
	}
	if c.path != "" {
		_ = os.Remove(c.path)
	}
	if c.ref != "" {
		releaseWireGuardRuntimeRef(id, c.ref)
	}
}
func windowsExits() []localRuntimeTunnelState {
	exits := []localRuntimeTunnelState{}
	for _, c := range windowsChildren {
		if c.exit.TunnelID > 0 && c.alive() {
			exits = append(exits, c.exit)
		}
	}
	return exits
}

// A non-inheritable job handle lives for the entire Agent process. Windows
// then releases every inherited engine if the service crashes or is killed.
func windowsEngineJob() error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err == nil {
		err = windows.AssignProcessToJobObject(job, windows.CurrentProcess())
	}
	if err != nil {
		windows.CloseHandle(job)
	}
	return err
}

// Check ownership, not just reachability: a different process may already
// own this port. The IPv4/IPv6 rows are MIB_{TCP,UDP}[6]ROW_OWNER_PID.
var windowsIPHelper = windows.NewLazySystemDLL("iphlpapi.dll")
var windowsTCPTable = windowsIPHelper.NewProc("GetExtendedTcpTable")
var windowsUDPTable = windowsIPHelper.NewProc("GetExtendedUdpTable")

func windowsOwnedPorts(pid int, tcp bool) map[int]bool {
	ports := map[int]bool{}
	for _, family := range []int{windows.AF_INET, windows.AF_INET6} {
		proc, class, row, offset := windowsUDPTable, 1, 12, 4
		if tcp {
			proc, class, row, offset = windowsTCPTable, 3, 24, 8
		}
		if family == windows.AF_INET6 {
			row, offset = 28, 20
			if tcp {
				row = 56
			}
		}
		size := uint32(16384)
		for tries := 0; tries < 3 && size >= 4 && size <= 64<<20; tries++ {
			buf := make([]byte, size)
			result, _, _ := proc.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0, uintptr(family), uintptr(class), 0)
			if result == uintptr(windows.ERROR_INSUFFICIENT_BUFFER) {
				continue
			}
			if result != 0 {
				break
			}
			n := int(binary.LittleEndian.Uint32(buf))
			for pos := 4; n > 0 && pos+row <= len(buf); pos += row {
				n--
				if int(binary.LittleEndian.Uint32(buf[pos+row-4:])) == pid {
					ports[int(binary.BigEndian.Uint16(buf[pos+offset:]))] = true
				}
			}
			break
		}
	}
	return ports
}
func (c *windowsChild) ready(want map[int]string) bool {
	pid := c.cmd.Process.Pid
	tcp, udp := windowsOwnedPorts(pid, true), windowsOwnedPorts(pid, false)
	for port, proto := range want {
		if (proto != "udp" && !tcp[port]) || (proto != "tcp" && !udp[port]) {
			return false
		}
	}
	return c.alive()
}

func windowsLocalPort(reserved map[int]bool) (int, error) {
	for i := 0; i < 32; i++ {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return 0, err
		}
		port := ln.Addr().(*net.TCPAddr).Port
		udp, err := net.ListenPacket("udp4", ln.Addr().String())
		ln.Close()
		if err != nil {
			continue
		}
		udp.Close()
		if !reserved[port] {
			reserved[port] = true
			return port, nil
		}
	}
	return 0, errors.New("no internal tunnel port available")
}

type windowsGostHop struct {
	Name     string `json:"name"`
	Selector *struct {
		Strategy    string `json:"strategy"`
		MaxFails    int    `json:"maxFails"`
		FailTimeout string `json:"failTimeout"`
	} `json:"selector,omitempty"`
	Nodes []struct {
		Name      string `json:"name"`
		Addr      string `json:"addr"`
		Connector struct {
			Type     string      `json:"type"`
			Auth     windowsAuth `json:"auth"`
			Metadata struct {
				NoDelay bool `json:"nodelay"`
			} `json:"metadata"`
		} `json:"connector"`
		Dialer struct {
			Type string `json:"type"`
		} `json:"dialer"`
	} `json:"nodes"`
}
type windowsAuth struct {
	Username string `json:"username"`
	Password string `json:"password"`
}
type windowsReverseGost struct {
	Entry       bool   `json:"entry"`
	Endpoint    string `json:"endpoint"`
	Health      string `json:"health"`
	Certificate string `json:"certificate"`
	PrivateKey  string `json:"privateKey"`
	Routes      []struct {
		ID       string `json:"id"`
		Protocol string `json:"protocol"`
		Target   string `json:"target"`
	} `json:"routes"`
}

func windowsReverseFiles(id int) (string, string) {
	base := filepath.Join(trafficStateDir, fmt.Sprintf("gost-reverse-%d", id))
	return base + ".pem", base + ".key"
}

func windowsReverseChain(g *windowsGost, name, id, ca string) any {
	dialer := map[string]any{"type": g.Mode}
	if g.Mode != "tcp" {
		dialer["tls"] = map[string]any{"caFile": ca, "secure": true, "serverName": "forwardx-reverse.invalid"}
	}
	node := map[string]any{"name": name + "-node", "addr": g.Reverse.Endpoint, "dialer": dialer,
		"connector": map[string]any{"type": "tunnel", "auth": g.Auth, "metadata": map[string]any{
			"tunnel.id": id, "connectTimeout": "5s", "mux.keepaliveInterval": "5s", "mux.keepaliveTimeout": "15s",
		}}}
	return map[string]any{"name": name, "hops": []any{map[string]any{"name": name + "-hop", "nodes": []any{node}}}}
}

func windowsGostConfig(t windowsTunnel, c *windowsChild) (any, error) {
	services, chains := []any{}, []any{}
	cert, key := windowsReverseFiles(t.ID)
	if t.Endpoint != nil {
		g := t.Endpoint.Gost
		listener := map[string]any{"type": g.Mode}
		handler := map[string]any{"type": "relay", "auth": g.Auth, "metadata": map[string]bool{"nodelay": true}}
		if r := g.Reverse; r != nil {
			if g.Mode != "tcp" {
				if r.Certificate == "" || (r.Entry && r.PrivateKey == "") {
					return nil, errors.New("missing reverse TLS material")
				}
				c.files = append(c.files, cert)
				if err := writeConfigFileAtomic(cert, []byte(r.Certificate)); err != nil {
					return nil, err
				}
				if r.Entry {
					c.files = append(c.files, key)
					if err := writeConfigFileAtomic(key, []byte(r.PrivateKey)); err != nil {
						return nil, err
					}
					listener["tls"] = map[string]string{"certFile": cert, "keyFile": key}
				}
			}
			if r.Entry {
				handler = map[string]any{"type": "tunnel", "auth": g.Auth, "metadata": map[string]any{
					"tunnel.direct": true, "mux.keepaliveInterval": "5s", "mux.keepaliveTimeout": "15s", "readTimeout": "10s"}}
			} else {
				register := func(id, proto, target string) {
					name := "back-" + id
					chains = append(chains, windowsReverseChain(g, name, id, cert))
					service := map[string]any{"name": name, "addr": "127.0.0.1:0", "listener": map[string]string{"type": "r" + proto, "chain": name}}
					if target == "" {
						service["handler"] = map[string]any{"type": "tunnel", "auth": g.Auth}
					} else {
						service["handler"] = map[string]string{"type": proto}
						service["forwarder"] = map[string]any{"nodes": []any{map[string]string{"name": "target", "addr": target}}}
					}
					services = append(services, service)
				}
				register(r.Health, "tcp", "")
				for _, route := range r.Routes {
					register(route.ID, route.Protocol, route.Target)
				}
			}
		}
		if t.ExitPort > 0 {
			services = append(services, map[string]any{"name": fmt.Sprintf("endpoint-%d", t.ID), "addr": fmt.Sprintf(":%d", t.ExitPort), "handler": handler, "listener": listener})
		}
	}
	for _, lane := range t.Lanes {
		g := lane.Link.Gost
		name := strconv.Itoa(lane.RuleID)
		base := "chain-" + name
		if g.Reverse == nil {
			if len(g.Hops) > 0 {
				chains = append(chains, map[string]any{"name": base, "hops": g.Hops})
			} else {
				relay := map[string]any{"type": "relay", "auth": g.Auth, "metadata": map[string]bool{"nodelay": true}}
				node := map[string]any{"name": "exit-" + name, "addr": g.Address, "connector": relay, "dialer": map[string]string{"type": g.Mode}}
				chains = append(chains, map[string]any{"name": base, "hops": []any{map[string]any{"name": "hop-" + name, "nodes": []any{node}}}})
			}
		}
		for _, proto := range []string{"tcp", "udp"} {
			if lane.Protocol != "both" && lane.Protocol != proto {
				continue
			}
			chain := base
			target := map[string]any{"name": "target-" + name, "addr": g.Target,
				"connector": map[string]string{"type": proto}, "dialer": map[string]string{"type": proto}}
			if g.Reverse != nil {
				if t.Endpoint == nil || t.Endpoint.Gost == nil || t.Endpoint.Gost.Reverse == nil || !t.Endpoint.Gost.Reverse.Entry {
					return nil, errors.New("reverse entry missing listener")
				}
				chain += "-" + proto
				id := ""
				for _, route := range g.Reverse.Routes {
					if route.Protocol == proto {
						id = route.ID
					}
				}
				if id == "" {
					return nil, errors.New("missing reverse route")
				}
				chains = append(chains, windowsReverseChain(g, chain, id, cert))
				target = map[string]any{"name": "target-" + name, "addr": "127.0.0.1:1"}
			}
			listener := map[string]any{"type": proto}
			if proto == "udp" {
				listener["metadata"] = g.UDP
			}
			handler := map[string]any{"type": proto, "chain": chain}
			service := map[string]any{
				"name": "rule-" + name + "-" + proto, "addr": fmt.Sprintf("127.0.0.1:%d", c.ports[lane.RuleID]),
				"listener": listener, "handler": handler,
				"forwarder": map[string]any{"nodes": []any{target}},
			}
			retries := 0
			for _, hop := range g.Hops {
				retries = max(retries, len(hop.Nodes)-1)
			}
			if retries > 0 {
				handler["retries"] = retries
				service["metadata"] = map[string]any{"dialTimeout": "3s"}
			}
			services = append(services, service)
		}
	}
	return map[string]any{"services": services, "chains": chains}, nil
}

func (t windowsTunnel) first() *windowsLink {
	if t.Endpoint != nil {
		return t.Endpoint
	}
	return t.Lanes[0].Link
}

func windowsFXPConfig(t windowsTunnel, c *windowsChild) (fxpSpec, error) {
	spec := *t.first().FXP
	if t.Endpoint == nil {
		spec.Role = "entry-group"
		if spec.Reverse {
			spec.Role = "reverse-entry-group"
		}
		spec.RuleID = 0
		spec.Entries = nil
		for _, lane := range t.Lanes {
			entry := *lane.Link.FXP
			entry.ListenHost = "127.0.0.1"
			entry.ListenPort = c.ports[lane.RuleID]
			entry.Protocol = lane.Protocol
			spec.Entries = append(spec.Entries, entry)
		}
	}
	spec = normalizeFXPSpec(spec)
	if t.first().WireGuard != nil {
		c.ref = fmt.Sprintf("windows-%d", t.ID)
		return prepareFXPWireGuard(spec, c.ref)
	}
	return spec, nil
}

func startWindowsTunnel(t windowsTunnel, signature [32]byte, reserved map[int]bool) (*windowsChild, error) {
	c := &windowsChild{signature: signature, ports: map[int]int{}, done: make(chan struct{})}
	started := false
	defer func() {
		if !started {
			c.stop(t.ID)
		}
	}()
	want := map[int]string{}
	first := t.first()
	if t.Endpoint != nil {
		c.exit = localRuntimeTunnelState{TunnelID: t.ID, Port: t.ExitPort, ForwardType: t.ForwardType, Ready: true}
		if t.ExitPort > 0 {
			want[t.ExitPort] = "tcp"
		}
		if first.FXP != nil {
			c.exit.TransportVersion = first.FXP.TransportVersion
			if t.ExitPort > 0 {
				want[t.ExitPort] = "both"
			}
		}
	} else if first.FXP != nil && first.FXP.Reverse {
		want[first.FXP.ReverseListenPort] = "tcp"
	}
	for _, lane := range t.Lanes {
		port, err := windowsLocalPort(reserved)
		if err != nil {
			return nil, err
		}
		c.ports[lane.RuleID] = port
		want[port] = lane.Protocol
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	engine, flag := "forwardx-runtime.exe", "-C"
	var config any
	if first.FXP != nil {
		engine, flag = "forwardx-fxp.exe", "-config"
		config, err = windowsFXPConfig(t, c)
		if err != nil {
			return nil, err
		}
	} else {
		config, err = windowsGostConfig(t, c)
		if err != nil {
			return nil, err
		}
	}
	data, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	// Keep secrets in the protected service directory, never on the command line.
	c.path = filepath.Join(trafficStateDir, fmt.Sprintf("windows-tunnel-%d.json", t.ID))
	if err = writeConfigFileAtomic(c.path, data); err != nil {
		return nil, err
	}
	c.cmd = exec.Command(filepath.Join(filepath.Dir(exe), engine), flag, c.path)
	c.cmd.Dir = filepath.Dir(activeConfigPath)
	c.cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	detachProbe := func() {}
	if first.FXP != nil && first.FXP.Reverse && t.Endpoint == nil {
		detachProbe = attachReverseProbe(c.cmd, t.ID, first.FXP.ReverseListenPort)
	}
	if err = c.cmd.Start(); err != nil {
		detachProbe()
		return nil, err
	}
	go func() {
		defer detachProbe()
		err := c.cmd.Wait()
		close(c.done)
		if c.running.Load() {
			logf("Windows tunnel %d exited: %v", t.ID, err)
			wakeHeartbeat()
		}
	}()
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-c.done:
			return nil, fmt.Errorf("%s exited before binding tunnel %d", engine, t.ID)
		case <-time.After(60 * time.Millisecond):
		}
		if c.ready(want) {
			c.running.Store(true)
			started = true
			return c, nil
		}
	}
	return nil, fmt.Errorf("%s did not bind tunnel %d", engine, t.ID)
}

// All external entry sockets remain native guards. The private tunnel engines
// share a process per tunnel; only the guard bills bytes and admits clients.
func reconcileWindowsTunnels(plan *windowsPlan, failed map[int]string) error {
	tunnels := map[int]*windowsTunnel{}
	reserved := map[int]bool{}
	ids := map[int]bool{}
	entryServices := map[int]bool{}
	for _, b := range plan.Bridges {
		reserved[b.ListenPort] = true
	}
	for _, x := range plan.Exits {
		if x.TunnelID <= 0 || ids[x.TunnelID] || (x.Op != "remove" && x.Op != "apply") {
			return errors.New("invalid Windows exit")
		}
		ids[x.TunnelID] = true
		if x.Op == "remove" || x.Unsupported != "" {
			continue
		}
		if x.EntryService {
			entryServices[x.TunnelID] = true
			if x.SourcePort < 1 || x.SourcePort > 65535 {
				return errors.New("invalid tunnel entry port")
			}
			if x.Passive {
				continue
			}
			if x.Link == nil || x.Link.Gost == nil {
				return errors.New("invalid entry service")
			}
		}
		if x.SourcePort < 0 || x.SourcePort > 65535 || !x.Link.valid(x.TunnelID, 0) || (x.Link.FXP != nil && x.Link.FXP.ListenPort != x.SourcePort) {
			return errors.New("invalid Windows tunnel listener")
		}
		reverseExit := (x.Link.FXP != nil && x.Link.FXP.Reverse) || (x.Link.Gost != nil && x.Link.Gost.Reverse != nil && !x.Link.Gost.Reverse.Entry)
		if (x.SourcePort == 0) != reverseExit {
			return errors.New("invalid Windows tunnel endpoint direction")
		}
		reserved[x.SourcePort] = true
		tunnels[x.TunnelID] = &windowsTunnel{ID: x.TunnelID, ExitPort: x.SourcePort, ForwardType: x.ForwardType, Endpoint: x.Link}
	}
	for _, r := range plan.Rules {
		if r.Op == "remove" || r.Unsupported != "" {
			continue
		}
		reserved[r.ListenPort] = true
		if r.Link != nil && r.Link.FXP != nil && r.Link.FXP.Reverse {
			reserved[r.Link.FXP.ReverseListenPort] = true
		}
		if r.TunnelID == 0 {
			if r.Link != nil {
				return errors.New("unexpected tunnel configuration")
			}
			continue
		}
		if ids[r.TunnelID] && !entryServices[r.TunnelID] {
			return errors.New("conflicting Windows tunnel roles")
		}
		if r.TunnelID < 0 || !r.Link.valid(r.TunnelID, r.RuleID) {
			return errors.New("missing or invalid Windows tunnel link")
		}
		t := tunnels[r.TunnelID]
		if t == nil {
			t = &windowsTunnel{ID: r.TunnelID}
			tunnels[r.TunnelID] = t
		}
		if (len(t.Lanes) > 0 || t.Endpoint != nil) && (t.first().FXP == nil) != (r.Link.FXP == nil) {
			return errors.New("conflicting Windows tunnel engines")
		}
		t.Lanes = append(t.Lanes, windowsLane{r.RuleID, r.Protocol, r.Link})
	}
	peers := map[int]wireGuardSpec{}
	for _, peer := range plan.ProbePeers {
		if peer.ListenPort < 0 || peer.ListenPort > 65535 || peer.TunnelID <= 0 || peers[peer.TunnelID].TunnelID != 0 || tunnels[peer.TunnelID] != nil {
			return errors.New("invalid WireGuard probe peer")
		}
		if _, err := normalizeWireGuardSpec(peer); err != nil {
			return err
		}
		peers[peer.TunnelID] = peer
	}
	signatures := map[int][32]byte{}
	for id, t := range tunnels {
		sort.Slice(t.Lanes, func(i, j int) bool { return t.Lanes[i].RuleID < t.Lanes[j].RuleID })
		data, err := json.Marshal(t)
		if err != nil {
			return err
		}
		signatures[id] = sha256.Sum256(data)
		if spec := t.first().WireGuard; spec != nil {
			peers[id] = *spec
		}
	}
	for id, c := range windowsChildren {
		if !c.alive() || c.signature != signatures[id] {
			c.stop(id)
			delete(windowsChildren, id)
		} else {
			for _, port := range c.ports {
				reserved[port] = true
			}
		}
	}
	// Peers belong to the tunnel, not the FXP process. Keep the session
	// alive across rule edits and transitions between probing and forwarding.
	const owner = "windows-tunnel"
	for id := range windowsPeers {
		if _, wanted := peers[id]; !wanted {
			stopWireGuardRuntimeOnly(id)
			removePersistedWireGuardSpec(id)
			delete(windowsPeers, id)
		}
	}
	for id, peer := range peers {
		if !wireGuardRuntimeReady(id, &peer) {
			if err := applyWireGuardRuntime(peer); err != nil {
				failed[id] = err.Error()
				logf("Windows WireGuard tunnel %d: %v", id, err)
				continue
			}
		}
		wireGuardRuntimesMu.RLock()
		current := wireGuardRuntimes[id]
		wireGuardRuntimesMu.RUnlock()
		if current == nil || current != windowsPeers[id] {
			held, ok, err := tryAcquireWireGuardRuntimeRef(id, owner)
			if err != nil || !ok {
				failed[id] = "Windows WireGuard peer unavailable"
				continue
			}
			windowsPeers[id] = held
		}
	}
	for id, t := range tunnels {
		if windowsChildren[id] != nil || failed[id] != "" {
			continue
		}
		child, err := startWindowsTunnel(*t, signatures[id], reserved)
		if err != nil {
			failed[id] = err.Error()
			continue
		}
		windowsChildren[id] = child
	}
	for i := range plan.Rules {
		r := &plan.Rules[i]
		if r.TunnelID == 0 || r.Op == "remove" || r.Unsupported != "" {
			continue
		}
		c := windowsChildren[r.TunnelID]
		if c == nil || c.ports[r.RuleID] == 0 {
			r.Unsupported = failed[r.TunnelID]
			if r.Unsupported == "" {
				r.Unsupported = "Windows tunnel listener unavailable"
			}
			continue
		}
		r.guardRule.hashLoopback = r.SourceHash
		r.upstreamIP, r.upstreamPort = r.TargetIP, r.TargetPort
		r.TargetIP, r.TargetPort = "127.0.0.1", c.ports[r.RuleID]
	}
	return nil
}
