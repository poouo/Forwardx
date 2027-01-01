package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Private IPC to the child handling this entry. A successful local TCP dial
// only confirms a listener, not a registered and responsive remote exit.
type reverseProbePipe struct {
	input   io.WriteCloser
	serial  sync.Mutex
	replies chan string
	ready   atomic.Bool
	partial string
}

var reverseProbePipes sync.Map

func (p *reverseProbePipe) Write(b []byte) (int, error) {
	p.partial += string(b)
	for {
		line, tail, ok := strings.Cut(p.partial, "\n")
		if !ok {
			break
		}
		p.partial = tail
		if strings.TrimSpace(line) == "ready" {
			p.ready.Store(true)
			continue
		}
		select {
		case p.replies <- strings.TrimSpace(line):
		default:
		}
	}
	if len(p.partial) > 128 {
		p.partial = ""
	}
	return len(b), nil
}

func attachReverseProbe(cmd *exec.Cmd, tunnelID, port int) func() {
	input, err := cmd.StdinPipe()
	if err != nil {
		return func() {}
	}
	p := &reverseProbePipe{input: input, replies: make(chan string, 4)}
	cmd.Stdout = p
	cmd.Env = append(os.Environ(), "FORWARDX_REVERSE_PROBE=1")
	key := [2]int{tunnelID, port}
	reverseProbePipes.Store(key, p)
	return func() { reverseProbePipes.CompareAndDelete(key, p); _ = input.Close() }
}

func probeReverseFXP(tunnelID, port int, timeout time.Duration) probeMeasurement {
	result := probeMeasurement{ProbeCount: 1}
	v, ok := reverseProbePipes.Load([2]int{tunnelID, port})
	if !ok {
		return result
	}
	p := v.(*reverseProbePipe)
	if !p.ready.Load() {
		return result
	}
	p.serial.Lock()
	defer p.serial.Unlock()
	start := time.Now()
	id := fmt.Sprint(start.UnixNano())
	if _, err := fmt.Fprintln(p.input, id); err != nil {
		return result
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		select {
		case reply := <-p.replies:
			if reply == id+" ok" {
				result.Reachable = true
				result.LatencyMs = max(1, int(time.Since(start).Milliseconds()))
				result.ProbeSuccesses = 1
				return result
			}
			if reply == id+" failed" {
				return result
			}
		case <-deadline.C:
			return result
		}
	}
}
