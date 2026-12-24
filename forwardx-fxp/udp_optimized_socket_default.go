//go:build !linux

package main

import "net"

func tuneOptimizedUDPConn(conn *net.UDPConn, bytes int) {}

type optimizedUDPReader struct{}

func (*optimizedUDPReader) enable(*net.UDPConn) {}
func (*optimizedUDPReader) read(c *net.UDPConn, buf []byte) (int, int, bool, error) {
	n, err := c.Read(buf)
	return n, n, false, err
}
