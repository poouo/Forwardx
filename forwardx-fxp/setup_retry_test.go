package main

import (
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

func TestSetupRetryBeforePayload(t *testing.T) {
	selector := newExitEndpointSelector([]exitEndpoint{{Host: "first", Port: 443}, {Host: "second", Port: 443}}, exitEndpoint{}, "fallback")
	var attempts []string
	received := make(chan []byte, 1)
	var peer net.Conn
	defer func() {
		if peer != nil {
			peer.Close()
		}
	}()
	dial := func(host string, port int, cfg config, ignored *exitEndpointSelector, key string) (net.Conn, *secureConn, error) {
		attempts = append(attempts, host)
		local, remote := net.Pipe()
		if host == "first" {
			local.Close()
			remote.Close()
		} else {
			peer = remote
			go func() {
				frame, _ := (&secureConn{conn: remote, logicalFrames: true}).readFrame()
				received <- frame
				remote.Close()
			}()
		}
		return local, &secureConn{conn: local, logicalFrames: true}, nil
	}
	conn, _, endpoint, err := dialSelectedSetup(selector, config{}, "client", func(sec *secureConn) error { return writeSecureHello(sec, []byte("hello-only")) }, dial)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if len(attempts) != 2 || endpoint.Host != "second" {
		t.Fatalf("attempts=%v endpoint=%v", attempts, endpoint)
	}
	// Both endpoints deliberately use the same port: reporting must not pick the first by port.
	if frame := <-received; string(frame) != "hello-only" {
		t.Fatalf("unexpected setup bytes: %q", frame)
	}
}

func TestSetupNeverRetriesPayloadOrUnboundedly(t *testing.T) {
	selector := newExitEndpointSelector([]exitEndpoint{{Host: "first", Port: 1}, {Host: "second", Port: 2}}, exitEndpoint{}, "fallback")
	attempts := 0
	dial := func(string, int, config, *exitEndpointSelector, string) (net.Conn, *secureConn, error) {
		attempts++
		return nil, nil, io.ErrUnexpectedEOF
	}
	_, _, _, err := dialSelectedSetup(selector, config{}, "client", nil, dial)
	if !errors.Is(err, io.ErrUnexpectedEOF) || attempts != 2 {
		t.Fatalf("err=%v attempts=%d", err, attempts)
	}
}

func TestKnownFailedPrimaryProbesWithoutBlockingBusiness(t *testing.T) {
	selector := newExitEndpointSelector([]exitEndpoint{
		{Host: "primary", Port: 1, Key: "probe-key"},
		{Host: "backup", Port: 2},
	}, exitEndpoint{}, "fallback")
	probeStarted := make(chan string, 1)
	finishProbe := make(chan struct{})
	defer close(finishProbe)
	var primaryAttempts atomic.Int32
	dial := func(host string, _ int, cfg config, _ *exitEndpointSelector, _ string) (net.Conn, *secureConn, error) {
		if host == "primary" {
			switch primaryAttempts.Add(1) {
			case 1:
				return nil, nil, errors.New("primary dial timed out")
			case 2:
				probeStarted <- cfg.Key
				<-finishProbe
			}
		}
		conn, peer := net.Pipe()
		_ = peer.Close()
		return conn, &secureConn{conn: conn}, nil
	}
	connect := func() (exitEndpoint, error) {
		conn, _, exit, err := dialSelectedSetup(selector, config{}, "client", nil, dial)
		if conn != nil {
			_ = conn.Close()
		}
		return exit, err
	}
	if exit, err := connect(); err != nil || exit.Host != "backup" {
		t.Fatalf("first attempt must fail over to backup: exit=%v err=%v", exit, err)
	}
	selector.mu.Lock()
	selector.retryAfter[0] = time.Now().Add(-time.Second)
	selector.mu.Unlock()
	backupResult := make(chan error, 1)
	go func() {
		exit, err := connect()
		if err == nil && exit.Host != "backup" {
			err = errors.New("new business used the failed primary")
		}
		backupResult <- err
	}()
	select {
	case key := <-probeStarted:
		if key != "probe-key" {
			t.Fatalf("probe did not use the endpoint key: %q", key)
		}
	case <-time.After(time.Second):
		t.Fatal("expected a background probe")
	}
	select {
	case err := <-backupResult:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("backup business was blocked by the primary probe")
	}
	if exit, err := connect(); err != nil || exit.Host != "backup" || primaryAttempts.Load() != 2 {
		t.Fatalf("a pending probe must remain the only primary attempt: exit=%v err=%v attempts=%d", exit, err, primaryAttempts.Load())
	}

	finishProbe <- struct{}{}
	deadline := time.Now().Add(time.Second)
	for {
		selector.mu.Lock()
		recovered := selector.healthy[0]
		selector.mu.Unlock()
		if recovered {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("successful probe did not restore the primary")
		}
		time.Sleep(time.Millisecond)
	}
	if exit, err := connect(); err != nil || exit.Host != "primary" {
		t.Fatalf("recovered primary must regain priority: exit=%v err=%v", exit, err)
	}
}
