package main

import (
	"context"
	"testing"
	"time"
)

// A poll whose fetch finished before a newer stored rejection must report the
// merged cache entry, not its own older success.
func TestDelayedReplyReflectsNewerRejection(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	a := HUDAccount{Provider: "claude", Home: "/fake/a"}
	b := HUDAccount{Provider: "claude", Home: "/fake/b"}
	aRead, release := make(chan struct{}), make(chan struct{})
	slow := map[string]hudFetchFunc{"claude": func(_ context.Context, home string) (HUDAccount, error) {
		if home == a.Home {
			defer close(aRead)
			return HUDAccount{Provider: "claude", Weekly: &HUDWindow{Used: 42}}, nil
		}
		<-release
		return HUDAccount{Provider: "claude"}, nil
	}}
	done := make(chan []HUDAccount)
	go func() {
		out, _ := hudCachedUsageReport(context.Background(), []HUDAccount{a, b}, time.Minute, true, slow)
		done <- out
	}()
	<-aRead
	time.Sleep(5 * time.Millisecond)
	reject := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		return HUDAccount{}, &hudKindError{Kind: "rejected", Status: 401, Msg: "HTTP 401"}
	}}
	hudCachedUsageReport(context.Background(), []HUDAccount{a}, time.Minute, true, reject)
	close(release)
	out := <-done
	if got := out[0]; got.ErrorKind != "rejected" || !got.Stale || got.Error == "" {
		t.Fatalf("delayed reply masks newer rejection: kind=%q stale=%v err=%q", got.ErrorKind, got.Stale, got.Error)
	}
	if out[0].Weekly == nil || out[0].Weekly.Used != 42 {
		t.Fatalf("merged window missing: %+v", out[0])
	}
	if out[1].Error != "" || out[1].Stale {
		t.Fatalf("sibling success reported as failure: %+v", out[1])
	}
}

// A cache hit in a batch that fetches a sibling must reply from the merged
// cache, so a newer rejection stored while the sibling was held wins.
func TestCachedSiblingReplyReflectsNewerRejection(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	a := HUDAccount{Provider: "claude", Home: "/fake/a"}
	b := HUDAccount{Provider: "claude", Home: "/fake/b"}
	seed := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		return HUDAccount{Provider: "claude", Weekly: &HUDWindow{Used: 42}}, nil
	}}
	hudCachedUsageReport(context.Background(), []HUDAccount{a}, time.Minute, true, seed)
	bStarted, release := make(chan struct{}), make(chan struct{})
	slow := map[string]hudFetchFunc{"claude": func(_ context.Context, home string) (HUDAccount, error) {
		if home == a.Home {
			t.Errorf("A should be served from cache")
		}
		close(bStarted)
		<-release
		return HUDAccount{Provider: "claude"}, nil
	}}
	done := make(chan []HUDAccount)
	go func() {
		out, _ := hudCachedUsageReport(context.Background(), []HUDAccount{a, b}, time.Minute, true, slow)
		done <- out
	}()
	<-bStarted
	time.Sleep(5 * time.Millisecond)
	now := time.Now()
	rejected := a
	rejected.Stale, rejected.Error, rejected.ErrorKind = true, "HTTP 401", "rejected"
	rejected.Weekly = &HUDWindow{Used: 42}
	rejected.Terminals = []string{}
	if _, err := hudMergeCacheEntries(map[string]hudCacheEntry{hudAccountKey(a): {
		Account: rejected, Error: "HTTP 401", FailAt: now, ObservedAt: now, StartedAt: now, Status: 401,
	}}); err != nil {
		t.Fatal(err)
	}
	close(release)
	out := <-done
	if got := out[0]; got.ErrorKind != "rejected" || !got.Stale || got.Error == "" {
		t.Fatalf("cached reply masks newer rejection: kind=%q stale=%v err=%q", got.ErrorKind, got.Stale, got.Error)
	}
	if out[1].Error != "" || out[1].Stale {
		t.Fatalf("sibling success reported as failure: %+v", out[1])
	}
}
