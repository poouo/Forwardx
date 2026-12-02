package main

import (
	"context"
	"fmt"
	"io"
	"net/netip"
	"os"
	"sync"

	"golang.zx2c4.com/wireguard/tun"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/icmp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

const (
	wireGuardNIC           tcpip.NICID = 1
	wireGuardTCPBufferSize             = 8 * 1024 * 1024
)

// wireGuardNetstack connects the V2 overlay's IPv4 stack to wireguard-go.
// V2's outer WireGuard endpoint can still use IPv4 or IPv6.
type wireGuardNetstack struct {
	stack     *stack.Stack
	link      *channel.Endpoint
	address   tcpip.Address
	events    chan tun.Event
	mtu       int
	closeOnce sync.Once
}

var _ tun.Device = (*wireGuardNetstack)(nil)

func newWireGuardNetstack(address netip.Addr, mtu int) (*wireGuardNetstack, error) {
	network := &wireGuardNetstack{
		stack: stack.New(stack.Options{
			NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
			TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocolCUBIC, udp.NewProtocol, icmp.NewProtocol4},
			HandleLocal:        true,
		}),
		link:    channel.New(1024, uint32(mtu), ""),
		address: tcpip.AddrFrom4(address.As4()),
		events:  make(chan tun.Event, 1),
		mtu:     mtu,
	}
	// At 250 ms RTT, 200 Mbps needs about 6 MiB in flight. Keep receive
	// autotuning enabled so short and idle flows retain the smaller default.
	options := []tcpip.SettableTransportProtocolOption{
		&tcpip.TCPSendBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: wireGuardTCPBufferSize, Max: wireGuardTCPBufferSize},
		&tcpip.TCPReceiveBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: tcp.DefaultReceiveBufferSize, Max: wireGuardTCPBufferSize},
	}
	for _, option := range options {
		if err := network.stack.SetTransportProtocolOption(tcp.ProtocolNumber, option); err != nil {
			_ = network.Close()
			return nil, fmt.Errorf("configure overlay TCP: %s", err)
		}
	}
	if err := network.stack.CreateNIC(wireGuardNIC, network.link); err != nil {
		_ = network.Close()
		return nil, fmt.Errorf("create overlay interface: %s", err)
	}
	addr := tcpip.ProtocolAddress{Protocol: ipv4.ProtocolNumber, AddressWithPrefix: network.address.WithPrefix()}
	if err := network.stack.AddProtocolAddress(wireGuardNIC, addr, stack.AddressProperties{}); err != nil {
		_ = network.Close()
		return nil, fmt.Errorf("assign overlay address: %s", err)
	}
	network.stack.AddRoute(tcpip.Route{Destination: header.IPv4EmptySubnet, NIC: wireGuardNIC})
	network.events <- tun.EventUp
	return network, nil
}

func (n *wireGuardNetstack) Name() (string, error)    { return "go", nil }
func (n *wireGuardNetstack) File() *os.File           { return nil }
func (n *wireGuardNetstack) Events() <-chan tun.Event { return n.events }
func (n *wireGuardNetstack) MTU() (int, error)        { return n.mtu, nil }
func (n *wireGuardNetstack) BatchSize() int           { return 1 }

func (n *wireGuardNetstack) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	packet := n.link.ReadContext(context.Background())
	if packet == nil {
		return 0, os.ErrClosed
	}
	defer packet.DecRef()
	dst := bufs[0][offset:]
	if packet.Size() > len(dst) {
		return 0, io.ErrShortBuffer
	}
	views, skip := packet.AsViewList()
	written := 0
	for view := views.Front(); view != nil; view = view.Next() {
		part := view.AsSlice()
		if skip >= len(part) {
			skip -= len(part)
			continue
		}
		written += copy(dst[written:], part[skip:])
		skip = 0
	}
	sizes[0] = written
	return 1, nil
}

func (n *wireGuardNetstack) Write(bufs [][]byte, offset int) (int, error) {
	for _, buf := range bufs {
		data := buf[offset:]
		if len(data) == 0 || data[0]>>4 != 4 {
			continue
		}
		packet := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(data)})
		n.link.InjectInbound(ipv4.ProtocolNumber, packet)
		packet.DecRef()
	}
	return len(bufs), nil
}

func (n *wireGuardNetstack) Close() error {
	n.closeOnce.Do(func() {
		n.link.Close()
		n.stack.Destroy()
		close(n.events)
	})
	return nil
}

func (n *wireGuardNetstack) dialTCP(ctx context.Context, addr netip.Addr, port int) (*gonet.TCPConn, error) {
	remote := tcpip.FullAddress{NIC: wireGuardNIC, Addr: tcpip.AddrFrom4(addr.As4()), Port: uint16(port)}
	return gonet.DialContextTCP(ctx, n.stack, remote, ipv4.ProtocolNumber)
}

func (n *wireGuardNetstack) dialUDP(addr netip.Addr, port int) (*gonet.UDPConn, error) {
	remote := tcpip.FullAddress{NIC: wireGuardNIC, Addr: tcpip.AddrFrom4(addr.As4()), Port: uint16(port)}
	return gonet.DialUDP(n.stack, nil, &remote, ipv4.ProtocolNumber)
}

func (n *wireGuardNetstack) listenTCP(port int) (*gonet.TCPListener, error) {
	local := tcpip.FullAddress{NIC: wireGuardNIC, Addr: n.address, Port: uint16(port)}
	return gonet.ListenTCP(n.stack, local, ipv4.ProtocolNumber)
}

func (n *wireGuardNetstack) listenUDP(port int) (*gonet.UDPConn, error) {
	local := tcpip.FullAddress{NIC: wireGuardNIC, Addr: n.address, Port: uint16(port)}
	return gonet.DialUDP(n.stack, &local, nil, ipv4.ProtocolNumber)
}
