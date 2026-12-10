package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"time"
)

const (
	hudEventsMaxLines = 200
	hudCacheMaxIdle   = 30 * 24 * time.Hour
)

// hudNow is the clock used by cache maintenance; tests replace it.
var hudNow = time.Now

// hudKindError tags an account error with a decision-13 error_kind while keeping
// the existing, token-free error text.
type hudKindError struct {
	Kind   string
	Status int
	Msg    string
}

func (e *hudKindError) Error() string { return e.Msg }

func hudKindErr(kind, msg string) error { return &hudKindError{Kind: kind, Msg: msg} }

func hudErrorKind(err error) string {
	var kinded *hudKindError
	var rate *hudRateLimitError
	var netErr net.Error
	switch {
	case err == nil:
		return ""
	case errors.As(err, &kinded):
		return kinded.Kind
	case errors.As(err, &rate):
		return "rate_limited"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.As(err, &netErr) && netErr.Timeout():
		return "timeout"
	}
	return ""
}

func hudErrorStatus(err error) int {
	var kinded *hudKindError
	if errors.As(err, &kinded) {
		return kinded.Status
	}
	var rate *hudRateLimitError
	if errors.As(err, &rate) {
		return 429
	}
	return 0
}

// hudTransportKind separates a deadline from other transport failures.
func hudTransportKind(ctx context.Context, err error) string {
	if ctx.Err() != nil || hudErrorKind(err) == "timeout" {
		return "timeout"
	}
	return "http"
}

func hudEventsPath() string { return filepath.Join(hudCacheDir(), "usage-events.jsonl") }

// hudEventAccount hashes the cache key so the log never holds a home path.
func hudEventAccount(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])[:8]
}

func hudEntryKind(e hudCacheEntry) string {
	if e.Error == "" {
		return "ok"
	}
	if e.Account.ErrorKind != "" {
		return e.Account.ErrorKind
	}
	return "error"
}

type hudUsageEvent struct {
	At       string `json:"at"`
	Provider string `json:"provider"`
	Account  string `json:"account"`
	Kind     string `json:"kind"`
	Status   int    `json:"status,omitempty"`
	RetryAt  string `json:"retry_at,omitempty"`
}

// hudUsageEventFor returns the line to log for a state change, or nil.
func hudUsageEventFor(key string, prev hudCacheEntry, existed bool, next hudCacheEntry) *hudUsageEvent {
	kind := hudEntryKind(next)
	if (!existed && kind == "ok") || (existed && hudEntryKind(prev) == kind) {
		return nil
	}
	ev := &hudUsageEvent{At: hudNow().UTC().Format(time.RFC3339), Provider: next.Account.Provider, Account: hudEventAccount(key), Kind: kind, Status: next.Status}
	if !next.RetryAt.IsZero() {
		ev.RetryAt = next.RetryAt.UTC().Format(time.RFC3339)
	}
	return ev
}

// hudAppendUsageEvents must run under the usage cache lock. Failures are
// deliberately dropped: the event log is diagnostic and must never fail the
// usage reply (decision 15).
func hudAppendUsageEvents(events []hudUsageEvent) {
	if len(events) == 0 {
		return
	}
	var lines [][]byte
	if raw, err := os.ReadFile(hudEventsPath()); err == nil {
		s := bufio.NewScanner(bytes.NewReader(raw))
		for s.Scan() {
			lines = append(lines, append([]byte(nil), s.Bytes()...))
		}
	}
	for _, ev := range events {
		if line, err := json.Marshal(ev); err == nil {
			lines = append(lines, line)
		}
	}
	if len(lines) > hudEventsMaxLines {
		lines = lines[len(lines)-hudEventsMaxLines:]
	}
	out := append(bytes.Join(lines, []byte("\n")), '\n')
	_ = hudWritePrivateFile(hudEventsPath(), out)
}

// hudMergeEntry decides whether an update replaces the stored entry: a failure
// never replaces a success newer than the failing poll's cache snapshot
// (StartedAt holds that snapshot time for failures), and an older success never
// replaces a newer one. A failure also never replaces a success it did not see.
func hudMergeEntry(stored hudCacheEntry, existed bool, update hudCacheEntry) bool {
	if !existed || stored.FetchedAt.IsZero() {
		return true
	}
	if update.Error != "" {
		// A failure carries the FetchedAt of the snapshot it was built from; a
		// stored success it never saw must keep its reading and windows.
		return !stored.FetchedAt.After(update.StartedAt) && !stored.FetchedAt.After(update.FetchedAt)
	}
	return !stored.FetchedAt.After(update.FetchedAt)
}

// hudFailureObserved is when a failure entry's failure was seen.
func hudFailureObserved(e hudCacheEntry) time.Time {
	if !e.ObservedAt.IsZero() {
		return e.ObservedAt
	}
	return e.FailAt
}

// hudFailureIsNewer reports whether a failure update was observed after both
// the stored success reading and the stored failure; older failures are
// dropped entirely, with no metadata change and no event.
func hudFailureIsNewer(stored, failure hudCacheEntry) bool {
	at := hudFailureObserved(failure)
	return at.After(stored.FetchedAt) && at.After(hudFailureObserved(stored))
}

// hudKeepWindowsWithFailure keeps a newer stored reading's windows and reading
// time while still recording the overlapping failure's error details.
func hudKeepWindowsWithFailure(stored, failure hudCacheEntry) hudCacheEntry {
	merged := stored
	merged.Account.Stale = true
	merged.Account.Error = failure.Account.Error
	merged.Account.ErrorKind = failure.Account.ErrorKind
	merged.Error = failure.Error
	merged.FailAt = failure.FailAt
	merged.RetryAt = failure.RetryAt
	merged.ObservedAt = failure.ObservedAt
	merged.StartedAt = failure.StartedAt
	merged.Status = failure.Status
	return merged
}

// hudKeepFailureWithWindows takes a success's windows and reading time while
// keeping the stored, later-observed failure.
func hudKeepFailureWithWindows(stored, success hudCacheEntry) hudCacheEntry {
	merged := hudKeepWindowsWithFailure(success, stored)
	merged.StartedAt = success.StartedAt
	return merged
}

func hudPruneCache(cache map[string]hudCacheEntry, now time.Time) map[string]hudCacheEntry {
	out := make(map[string]hudCacheEntry, len(cache))
	cutoff := now.Add(-hudCacheMaxIdle)
	for key, e := range cache {
		if hudEntryLatest(e).Before(cutoff) && !e.RetryAt.After(now) {
			continue
		}
		out[key] = e
	}
	return out
}

// hudEntryLatest is the newest of the entry's fetch, failure and retry times.
func hudEntryLatest(e hudCacheEntry) time.Time {
	latest := e.FetchedAt
	for _, t := range []time.Time{e.FailAt, e.RetryAt} {
		if t.After(latest) {
			latest = t
		}
	}
	return latest
}
