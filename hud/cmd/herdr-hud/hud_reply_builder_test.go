package main

import (
	"context"
	"testing"
	"time"
)

// An unchanged cached account gets the same reply whether or not a sibling was fetched.
func TestExpiredRetryReplyMatchesWithSibling(t *testing.T) {
	a := HUDAccount{Provider: "claude", Home: "/fake/a"}
	b := HUDAccount{Provider: "claude", Home: "/fake/b"}
	fetch := map[string]hudFetchFunc{"claude": func(_ context.Context, home string) (HUDAccount, error) {
		if home == a.Home {
			t.Errorf("A should be served from cache")
		}
		return HUDAccount{Provider: "claude", Weekly: &HUDWindow{Used: 7}}, nil
	}}
	seed := func() {
		now := time.Now()
		stored := a
		stored.Weekly = &HUDWindow{Used: 42}
		stored.Stale, stored.Error, stored.ErrorKind = true, "HTTP 429", "rate_limited"
		stored.Terminals = []string{}
		if err := hudWriteCache(map[string]hudCacheEntry{hudAccountKey(a): {
			Account: stored, Error: "HTTP 429", FetchedAt: now.Add(-30 * time.Second),
			RetryAt: now.Add(-time.Second), ObservedAt: now.Add(-2 * time.Second), StartedAt: now.Add(-2 * time.Second), Status: 429,
		}}); err != nil {
			t.Fatal(err)
		}
	}
	for _, batch := range [][]HUDAccount{{a}, {a, b}} {
		t.Setenv("XDG_CACHE_HOME", t.TempDir())
		seed()
		out, warn := hudCachedUsageReport(context.Background(), batch, time.Minute, false, fetch)
		if warn != "" {
			t.Fatal(warn)
		}
		got := out[0]
		if got.Stale || got.Error != "" || got.ErrorKind != "" || got.Weekly == nil || got.Weekly.Used != 42 {
			t.Fatalf("batch %d: A reply %+v", len(batch), got)
		}
	}
}
