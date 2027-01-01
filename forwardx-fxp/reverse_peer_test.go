package main

import (
	"io"
	"net"
	"testing"
	"time"
)

func TestReversePoolRemovesDisconnectedRegistrations(t *testing.T) {
	pool := newReversePeerPool(1)
	defer pool.close()
	add := func() net.Conn {
		c, exit := net.Pipe()
		if !pool.add(&reversePeer{conn: c, sec: &secureConn{conn: c}}) {
			t.Fatal("rejected new exit")
		}
		return exit
	}
	old := add()
	old.Close()
	deadline := time.Now().Add(time.Second)
	for {
		pool.mu.Lock()
		n := len(pool.peers)
		pool.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("stale registration")
		}
		time.Sleep(time.Millisecond)
	}
	next := add()
	defer next.Close()
	peer, err := pool.acquire(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.close()
	go next.Write([]byte("payload"))
	peer.sec.conn.SetReadDeadline(time.Now().Add(time.Second))
	var data [7]byte
	if _, err := io.ReadFull(peer.sec.conn, data[:]); err != nil || string(data[:]) != "payload" {
		t.Fatalf("first frame %q err=%v", data, err)
	}
}

func TestUDPPathProbeAuthenticatesNextHop(t *testing.T) {
	srv, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c, err := net.Dial("udp4", srv.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	go func() {
		var buf [256]byte
		n, from, err := srv.ReadFromUDP(buf[:])
		if err == nil {
			answerUDPPathProbe(srv, from, buf[:n], config{Key: "test", TunnelID: 7})
		}
	}()
	if !probeUDPPath(c, udpPathKey{tunnel: 7, key: "test"}) {
		t.Fatal("missing authenticated reply")
	}
}

func TestUDPPathFallbackAndRecovery(t *testing.T) {
	s := newExitEndpointSelector([]exitEndpoint{{Host: "127.0.0.1", Port: 22001}, {Host: "127.0.0.1", Port: 22002}}, exitEndpoint{}, "fallback")
	s.udpCarrier = true
	s.paths = []*udpPathHealth{{}, {}}
	s.paths[0].down.Store(true)
	if _, i, ok := s.pick(nil); !ok || i != 1 {
		t.Fatal("down path still preferred")
	}
	s.paths[1].down.Store(true)
	if _, i, ok := s.pick(nil); !ok || i != 0 {
		t.Fatal("disabled all legacy endpoints")
	}
	s.paths[0].down.Store(false)
	if _, i, ok := s.pick(nil); !ok || i != 0 {
		t.Fatal("primary not restored")
	}
}
