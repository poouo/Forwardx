package main

import (
	"context"
	"errors"
	"math/rand/v2"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type chainExitTarget struct {
	HostID     int    `json:"hostId"`
	TargetIP   string `json:"targetIp"`
	TargetPort int    `json:"targetPort"`
}

func (t chainExitTarget) address() string {
	return net.JoinHostPort(strings.Trim(t.TargetIP, "[]"), strconv.Itoa(t.TargetPort))
}

type chainExitSpec struct {
	Strategy string            `json:"strategy"`
	Targets  []chainExitTarget `json:"targets"`
}

type chainExitStats struct {
	retry   time.Time
	latency time.Duration
	sampled time.Time
}

type chainExitSelector struct {
	mu       sync.Mutex
	strategy string
	targets  []chainExitTarget
	stats    [2]map[chainExitTarget]chainExitStats
	next     [2]uint64
}

func (s *chainExitSelector) update(rule guardRule) {
	s.mu.Lock()
	defer s.mu.Unlock()
	spec := rule.ChainExitPool
	s.strategy = spec.Strategy
	s.targets = nil
	var stats [2]map[chainExitTarget]chainExitStats
	for i := range stats {
		stats[i] = make(map[chainExitTarget]chainExitStats)
	}
	for _, t := range spec.Targets {
		if t.HostID <= 0 || t.TargetIP == "" || t.TargetPort <= 0 || t.TargetPort > 65535 {
			continue
		}
		if _, ok := stats[0][t]; ok {
			continue
		}
		rule.TargetIP, rule.TargetPort = t.TargetIP, t.TargetPort
		if protocolGuardTargetsOwnListener(rule) {
			continue
		}
		for i := range stats {
			stats[i][t] = s.stats[i][t]
		}
		s.targets = append(s.targets, t)
		if s.strategy == "none" {
			break
		}
	}
	s.stats = stats
}

func (s *chainExitSelector) available(t chainExitTarget) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	stat, ok := s.stats[1][t]
	return ok && !time.Now().Before(stat.retry)
}

func (s *chainExitSelector) report(t chainExitTarget, network int, elapsed time.Duration, failed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, ok := s.stats[network][t]
	if !ok {
		return
	}
	if failed {
		st.retry = time.Now().Add(10 * time.Second)
	} else {
		st.retry = time.Time{}
		if elapsed > 0 {
			if st.latency > 0 {
				elapsed = (st.latency*3 + elapsed) / 4
			}
			st.latency, st.sampled = elapsed, time.Now()
		}
	}
	s.stats[network][t] = st
}

// TCP and UDP keep independent rotation and health. A UDP connect is not
// a latency sample: measure the first reply of a newly established session.
func (s *chainExitSelector) candidates(network int, source string) []chainExitTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	var targets []chainExitTarget
	for _, t := range s.targets {
		if !now.Before(s.stats[network][t].retry) {
			targets = append(targets, t)
		}
	}
	n := len(targets)
	if n < 2 {
		return targets
	}
	first := 0
	switch s.strategy {
	case "round_robin":
		first = int(s.next[network] % uint64(n))
		s.next[network]++
	case "random":
		first = rand.IntN(n)
	case "ip_hash":
		first = failoverHashIndex(source, n)
	case "latency":
		score := func(i int) time.Duration {
			st := s.stats[network][targets[i]]
			if now.Sub(st.sampled) > time.Minute {
				return 0
			}
			if st.latency == 0 {
				return 30 * time.Second
			}
			return st.latency
		}
		sort.SliceStable(targets, func(i, j int) bool { return score(i) < score(j) })
		// Avoid choosing the same unmeasured UDP branch for every one-way flow.
		t := targets[0]
		st := s.stats[network][t]
		if now.Sub(st.sampled) > time.Minute {
			st.sampled = now
			st.latency = 0
			s.stats[network][t] = st
		}
	}
	return append(targets[first:], targets[:first]...)
}

func (s *protocolGuardServer) dialGuard(ctx context.Context, addr net.Addr, source string, udp bool) (net.Conn, chainExitTarget, error) {
	d := guardBackendDialer(s.rule, addr, udp)
	network, index := "tcp", 0
	if udp {
		network, index = "udp", 1
	}
	if s.exits == nil {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(s.rule.TargetIP, strconv.Itoa(s.rule.TargetPort)))
		return conn, chainExitTarget{}, err
	}
	if source == "" {
		source, _, _ = net.SplitHostPort(addr.String())
	}
	d.Timeout = 3 * time.Second
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var last error
	for _, t := range s.exits.candidates(index, source) {
		if ctx.Err() != nil {
			return nil, chainExitTarget{}, ctx.Err()
		}
		start := time.Now()
		conn, err := d.DialContext(ctx, network, t.address())
		if err == nil {
			if !udp {
				s.exits.report(t, index, time.Since(start), false)
			}
			return conn, t, nil
		}
		last = err
		if ctx.Err() == nil {
			s.exits.report(t, index, 0, true)
		}
	}
	if last == nil {
		last = errors.New("no healthy chain exit")
	}
	return nil, chainExitTarget{}, last
}
