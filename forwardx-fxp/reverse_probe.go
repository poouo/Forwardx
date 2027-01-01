package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"time"
)

// Only the parent Agent can request an end-to-end probe via stdin. The
// authenticated response never involves a user rule or a target connection.
func serveReverseProbes(pool *reversePeerPool, cfg config) {
	fmt.Println("ready")
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		id := scanner.Text()
		if _, err := strconv.ParseInt(id, 10, 64); err != nil {
			continue
		}
		status := "failed"
		if probeReverseExit(pool, cfg) {
			status = "ok"
		}
		fmt.Println(id, status)
	}
}

func probeReverseExit(pool *reversePeerPool, cfg config) bool {
	pool.mu.Lock()
	var peer *reversePeer
	for candidate := range pool.peers {
		peer = candidate
		delete(pool.peers, candidate)
		break
	}
	pool.mu.Unlock()
	if peer == nil {
		return false
	}
	defer peer.close()
	_ = peer.sec.conn.SetDeadline(time.Now().Add(4 * time.Second))
	data, _ := json.Marshal(helloFrame{Network: "reverse-health", TunnelID: cfg.TunnelID})
	if peer.sec.writeFrame(data) != nil {
		return false
	}
	reply, err := peer.sec.readFrame()
	return err == nil && string(reply) == "ok"
}
