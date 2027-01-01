//go:build !linux

package main

import "net"

// Non-Linux builds use the OS route for UDP replies.
func listenUDPReplyConn(network, address string) (net.PacketConn, error) {
	return net.ListenPacket(network, address)
}
