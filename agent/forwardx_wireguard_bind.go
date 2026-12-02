package main

import (
	"encoding/binary"
	"errors"
	"math/rand/v2"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
)

const forwardXWGHeaderMask uint32 = 0xffff0000

// forwardXWGBind transforms UDP datagrams outside WireGuard. On receipt it
// reconstructs the canonical packet before WireGuard authenticates it.
type forwardXWGBind struct {
	conn.Bind
	headers [4]uint32
}

func validateForwardXWGHeaders(headers []uint32) error {
	if len(headers) == 0 {
		return nil
	}
	if len(headers) != 4 {
		return errors.New("ForwardxWG requires four packet header bases")
	}
	for index, header := range headers {
		if header == 0 || header&forwardXWGHeaderMask != header {
			return errors.New("invalid ForwardxWG packet header base")
		}
		for _, previous := range headers[:index] {
			if header == previous {
				return errors.New("ForwardxWG packet header bases must be distinct")
			}
		}
	}
	return nil
}

func (bind *forwardXWGBind) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	receivers, actualPort, err := bind.Bind.Open(port)
	if err != nil {
		return nil, 0, err
	}
	for i, receive := range receivers {
		receivers[i] = func(packets [][]byte, sizes []int, endpoints []conn.Endpoint) (int, error) {
			count, err := receive(packets, sizes, endpoints)
			if err != nil {
				return count, err
			}
			for j, size := range sizes[:count] {
				sizes[j] = bind.decodePacket(packets[j][:size])
			}
			return count, nil
		}
	}
	return receivers, actualPort, nil
}

func (bind *forwardXWGBind) Send(packets [][]byte, endpoint conn.Endpoint) error {
	var encoded [conn.IdealBatchSize][]byte
	var originalTypes [conn.IdealBatchSize]uint32
	for i, packet := range packets {
		// wireguard-go only sends the four canonical message types.
		kind := binary.LittleEndian.Uint32(packet)
		originalTypes[i] = kind
		header := bind.headers[kind-1] | (rand.Uint32() & ^forwardXWGHeaderMask)
		padding := forwardXWGPaddingLength(kind, header)
		var noise [48]byte
		for offset := 0; offset < padding; offset += 8 {
			binary.LittleEndian.PutUint64(noise[offset:], rand.Uint64())
		}
		encoded[i] = append(packet, noise[:padding]...)
		binary.LittleEndian.PutUint32(encoded[i], header)
	}
	err := bind.Bind.Send(encoded[:len(packets)], endpoint)
	for i, packet := range packets {
		binary.LittleEndian.PutUint32(packet, originalTypes[i])
	}
	return err
}

func (bind *forwardXWGBind) decodePacket(packet []byte) int {
	if len(packet) < device.MessageTransportSize {
		return 0
	}
	header := binary.LittleEndian.Uint32(packet)
	for i, base := range bind.headers {
		if header&forwardXWGHeaderMask != base {
			continue
		}
		kind := uint32(i + 1)
		size := len(packet) - forwardXWGPaddingLength(kind, header)
		switch kind {
		case device.MessageInitiationType:
			if size != device.MessageInitiationSize {
				return 0
			}
		case device.MessageResponseType:
			if size != device.MessageResponseSize {
				return 0
			}
		case device.MessageCookieReplyType:
			if size != device.MessageCookieReplySize {
				return 0
			}
		case device.MessageTransportType:
			if size < device.MessageTransportSize {
				return 0
			}
		}
		binary.LittleEndian.PutUint32(packet, kind)
		return size
	}
	return 0
}

func forwardXWGPaddingLength(kind, header uint32) int {
	if kind == device.MessageTransportType {
		return int(header & 15)
	}
	return 16 + int(header&31)
}
