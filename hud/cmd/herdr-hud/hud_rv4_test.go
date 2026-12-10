package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Poll A reads account A ok and waits on account B; poll B rejects account A
// with 401 and writes; A's batch then merges its older success.
func TestRV4DelayedBatchKeepsNewerRejection(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake/a"
	at := time.Now()
	merge := func(e hudCacheEntry) {
		t.Helper()
		if err := hudMergeCache(map[string]hudCacheEntry{key: e}); err != nil {
			t.Fatal(err)
		}
	}
	merge(hudCacheEntry{Account: HUDAccount{Provider: "claude", FiveHour: &HUDWindow{Used: 1}}, FetchedAt: at.Add(-time.Minute), StartedAt: at.Add(-time.Minute)})
	observed := at.Add(time.Second)
	merge(hudCacheEntry{Account: HUDAccount{Provider: "claude", Error: "login required", ErrorKind: "rejected"}, Error: "login required", FailAt: observed, ObservedAt: observed, RetryAt: observed.Add(time.Minute), FetchedAt: at.Add(-time.Minute), StartedAt: at.Add(-time.Minute)})
	merge(hudCacheEntry{Account: HUDAccount{Provider: "claude", FiveHour: &HUDWindow{Used: 7}}, FetchedAt: at, StartedAt: at.Add(-2 * time.Second)})
	got := hudReadCache()[key]
	if got.Account.ErrorKind != "rejected" || got.Error == "" || !got.FailAt.Equal(observed) || !got.ObservedAt.Equal(observed) || !got.RetryAt.Equal(observed.Add(time.Minute)) {
		t.Fatalf("older success cleared newer rejection: %+v", got)
	}
	if got.Account.FiveHour == nil || got.Account.FiveHour.Used != 7 || !got.FetchedAt.Equal(at) {
		t.Fatalf("newer reading not kept: %+v", got)
	}
	var kinds []string
	for _, line := range hudKindReadEvents(t) {
		for _, k := range []string{"rejected", "timeout", "ok"} {
			if strings.Contains(line, `"kind":"`+k+`"`) {
				kinds = append(kinds, k)
			}
		}
	}
	if strings.Join(kinds, ",") != "rejected" {
		t.Fatalf("events = %v", kinds)
	}
	// A success observed after the failure clears it.
	merge(hudCacheEntry{Account: HUDAccount{Provider: "claude", FiveHour: &HUDWindow{Used: 8}}, FetchedAt: at.Add(2 * time.Second), StartedAt: at.Add(2 * time.Second)})
	if got := hudReadCache()[key]; got.Error != "" || got.Account.ErrorKind != "" {
		t.Fatalf("newer success did not clear failure: %+v", got)
	}
}

func TestRV4CodexLaunchExpiredContextIsTimeout(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "codex")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nsleep 5\n"), 0700); err != nil {
		t.Fatal(err)
	}
	prev := hudCodexLookup
	hudCodexLookup = func() (string, error) { return bin, nil }
	t.Cleanup(func() { hudCodexLookup = prev })
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	_, err := fetchCodexUsage(ctx, t.TempDir())
	if err == nil || hudErrorKind(err) != "timeout" {
		t.Fatalf("kind = %q err = %v", hudErrorKind(err), err)
	}
}
