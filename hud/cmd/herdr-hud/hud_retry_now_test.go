package main

import (
	"context"
	"testing"
	"time"
)

// A fresh 429 with Retry-After 0 and no cached windows still reports the failure.
func TestFreshRetryNowFailureReported(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	a := HUDAccount{Provider: "claude", Home: "/fake/a"}
	fetch := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		return HUDAccount{}, &hudRateLimitError{RetryAt: hudRetryAt("0", time.Now())}
	}}
	out, warn := hudCachedUsageReport(context.Background(), []HUDAccount{a}, time.Minute, false, fetch)
	if warn != "" {
		t.Fatal(warn)
	}
	got := out[0]
	if !got.Stale || got.Error == "" || got.ErrorKind != "rate_limited" {
		t.Fatalf("reply %+v", got)
	}
}
