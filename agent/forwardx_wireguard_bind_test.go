package main

import (
	"bytes"
	"encoding/binary"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
)

type forwardXWGRecordingBind struct {
	conn.Bind
	packets [][]byte
}

func (bind *forwardXWGRecordingBind) Send(packets [][]byte, _ conn.Endpoint) error {
	bind.packets = make([][]byte, len(packets))
	for i, packet := range packets {
		bind.packets[i] = bytes.Clone(packet)
	}
	return nil
}

func TestForwardXWGPacketFormat(t *testing.T) {
	recorder := &forwardXWGRecordingBind{}
	bind := &forwardXWGBind{Bind: recorder, headers: [4]uint32{0x12340000, 0x23450000, 0x34560000, 0x45670000}}
	sizes := [...]int{device.MessageInitiationSize, device.MessageResponseSize, device.MessageCookieReplySize, device.MessageTransportSize + 64}
	packets := make([][]byte, len(sizes))
	for i, size := range sizes {
		packets[i] = bytes.Repeat([]byte{0xab}, size+48)[:size]
		binary.LittleEndian.PutUint32(packets[i], uint32(i+1))
	}
	seenLengths := make([]map[int]bool, len(packets))
	for i := range seenLengths {
		seenLengths[i] = make(map[int]bool)
	}
	for range 24 {
		if err := bind.Send(packets, nil); err != nil {
			t.Fatal(err)
		}
		for i, packet := range recorder.packets {
			header := binary.LittleEndian.Uint32(packet)
			if header&forwardXWGHeaderMask != bind.headers[i] || binary.LittleEndian.Uint32(packets[i]) != uint32(i+1) {
				t.Fatalf("message %d was not encoded in its own header range", i+1)
			}
			seenLengths[i][len(packet)] = true
			if decoded := bind.decodePacket(packet); decoded != sizes[i] || !bytes.Equal(packet[:decoded], packets[i]) {
				t.Fatalf("message %d did not round-trip byte for byte", i+1)
			}
			if bind.decodePacket(packet) != 0 {
				t.Fatalf("standard message %d was accepted by the ForwardxWG bind", i+1)
			}
		}
	}
	for i, lengths := range seenLengths {
		if len(lengths) < 2 {
			t.Fatalf("message %d did not vary in length", i+1)
		}
	}
	shortHandshake := make([]byte, device.MessageInitiationSize)
	binary.LittleEndian.PutUint32(shortHandshake, bind.headers[0])
	if bind.decodePacket(shortHandshake) != 0 {
		t.Fatal("accepted a handshake without the required padding")
	}
}
