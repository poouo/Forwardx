package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAgentUpgradeRetryOnRedelivery(t *testing.T) {
	var gate upgradeGate
	lock := filepath.Join(t.TempDir(), "upgrade")
	now := time.Now()
	results := make(chan bool, 16)
	for i := 0; i < cap(results); i++ {
		go func() { results <- gate.tryStart(now, lock) }()
	}
	starts := 0
	for i := 0; i < cap(results); i++ {
		if <-results {
			starts++
		}
	}
	if starts != 1 || gate.tryStart(now.Add(59*time.Second), lock) {
		t.Fatalf("expected a single launch during cooldown, got %d concurrent launches", starts)
	}
	if !gate.tryStart(now.Add(time.Minute), lock) {
		t.Fatal("a failed download must be retryable before the panel times out")
	}
	if err := os.Mkdir(lock, 0700); err != nil {
		t.Fatal(err)
	}
	if gate.tryStart(now.Add(3*time.Minute), lock) {
		t.Fatal("an active installer must not be relaunched after cooldown")
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	if !gate.tryStart(now.Add(3*time.Minute), lock) {
		t.Fatal("redelivery should work after the installer releases the lock")
	}
}
