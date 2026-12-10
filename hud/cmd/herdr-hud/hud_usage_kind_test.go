package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const hudKindMarkerToken = "MARKER-TOKEN-zz91"

func hudKindClaudeHome(t *testing.T, expires int64) string {
	t.Helper()
	home := t.TempDir()
	raw := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"expiresAt":%d}}`, hudKindMarkerToken, expires)
	if err := os.WriteFile(filepath.Join(home, ".credentials.json"), []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	return home
}

func hudKindFakeKeychain(t *testing.T) {
	t.Helper()
	old := hudClaudeKeychainRead
	hudClaudeKeychainRead = func(context.Context, string) ([]byte, error) { return nil, errors.New("no item") }
	t.Cleanup(func() { hudClaudeKeychainRead = old })
}

func hudKindServer(t *testing.T, h http.HandlerFunc) {
	t.Helper()
	srv := httptest.NewServer(h)
	old := hudClaudeUsageURL
	hudClaudeUsageURL = srv.URL
	t.Cleanup(func() { hudClaudeUsageURL = old; srv.Close() })
}

func TestClaudeFetchErrorKinds(t *testing.T) {
	future := time.Now().Add(time.Hour).UnixMilli()
	cases := []struct {
		name    string
		expires int64
		noCreds bool
		status  int
		body    string
		sleep   time.Duration
		want    string
	}{
		{name: "expired", expires: time.Now().Add(-time.Minute).UnixMilli(), want: "expired"},
		{name: "missing", noCreds: true, want: "login"},
		{name: "401", status: 401, want: "rejected"},
		{name: "403", status: 403, want: "rejected"},
		{name: "429", status: 429, want: "rate_limited"},
		{name: "500", status: 500, want: "http"},
		{name: "deadline", status: 200, sleep: 300 * time.Millisecond, want: "timeout"},
		{name: "invalid json", status: 200, body: "{nope", want: "bad_response"},
		{name: "no window", status: 200, body: `{"seven_day":null}`, want: "bad_response"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hudKindFakeKeychain(t)
			home := t.TempDir()
			if !tc.noCreds {
				exp := tc.expires
				if exp == 0 {
					exp = future
				}
				home = hudKindClaudeHome(t, exp)
			}
			done := make(chan struct{})
			hudKindServer(t, func(w http.ResponseWriter, r *http.Request) {
				if tc.sleep > 0 {
					select {
					case <-time.After(tc.sleep):
					case <-done:
					}
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			defer close(done)
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			if tc.sleep == 0 {
				ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
			}
			defer cancel()
			_, err := fetchClaudeUsage(ctx, home)
			if err == nil {
				t.Fatal("expected error")
			}
			if got := hudErrorKind(err); got != tc.want {
				t.Fatalf("kind = %q, want %q (err %v)", got, tc.want, err)
			}
			if strings.Contains(err.Error(), hudKindMarkerToken) {
				t.Fatal("error leaks token")
			}
		})
	}
}

func TestClaudeTransportErrorIsHTTP(t *testing.T) {
	hudKindFakeKeychain(t)
	home := hudKindClaudeHome(t, time.Now().Add(time.Hour).UnixMilli())
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	old := hudClaudeUsageURL
	hudClaudeUsageURL = srv.URL
	defer func() { hudClaudeUsageURL = old }()
	_, err := fetchClaudeUsage(context.Background(), home)
	if got := hudErrorKind(err); got != "http" {
		t.Fatalf("kind = %q", got)
	}
}

func TestCodexGeminiParseKinds(t *testing.T) {
	for _, err := range []error{
		func() error { _, e := hudParseCodex([]byte("{bad")); return e }(),
		func() error { _, e := hudParseCodex([]byte(`{}`)); return e }(),
		func() error { _, e := hudParseGemini([]byte("{bad")); return e }(),
		func() error { _, e := hudParseGemini([]byte(`{}`)); return e }(),
	} {
		if got := hudErrorKind(err); got != "bad_response" {
			t.Fatalf("kind = %q for %v", got, err)
		}
	}
	if got := hudErrorKind(context.DeadlineExceeded); got != "timeout" {
		t.Fatalf("deadline kind = %q", got)
	}
	if got := hudErrorKind(errors.New("other")); got != "" {
		t.Fatalf("unclassified kind = %q", got)
	}
}

func TestCachedFailureKeepsKindAndSuccessClears(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	a := HUDAccount{Provider: "claude", Home: "/fake/home", ID: "x", Label: "x", Terminals: []string{}}
	fail := true
	fetchers := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		if fail {
			return HUDAccount{}, hudKindErr("rejected", "login required")
		}
		return HUDAccount{FiveHour: &HUDWindow{Used: 3}}, nil
	}}
	got := hudCachedUsage(context.Background(), []HUDAccount{a}, 0, true, fetchers)
	if got[0].ErrorKind != "rejected" || got[0].Error != "login required" {
		t.Fatalf("first = %+v", got[0])
	}
	got = hudCachedUsage(context.Background(), []HUDAccount{a}, 0, true, fetchers)
	if !got[0].Stale || got[0].ErrorKind != "rejected" {
		t.Fatalf("cached failure lost kind: %+v", got[0])
	}
	cache := hudReadCache()
	entry := cache[hudAccountKey(a)]
	entry.FailAt = time.Now().Add(-time.Hour)
	cache[hudAccountKey(a)] = entry
	if err := hudWriteCache(cache); err != nil {
		t.Fatal(err)
	}
	fail = false
	got = hudCachedUsage(context.Background(), []HUDAccount{a}, 0, true, fetchers)
	if got[0].ErrorKind != "" || got[0].Error != "" {
		t.Fatalf("success did not clear: %+v", got[0])
	}
}

func hudKindReadEvents(t *testing.T) []string {
	t.Helper()
	f, err := os.Open(hudEventsPath())
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var lines []string
	s := bufio.NewScanner(f)
	for s.Scan() {
		lines = append(lines, s.Text())
	}
	return lines
}

func hudKindEntry(kind string, at time.Time) hudCacheEntry {
	acct := HUDAccount{Provider: "claude", Home: "/Users/secretperson/.claude-x", Label: "person@example.com", Terminals: []string{}}
	if kind == "ok" {
		return hudCacheEntry{Account: acct, FetchedAt: at, StartedAt: at}
	}
	acct.Error, acct.ErrorKind = "HTTP 429", kind
	return hudCacheEntry{Account: acct, Error: "HTTP 429", FailAt: at, StartedAt: at, RetryAt: at.Add(time.Minute), Status: 429}
}

func TestUsageEventLogTransitions(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/Users/secretperson/.claude-x"
	now := time.Now()
	var lastOK time.Time
	step := func(kind string) {
		now = now.Add(time.Second)
		entry := hudKindEntry(kind, now)
		if kind == "ok" {
			lastOK = now
		} else {
			// A real failure is built from a snapshot holding the last success.
			entry.FetchedAt = lastOK
		}
		if err := hudMergeCache(map[string]hudCacheEntry{key: entry}); err != nil {
			t.Fatal(err)
		}
	}
	step("ok")
	if n := len(hudKindReadEvents(t)); n != 0 {
		t.Fatalf("first ok wrote %d lines", n)
	}
	step("rate_limited")
	step("rate_limited")
	if n := len(hudKindReadEvents(t)); n != 1 {
		t.Fatalf("want 1 line, got %d", n)
	}
	step("ok")
	lines := hudKindReadEvents(t)
	if len(lines) != 2 || !strings.Contains(lines[1], `"kind":"ok"`) || !strings.Contains(lines[0], `"status":429`) {
		t.Fatalf("lines = %v", lines)
	}
	for i := 0; i < 250; i++ {
		if i%2 == 0 {
			step("rate_limited")
		} else {
			step("ok")
		}
	}
	lines = hudKindReadEvents(t)
	if len(lines) != 200 || !strings.Contains(lines[199], `"kind":"ok"`) {
		t.Fatalf("len = %d last = %s", len(lines), lines[len(lines)-1])
	}
	raw, _ := os.ReadFile(hudEventsPath())
	for _, bad := range []string{hudKindMarkerToken, "person@example.com", "secretperson", "/Users/"} {
		if strings.Contains(string(raw), bad) {
			t.Fatalf("event log contains %q", bad)
		}
	}
	if !strings.Contains(lines[0], `"account":"`+hudEventAccount(key)+`"`) || len(hudEventAccount(key)) != 8 {
		t.Fatalf("account hash missing: %s", lines[0])
	}
}

func TestCacheWriteFailureWarning(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", root)
	if err := os.WriteFile(filepath.Join(root, "herdr-hud"), []byte("file, not dir"), 0600); err != nil {
		t.Fatal(err)
	}
	a := HUDAccount{Provider: "claude", Home: "/fake", Terminals: []string{}}
	fetchers := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		return HUDAccount{FiveHour: &HUDWindow{Used: 1}}, nil
	}}
	_, warning := hudCachedUsageReport(context.Background(), []HUDAccount{a}, 0, true, fetchers)
	if !strings.HasPrefix(warning, "cache write failed: ") {
		t.Fatalf("warning = %q", warning)
	}
}

func TestLateFailureDoesNotOverwriteNewerSuccess(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake"
	t1 := time.Now()
	t2 := t1.Add(time.Second)
	good := hudCacheEntry{Account: HUDAccount{FiveHour: &HUDWindow{Used: 42}}, FetchedAt: t2, StartedAt: t2}
	late := hudCacheEntry{Account: HUDAccount{Error: "HTTP 500", ErrorKind: "http"}, Error: "HTTP 500", FailAt: t2.Add(time.Second), StartedAt: t1}
	for _, order := range [][]hudCacheEntry{{good, late}, {late, good}} {
		_ = os.Remove(hudCachePath())
		for _, e := range order {
			if err := hudMergeCache(map[string]hudCacheEntry{key: e}); err != nil {
				t.Fatal(err)
			}
		}
		got := hudReadCache()[key]
		if got.Account.FiveHour == nil || got.Account.FiveHour.Used != 42 || !got.FetchedAt.Equal(t2) {
			t.Fatalf("got %+v", got)
		}
	}
	_ = os.Remove(hudCachePath())
	older := hudCacheEntry{Account: HUDAccount{FiveHour: &HUDWindow{Used: 7}}, FetchedAt: t1, StartedAt: t1}
	for _, e := range []hudCacheEntry{good, older} {
		if err := hudMergeCache(map[string]hudCacheEntry{key: e}); err != nil {
			t.Fatal(err)
		}
	}
	if got := hudReadCache()[key]; got.Account.FiveHour.Used != 42 {
		t.Fatalf("older success overwrote newer: %+v", got)
	}
}

func TestMergePrunesOldEntries(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	now := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	old := hudNow
	hudNow = func() time.Time { return now }
	defer func() { hudNow = old }()
	ancient := now.Add(-31 * 24 * time.Hour)
	if err := hudWriteCache(map[string]hudCacheEntry{
		"old":      {FetchedAt: ancient, FailAt: ancient},
		"oldnever": {},
		"recent":   {FetchedAt: ancient, FailAt: now.Add(-time.Hour)},
	}); err != nil {
		t.Fatal(err)
	}
	if err := hudMergeCache(map[string]hudCacheEntry{"new": {FetchedAt: now, StartedAt: now}}); err != nil {
		t.Fatal(err)
	}
	cache := hudReadCache()
	if _, ok := cache["old"]; ok {
		t.Fatal("old entry kept")
	}
	if _, ok := cache["oldnever"]; ok {
		t.Fatal("empty entry kept")
	}
	if _, ok := cache["recent"]; !ok {
		t.Fatal("recent failure pruned")
	}
}

func TestPruneKeepsActive429WithoutOtherTimes(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	now := time.Now()
	limited := hudCacheEntry{Account: HUDAccount{Error: "HTTP 429", ErrorKind: "rate_limited"}, Error: "HTTP 429", RetryAt: now.Add(time.Minute), Status: 429}
	if err := hudMergeCache(map[string]hudCacheEntry{"limited": limited}); err != nil {
		t.Fatal(err)
	}
	if err := hudMergeCache(map[string]hudCacheEntry{"other": {FetchedAt: now, StartedAt: now}}); err != nil {
		t.Fatal(err)
	}
	if got, ok := hudReadCache()["limited"]; !ok || !got.RetryAt.After(now) {
		t.Fatalf("active 429 backoff pruned: %+v ok=%v", got, ok)
	}
}

func TestPruneKeepsEntryWithRecentRetryAt(t *testing.T) {
	now := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	ancient := now.Add(-40 * 24 * time.Hour)
	cache := map[string]hudCacheEntry{
		"recentRetry": {FetchedAt: ancient, RetryAt: now.Add(-time.Hour)},
		"stale":       {FetchedAt: ancient, RetryAt: ancient},
	}
	got := hudPruneCache(cache, now)
	if _, ok := got["recentRetry"]; !ok {
		t.Fatal("entry with recent RetryAt pruned")
	}
	if _, ok := got["stale"]; ok {
		t.Fatal("stale entry kept")
	}
}

// Polls A and B both read an empty cache. A commits a success; B then fails
// and merges an update built from its empty snapshot, even when its attempt
// started after A committed.
func TestMergeOverlappingFailureKeepsFreshReading(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake"
	snapshot := time.Now()
	aDone := snapshot.Add(500 * time.Millisecond)
	bStart := aDone.Add(500 * time.Millisecond)
	a := hudCacheEntry{Account: HUDAccount{FiveHour: &HUDWindow{Used: 42}}, FetchedAt: aDone, StartedAt: snapshot}
	if err := hudMergeCache(map[string]hudCacheEntry{key: a}); err != nil {
		t.Fatal(err)
	}
	b := hudCacheEntry{Account: HUDAccount{Error: "HTTP 500", ErrorKind: "http"}, Error: "HTTP 500", FailAt: bStart.Add(time.Second), StartedAt: bStart}
	if err := hudMergeCache(map[string]hudCacheEntry{key: b}); err != nil {
		t.Fatal(err)
	}
	got := hudReadCache()[key]
	if got.Account.FiveHour == nil || got.Account.FiveHour.Used != 42 {
		t.Fatalf("fresh reading lost: %+v", got)
	}
}

// The failure was built from a snapshot that did not contain the stored success,
// even though that success finished before the snapshot was read.
func TestMergeFailureKeepsSuccessItDidNotSee(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake"
	fetched := time.Now()
	snapshot := fetched.Add(time.Second)
	if err := hudMergeCache(map[string]hudCacheEntry{key: {Account: HUDAccount{FiveHour: &HUDWindow{Used: 9}}, FetchedAt: fetched, StartedAt: fetched}}); err != nil {
		t.Fatal(err)
	}
	fail := hudCacheEntry{Error: "HTTP 500", FailAt: snapshot.Add(time.Second), StartedAt: snapshot}
	if err := hudMergeCache(map[string]hudCacheEntry{key: fail}); err != nil {
		t.Fatal(err)
	}
	if got := hudReadCache()[key]; got.Account.FiveHour == nil {
		t.Fatalf("unseen success lost: %+v", got)
	}
}

func TestClaudeBodyTransportTimeoutIsTimeout(t *testing.T) {
	hudKindFakeKeychain(t)
	home := hudKindClaudeHome(t, time.Now().Add(time.Hour).UnixMilli())
	stop := make(chan struct{})
	hudKindServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"five_hour":`))
		w.(http.Flusher).Flush()
		select {
		case <-stop:
		case <-r.Context().Done():
		}
	})
	t.Cleanup(func() { close(stop) })
	old := http.DefaultClient
	http.DefaultClient = &http.Client{Timeout: 150 * time.Millisecond}
	defer func() { http.DefaultClient = old }()
	_, err := fetchClaudeUsage(context.Background(), home)
	if kind := hudErrorKind(err); kind != "timeout" {
		t.Fatalf("kind = %q err = %v", kind, err)
	}
}

func TestCodexMalformedThenEOFIsBadResponse(t *testing.T) {
	_, err := hudCodexReadReply(context.Background(), strings.NewReader("{not-json}\n"))
	if kind := hudErrorKind(err); kind != "bad_response" {
		t.Fatalf("kind = %q err = %v", kind, err)
	}
	_, err = hudCodexReadReply(context.Background(), strings.NewReader(""))
	if kind := hudErrorKind(err); kind != "bad_response" {
		t.Fatalf("empty stream kind = %q", kind)
	}
}

func TestCodexUntypedFailureKinds(t *testing.T) {
	rpc := `{"id":2,"error":{"code":-32600,"message":"nope"}}` + "\n"
	for _, tc := range []struct{ name, in, kind, text string }{
		{"rpc error", rpc, "http", "codex app-server RPC error"},
		{"clean eof", "", "bad_response", "codex app-server stopped without usage"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := hudCodexReadReply(context.Background(), strings.NewReader(tc.in))
			if kind := hudErrorKind(err); kind != tc.kind {
				t.Fatalf("kind = %q err = %v", kind, err)
			}
			if err.Error() != tc.text {
				t.Fatalf("text = %q", err.Error())
			}
		})
	}
}

func TestCodexLaunchFailureKinds(t *testing.T) {
	bad := filepath.Join(t.TempDir(), "codex")
	if err := os.WriteFile(bad, []byte("#!/nonexistent/interp\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		lookup func() (string, error)
		text   string
	}{
		{"missing binary", func() (string, error) { return "", errors.New("codex binary not found") }, "codex binary not found"},
		{"start failure", func() (string, error) { return bad, nil }, "codex app-server failed to start"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prev := hudCodexLookup
			hudCodexLookup = tc.lookup
			t.Cleanup(func() { hudCodexLookup = prev })
			_, err := fetchCodexUsage(context.Background(), t.TempDir())
			if err == nil || hudErrorKind(err) != "login" || err.Error() != tc.text {
				t.Fatalf("kind = %q err = %v", hudErrorKind(err), err)
			}
		})
	}
}

// Poll B reads an empty cache and blocks in its fetch; poll A stores a success;
// B then fails with a rejection. The windows stay, the rejection is recorded.
func TestRV2OverlappingPollLosesNewerRejection(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", dir)
	acct := []HUDAccount{{Provider: "claude", Home: "/fake", ID: "x"}}
	entered, release := make(chan struct{}), make(chan struct{})
	slow := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		close(entered)
		<-release
		return HUDAccount{}, &hudKindError{Kind: "rejected", Status: 401, Msg: "login required"}
	}}
	fast := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		return HUDAccount{FiveHour: &HUDWindow{Used: 9}}, nil
	}}
	done := make(chan struct{})
	go func() { hudCachedUsage(context.Background(), acct, 0, true, slow); close(done) }()
	<-entered
	hudCachedUsage(context.Background(), acct, 0, true, fast)
	close(release)
	<-done
	got := hudReadCache()[hudAccountKey(acct[0])]
	if got.Account.FiveHour == nil || got.Account.FiveHour.Used != 9 || got.FetchedAt.IsZero() {
		t.Fatalf("windows lost: %+v", got)
	}
	if got.Account.ErrorKind != "rejected" || got.Error == "" || got.FailAt.IsZero() {
		t.Fatalf("rejection dropped: %+v", got)
	}
	third := hudCachedUsage(context.Background(), acct, 0, true, fast)
	if third[0].ErrorKind != "rejected" || third[0].FiveHour == nil || third[0].FiveHour.Used != 9 {
		t.Fatalf("third poll = %+v", third[0])
	}
	raw, _ := os.ReadFile(hudEventsPath())
	if n := strings.Count(string(raw), `"kind":"rejected"`); n != 1 {
		t.Fatalf("rejection events = %d: %s", n, raw)
	}
}

func TestRV2TruncatedClaudeBody(t *testing.T) {
	hudKindFakeKeychain(t)
	home := hudKindClaudeHome(t, time.Now().Add(time.Hour).UnixMilli())
	hudKindServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "100")
		w.WriteHeader(200)
		_, _ = w.Write([]byte("{"))
		w.(http.Flusher).Flush()
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			conn.Close()
		}
	})
	_, err := fetchClaudeUsage(context.Background(), home)
	if kind := hudErrorKind(err); kind != "bad_response" {
		t.Fatalf("kind = %q err = %v", kind, err)
	}
}

func TestRV2CodexOversizeMalformedLine(t *testing.T) {
	line := "{" + strings.Repeat("!", 4<<20) + "\n"
	_, err := hudCodexReadReply(context.Background(), strings.NewReader(line))
	if kind := hudErrorKind(err); kind != "bad_response" {
		t.Fatalf("kind = %q err = %v", kind, err)
	}
}

// Poll A fetches two accounts; the first returns 401, the second blocks A's
// merge. Poll B then stores a success for the first account. A's older
// rejection must not dim B's reading or log an event.
func TestRV3OlderRejectionAfterSuccess(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	first := HUDAccount{Provider: "claude", Home: "/fake/one", ID: "1"}
	second := HUDAccount{Provider: "claude", Home: "/fake/two", ID: "2"}
	failed, release := make(chan struct{}), make(chan struct{})
	slow := map[string]hudFetchFunc{"claude": func(_ context.Context, home string) (HUDAccount, error) {
		if home == first.Home {
			defer close(failed)
			return HUDAccount{}, &hudKindError{Kind: "rejected", Status: 401, Msg: "login required"}
		}
		<-release
		return HUDAccount{FiveHour: &HUDWindow{Used: 1}}, nil
	}}
	fast := map[string]hudFetchFunc{"claude": func(context.Context, string) (HUDAccount, error) {
		time.Sleep(20 * time.Millisecond) // the success is observed after A's rejection
		return HUDAccount{FiveHour: &HUDWindow{Used: 9}}, nil
	}}
	done := make(chan struct{})
	go func() { hudCachedUsage(context.Background(), []HUDAccount{first, second}, 0, true, slow); close(done) }()
	<-failed
	hudCachedUsage(context.Background(), []HUDAccount{first}, 0, true, fast)
	close(release)
	<-done
	next := hudCachedUsage(context.Background(), []HUDAccount{first}, 0, false, fast)
	if next[0].Stale || next[0].ErrorKind != "" || next[0].FiveHour == nil || next[0].FiveHour.Used != 9 {
		t.Fatalf("older rejection dimmed newer success: %+v", next[0])
	}
	raw, _ := os.ReadFile(hudEventsPath())
	if strings.Contains(string(raw), `"kind":"rejected"`) {
		t.Fatalf("older rejection logged: %s", raw)
	}
}

func TestRV3OutOfOrderFailureEvents(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake"
	at := time.Now()
	merge := func(e hudCacheEntry) {
		t.Helper()
		if err := hudMergeCache(map[string]hudCacheEntry{key: e}); err != nil {
			t.Fatal(err)
		}
	}
	fail := func(kind string, observed time.Time) hudCacheEntry {
		return hudCacheEntry{Account: HUDAccount{Provider: "claude", Error: kind, ErrorKind: kind}, Error: kind, FailAt: observed, ObservedAt: observed, StartedAt: at.Add(-2 * time.Second)}
	}
	merge(hudCacheEntry{Account: HUDAccount{Provider: "claude", FiveHour: &HUDWindow{Used: 5}}, FetchedAt: at, StartedAt: at})
	merge(fail("rejected", at.Add(time.Second)))
	merge(fail("timeout", at.Add(-time.Second)))
	merge(fail("rejected", at.Add(2*time.Second)))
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
	got := hudReadCache()[key]
	if got.Account.ErrorKind != "rejected" || !got.FailAt.Equal(at.Add(2*time.Second)) || got.Account.FiveHour == nil {
		t.Fatalf("got %+v", got)
	}
}

func TestRV3IdenticalOverlappingRejections(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	key := "claude|/fake"
	at := time.Now()
	for i := 1; i <= 2; i++ {
		obs := at.Add(time.Duration(i) * time.Second)
		e := hudCacheEntry{Account: HUDAccount{Provider: "claude", Error: "x", ErrorKind: "rejected"}, Error: "x", FailAt: obs, ObservedAt: obs, StartedAt: at}
		if err := hudMergeCache(map[string]hudCacheEntry{key: e}); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(hudKindReadEvents(t)); n != 1 {
		t.Fatalf("events = %d", n)
	}
}
