package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/go-gost/relay"
	"github.com/xtaci/smux"
	"golang.org/x/net/websocket"
)

type reverseGostProbe struct {
	Mode       string `json:"mode"`
	Username   string `json:"username"`
	Password   string `json:"password"`
	RouteID    string `json:"routeId"`
	CAFile     string `json:"caFile"`
	ServerName string `json:"serverName"`
}

func probeReverseGost(port int, probe reverseGostProbe, timeout time.Duration) probeMeasurement {
	result := probeMeasurement{ProbeCount: 1}
	id, err := hex.DecodeString(strings.ReplaceAll(probe.RouteID, "-", ""))
	if err != nil || len(id) != 16 {
		return result
	}
	start := time.Now()
	dialer := &net.Dialer{Deadline: start.Add(timeout)}
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	var conn net.Conn
	switch probe.Mode {
	case "tcp", "mtcp":
		conn, err = dialer.Dial("tcp", address)
	case "", "tls", "mtls", "wss", "mwss":
		pem, readErr := os.ReadFile(probe.CAFile)
		roots := x509.NewCertPool()
		if readErr != nil || !roots.AppendCertsFromPEM(pem) {
			return result
		}
		conn, err = tls.DialWithDialer(dialer, "tcp", address, &tls.Config{
			RootCAs: roots, ServerName: probe.ServerName, MinVersion: tls.VersionTLS12,
		})
	default:
		return result
	}
	if err != nil {
		return result
	}
	defer conn.Close()
	localAddr := conn.LocalAddr().String()
	if err := conn.SetDeadline(dialer.Deadline); err != nil {
		return result
	}
	if probe.Mode == "wss" || probe.Mode == "mwss" {
		cfg, err := websocket.NewConfig("wss://"+address+"/ws", "https://"+address)
		if err != nil {
			return result
		}
		ws, err := websocket.NewClient(cfg, conn)
		if err != nil {
			return result
		}
		ws.PayloadType = websocket.BinaryFrame
		conn = ws
	}
	if probe.Mode == "mtcp" || probe.Mode == "mtls" || probe.Mode == "mwss" {
		cfg := smux.DefaultConfig()
		cfg.Version = 1
		if probe.Mode == "mtcp" {
			cfg.Version = 2
		}
		session, err := smux.Client(conn, cfg)
		if err != nil {
			return result
		}
		defer session.Close()
		stream, err := session.OpenStream()
		if err != nil {
			return result
		}
		defer stream.Close()
		if stream.SetDeadline(dialer.Deadline) != nil {
			return result
		}
		conn = stream
	}
	src := &relay.AddrFeature{}
	dst := &relay.AddrFeature{}
	_ = src.ParseFrom(localAddr)
	_ = dst.ParseFrom("127.0.0.1:1")
	request := relay.Request{Version: relay.Version1, Cmd: relay.CmdConnect, Features: []relay.Feature{
		&relay.UserAuthFeature{Username: probe.Username, Password: probe.Password},
		src, dst, &relay.TunnelFeature{ID: relay.NewTunnelID(id)},
	}}
	if _, err := request.WriteTo(conn); err != nil {
		return result
	}
	var response relay.Response
	if _, err := response.ReadFrom(conn); err != nil || response.Version != relay.Version1 || response.Status != relay.StatusOK {
		return result
	}
	// Opening a mux stream can succeed before the exit sees it. The health
	// handler at the exit has no routes and rejects the second CONNECT.
	if _, err := request.WriteTo(conn); err != nil {
		return result
	}
	if _, err := response.ReadFrom(conn); err != nil || response.Version != relay.Version1 || response.Status != relay.StatusHostUnreachable {
		return result
	}
	result.Reachable = true
	result.ProbeSuccesses = 1
	result.LatencyMs = int(max(1, time.Since(start).Milliseconds()))
	return result
}
