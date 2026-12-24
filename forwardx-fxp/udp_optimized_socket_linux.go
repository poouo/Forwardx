//go:build linux

package main

import (
	"encoding/binary"
	"net"

	"golang.org/x/sys/unix"
)

// Force the per-socket buffer for the optimized UDP path when the Agent has
// the normal service privileges. This does not change sysctls or other
// transports. Without it, a VPS with the common 212 KiB rmem_max can drop a
// recovered burst before the target application reads it.
func tuneOptimizedUDPConn(conn *net.UDPConn, bytes int) {
	if conn == nil || bytes <= 0 {
		return
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return
	}
	_ = raw.Control(func(fd uintptr) {
		_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, bytes)
		_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_SNDBUFFORCE, bytes)
	})
}

// Only the connected business socket may coalesce UDP replies. The receiver
// must split the kernel's super-packet before applying the tunnel framing.
type optimizedUDPReader struct {
	control [128]byte
	drops   uint32
}

func (r *optimizedUDPReader) enable(c *net.UDPConn) {
	raw, err := c.SyscallConn()
	if err != nil {
		return
	}
	_ = raw.Control(func(fd uintptr) {
		_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RXQ_OVFL, 1)
		_ = unix.SetsockoptInt(int(fd), unix.IPPROTO_UDP, unix.UDP_GRO, 1)
	})
}

func (r *optimizedUDPReader) read(c *net.UDPConn, buf []byte) (n, segment int, overflow bool, err error) {
	n, m, flags, _, err := c.ReadMsgUDPAddrPort(buf, r.control[:])
	if err != nil || n == 0 {
		return 0, 0, false, err
	}
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		return 0, 0, false, nil
	}
	segment = n
	for oob := r.control[:m]; len(oob) > 0; {
		h, b, rest, e := unix.ParseOneSocketControlMessage(oob)
		if e != nil {
			return 0, 0, false, nil
		}
		switch {
		case h.Level == unix.SOL_SOCKET && h.Type == unix.SO_RXQ_OVFL && len(b) >= 4:
			drops := binary.NativeEndian.Uint32(b)
			overflow = drops != r.drops
			r.drops = drops
		case h.Level == unix.IPPROTO_UDP && h.Type == unix.UDP_GRO:
			if len(b) < 4 {
				return 0, 0, false, nil
			}
			segment = int(binary.NativeEndian.Uint32(b))
			if segment <= 0 || segment > n {
				return 0, 0, false, nil
			}
		}
		oob = rest
	}
	return n, segment, overflow, nil
}
