package main

import (
	"errors"
	"testing"
)

func TestFailedFXPRemovalIsNotAStopAcknowledgement(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	resetActionStatusReportsForTest()
	t.Cleanup(resetActionStatusReportsForTest)
	original := resolveFXPRuntimeExecutable
	t.Cleanup(func() { resolveFXPRuntimeExecutable = original })
	resolveFXPRuntimeExecutable = func() (string, error) { return "", errors.New("runtime unavailable") }
	first := testV1EntrySpec(8877, 101, 40101)
	second := testV1EntrySpec(8877, 102, 40102)
	group, _ := buildSharedFXPEntryGroup([]fxpSpec{first, second}, first.TunnelID, "v1")
	if err := persistFXPSpec(group); err != nil {
		t.Fatal(err)
	}
	remove := action{Op: "remove", RuleID: first.RuleID, SourcePort: first.ListenPort, Protocol: first.Protocol,
		TunnelID: first.TunnelID, ForwardType: "gost", Fxp: &first}
	if handleAction(Config{}, remove) {
		t.Fatal("unexpected successful removal")
	}
	reports := takeActionStatusReports(1)
	if len(reports) != 1 || reports[0].payload.Op != "remove" || reports[0].payload.Success ||
		!reports[0].payload.IsRunning || reports[0].payload.Message == "" {
		t.Fatal("failed removal must be unambiguous on both new and old panels")
	}
	if len(loadPersistedFXPSpecs()) != 2 {
		t.Fatal("failed rebuild lost the recovery snapshot")
	}
	if desiredActionRecordConsistent(remove, nil) {
		t.Fatal("a cached result cannot suppress a retried cleanup")
	}
	reportActionStatus(Config{}, remove, true, "")
	reports = takeActionStatusReports(1)
	if len(reports) != 1 || !reports[0].payload.Success || reports[0].payload.IsRunning {
		t.Fatal("successful removal must confirm that the listener stopped")
	}
}

func TestFXPRemovalPreservesConcurrentSiblingAndReportsMissingMarkers(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	first := testV1EntrySpec(8888, 201, 40201)
	second := testV1EntrySpec(8888, 202, 40202)
	added := testV1EntrySpec(8888, 203, 40203)
	batch := []action{{Op: "remove", Fxp: &first}, {Op: "remove", Fxp: &second}}
	attachDesiredSharedFXPEntryGroups(batch)
	live, _ := buildSharedFXPEntryGroup([]fxpSpec{first, second, added}, first.TunnelID, "v1")
	next := liveFXPRemovalPlan(live, first, batch[0].FXPEntryGroup)
	requireFXPEntryGroupMembers(t, next, added)
	states := mergeActiveFXPEntries([]localRuleState{{RuleID: first.RuleID, Port: "40201"}}, live.Entries)
	if len(states) != 3 || states[1].RuleID != second.RuleID || states[1].ForwardType != "forwardx" || states[1].TunnelID != first.TunnelID {
		t.Fatalf("missing or duplicated active entries: %+v", states)
	}
}

func TestQueuedSiblingCannotResurrectRemovedFXPEntry(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	first, second := testV1EntrySpec(8899, 301, 40301), testV1EntrySpec(8899, 302, 40302)
	group, _ := buildSharedFXPEntryGroup([]fxpSpec{first, second}, first.TunnelID, "v1")
	if err := persistFXPSpec(group); err != nil {
		t.Fatal(err)
	}
	queued := []action{{Op: "apply", Fxp: &second}}
	attachDesiredSharedFXPEntryGroups(queued)
	requireFXPEntryGroupMembers(t, *queued[0].FXPEntryGroup, first, second)
	removePersistedFXPSpec(first)
	fxpRemovalEpoch.Add(1)
	next, ok := fxpApplyGroupLocked(second, queued[0].FXPEntryGroup)
	if !ok {
		t.Fatal("sibling apply failed")
	}
	requireFXPEntryGroupMembers(t, next, second)
}
