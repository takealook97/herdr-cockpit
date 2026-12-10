package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var hudClaudeCLIVersionOnce sync.Once
var hudClaudeCLIVersionCached string

func hudClaudeCLIVersion() string {
	hudClaudeCLIVersionOnce.Do(func() {
		home, _ := os.UserHomeDir()
		hudClaudeCLIVersionCached = hudDetectClaudeCLIVersion(home, exec.LookPath)
	})
	return hudClaudeCLIVersionCached
}

// Inspect native install paths only; never launch Claude to discover its version.
func hudDetectClaudeCLIVersion(home string, lookPath func(string) (string, error)) string {
	if path, err := lookPath("claude"); err == nil {
		if resolved, err := filepath.EvalSymlinks(path); err == nil && hudIsClaudeExecutable(resolved) {
			for i := 0; i < 2; i++ {
				parent := filepath.Dir(resolved)
				if filepath.Base(parent) == "versions" && filepath.Base(filepath.Dir(parent)) == "claude" && hudClaudeExecutableVersion.MatchString(filepath.Base(resolved)) {
					return filepath.Base(resolved)
				}
				resolved = parent
			}
		}
	}
	entries, _ := os.ReadDir(filepath.Join(home, ".local", "share", "claude", "versions"))
	best := ""
	for _, entry := range entries {
		version := entry.Name()
		if hudClaudeExecutableVersion.MatchString(version) && (best == "" || hudClaudeVersionLess(best, version)) {
			best = version
		}
	}
	if best == "" {
		return "2.1.321"
	}
	return best
}

func hudClaudeVersionLess(a, b string) bool {
	av := strings.Split(hudClaudeExecutableVersion.FindString(a), ".")
	bv := strings.Split(hudClaudeExecutableVersion.FindString(b), ".")
	for i := range av {
		x, y := strings.TrimLeft(av[i], "0"), strings.TrimLeft(bv[i], "0")
		if len(x) != len(y) {
			return len(x) < len(y)
		}
		if x != y {
			return x < y
		}
	}
	return false
}

func hudProviderEnv(home string) []string {
	env := []string{}
	for _, e := range os.Environ() {
		key, _, _ := strings.Cut(e, "=")
		switch key {
		case "CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_ACCESS_TOKEN", "CR_CODEX_NO_DAEMON", "CR_LAUNCH_EMAIL", "HERDR_AGENT":
			continue
		}
		env = append(env, e)
	}
	return append(env, "CODEX_HOME="+home)
}

// hudCodexLookup is the binary resolver; tests replace it.
var hudCodexLookup = hudCodexBinary

func hudCodexBinary() (string, error) {
	if path, err := exec.LookPath("codex"); err == nil {
		return path, nil
	}
	home, _ := os.UserHomeDir()
	for _, path := range []string{filepath.Join(home, ".local", "bin", "codex"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex"} {
		if st, err := os.Stat(path); err == nil && !st.IsDir() && st.Mode()&0111 != 0 {
			return path, nil
		}
	}
	return "", errors.New("codex binary not found")
}
func fetchCodexUsage(ctx context.Context, home string) (HUDAccount, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	path, err := hudCodexLookup()
	if err != nil {
		return HUDAccount{}, hudKindErr("login", err.Error())
	}
	cmd := exec.CommandContext(ctx, path, "app-server", "-c", "cli_auth_credentials_store=file")
	cmd.Env = hudProviderEnv(home)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return HUDAccount{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return HUDAccount{}, err
	}
	if err = cmd.Start(); err != nil {
		stdin.Close()
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return HUDAccount{}, hudKindErr("timeout", "codex app-server start timed out")
		}
		return HUDAccount{}, hudKindErr("login", "codex app-server failed to start")
	}
	defer func() { stdin.Close(); _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	// A descendant retaining stdout must not keep a HUD invocation alive beyond
	// the deadline after CommandContext has killed the app-server process.
	stopRead := context.AfterFunc(ctx, func() { _ = stdout.Close() })
	defer stopRead()
	encoder := json.NewEncoder(stdin)
	for _, call := range []any{
		map[string]any{"id": 1, "method": "initialize", "params": map[string]any{"clientInfo": map[string]string{"name": "orch-hud", "version": "0.1.0"}}},
		map[string]any{"method": "initialized", "params": map[string]any{}},
		map[string]any{"id": 2, "method": "account/rateLimits/read", "params": map[string]any{"excludeResetCreditDetails": false}},
	} {
		if encoder.Encode(call) != nil {
			return HUDAccount{}, errors.New("codex app-server write failed")
		}
	}
	return hudCodexReadReply(ctx, stdout)
}

// hudCodexReadReply scans app-server output for the rate-limit reply. A stream
// that ends after malformed lines is a bad response, not an untyped failure.
func hudCodexReadReply(ctx context.Context, stdout io.Reader) (HUDAccount, error) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	malformed := false
	for scanner.Scan() {
		var response struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if json.Unmarshal(scanner.Bytes(), &response) != nil {
			malformed = true
			continue
		}
		if len(response.Error) > 0 && string(response.Error) != "null" {
			return HUDAccount{}, hudKindErr("http", "codex app-server RPC error")
		}
		if response.ID == 2 {
			return hudParseCodex(response.Result)
		}
	}
	if ctx.Err() != nil {
		return HUDAccount{}, hudKindErr("timeout", "codex usage timed out")
	}
	if scanner.Err() != nil || malformed {
		return HUDAccount{}, hudKindErr("bad_response", "invalid codex app-server output")
	}
	return HUDAccount{}, hudKindErr("bad_response", "codex app-server stopped without usage")
}
func hudUnixDate(seconds int64) string {
	if seconds <= 0 {
		return ""
	}
	return time.Unix(seconds, 0).UTC().Format(time.RFC3339)
}
func hudParseCodex(raw []byte) (HUDAccount, error) {
	type window struct {
		Used    float64 `json:"usedPercent"`
		Reset   int64   `json:"resetsAt"`
		Minutes int     `json:"windowDurationMins"`
	}
	var body struct {
		Allowed *bool `json:"ordinaryUsageAllowed"`
		Limits  struct {
			Primary   *window `json:"primary"`
			Secondary *window `json:"secondary"`
			Plan      string  `json:"planType"`
		} `json:"rateLimits"`
		Credits *struct {
			Count int `json:"availableCount"`
			Items []struct {
				Title   string `json:"title"`
				Status  string `json:"status"`
				Expires int64  `json:"expiresAt"`
			} `json:"credits"`
		} `json:"rateLimitResetCredits"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return HUDAccount{}, hudKindErr("bad_response", "invalid codex usage JSON")
	}
	if body.Allowed != nil && !*body.Allowed {
		return HUDAccount{}, errors.New("ordinary usage unavailable")
	}
	a := HUDAccount{Plan: body.Limits.Plan}
	for i, w := range []*window{body.Limits.Primary, body.Limits.Secondary} {
		if w == nil {
			continue
		}
		value := &HUDWindow{Used: w.Used, ResetsAt: hudUnixDate(w.Reset)}
		switch {
		case w.Minutes == 300:
			a.FiveHour = value
		case w.Minutes == 10080:
			a.Weekly = value
		case i == 0:
			a.FiveHour = value
		default:
			a.Weekly = value
		}
	}
	if body.Credits != nil {
		a.Coupons = &HUDCoupons{Available: body.Credits.Count, Items: []HUDCoupon{}}
		for _, item := range body.Credits.Items {
			if item.Status == "available" {
				a.Coupons.Items = append(a.Coupons.Items, HUDCoupon{item.Title, hudUnixDate(item.Expires)})
			}
		}
		hudSortCoupons(a.Coupons)
	}
	if a.FiveHour == nil && a.Weekly == nil && a.Coupons == nil {
		return a, hudKindErr("bad_response", "codex usage response has no supported limits")
	}
	return a, nil
}

const hudClaudeKeychainService = "Claude Code-credentials"

// hudClaudeUsageURL is a test seam; tests point it at a local server.
var hudClaudeUsageURL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"

// hudReadKind gives the error_kind of a body read failure: a context deadline or
// a transport timeout (client timeout, net.Error) is a timeout; any other read
// failure (truncated body, closed connection) is a bad response.
func hudReadKind(ctx context.Context, err error) string {
	if kind := hudTransportKind(ctx, err); kind == "timeout" {
		return kind
	}
	return "bad_response"
}

var hudClaudeCurrentUser = user.Current
var hudClaudeSecurityRun = func(ctx context.Context, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, "security", args...).Output()
}

// hudClaudeKeychainRead is a test seam for the read-only keychain lookup.
var hudClaudeKeychainRead = func(ctx context.Context, service string) ([]byte, error) {
	username := ""
	if current, err := hudClaudeCurrentUser(); err == nil && current != nil {
		username = current.Username
	}
	if username == "" {
		username = os.Getenv("USER")
	}
	if username != "" {
		raw, err := hudClaudeSecurityRun(ctx, "find-generic-password", "-s", service, "-a", username, "-w")
		if err == nil && len(raw) > 0 {
			return raw, nil
		}
	}
	return hudClaudeSecurityRun(ctx, "find-generic-password", "-s", service, "-w")
}

// hudClaudeCredentialsRaw only reads the Claude Code credential (keychain, then
// file); it never refreshes, rewrites or deletes it.
func hudClaudeCredentialsRaw(ctx context.Context, home string) ([]byte, error) {
	var raw []byte
	if runtime.GOOS == "darwin" {
		service := hudClaudeKeychainService
		if home != "" {
			sum := sha256.Sum256([]byte(home))
			service += "-" + hex.EncodeToString(sum[:])[:8]
		}
		raw, _ = hudClaudeKeychainRead(ctx, service)
	}
	if len(raw) > 0 {
		return raw, nil
	}
	path := filepath.Join(home, ".credentials.json")
	if home == "" {
		user, _ := os.UserHomeDir()
		path = filepath.Join(user, ".claude", ".credentials.json")
	}
	return os.ReadFile(path)
}

func hudClaudeToken(ctx context.Context, home string) (string, error) {
	raw, _ := hudClaudeCredentialsRaw(ctx, home)
	return hudParseClaudeCredentials(raw, time.Now())
}
func hudParseClaudeCredentials(raw []byte, now time.Time) (string, error) {
	var body struct {
		OAuth struct {
			Token   string `json:"accessToken"`
			Expires int64  `json:"expiresAt"`
		} `json:"claudeAiOauth"`
	}
	if json.Unmarshal(raw, &body) != nil || body.OAuth.Token == "" {
		return "", hudKindErr("login", "login required")
	}
	if body.OAuth.Expires > 0 && !now.Before(time.UnixMilli(body.OAuth.Expires)) {
		return "", hudKindErr("expired", "token expired; open claude to refresh")
	}
	return body.OAuth.Token, nil
}
func fetchClaudeUsage(ctx context.Context, home string) (HUDAccount, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	token, err := hudClaudeToken(ctx, home)
	if err != nil {
		return HUDAccount{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, hudClaudeUsageURL, nil)
	if err != nil {
		return HUDAccount{}, errors.New("claude usage request failed")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("anthropic-version", "2023-06-01")
	// Limit-reset grants are gated to the Claude CLI surface. Use the client
	// signature verified with this usage schema; a generic Go agent returns none.
	req.Header.Set("User-Agent", "claude-cli/"+hudClaudeCLIVersion()+" (external, cli)")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return HUDAccount{}, hudKindErr(hudTransportKind(ctx, err), "claude usage request failed")
	}
	defer res.Body.Close()
	if res.StatusCode == 429 {
		return HUDAccount{}, &hudRateLimitError{RetryAt: hudRetryAt(res.Header.Get("Retry-After"), time.Now())}
	}
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return HUDAccount{}, &hudKindError{Kind: "rejected", Status: res.StatusCode, Msg: "login required"}
	}
	if res.StatusCode != 200 {
		return HUDAccount{}, &hudKindError{Kind: "http", Status: res.StatusCode, Msg: fmt.Sprintf("HTTP %d", res.StatusCode)}
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if err != nil {
		return HUDAccount{}, hudKindErr(hudReadKind(ctx, err), "claude usage read failed")
	}
	return hudParseClaude(raw)
}
func hudRetryAt(value string, now time.Time) time.Time {
	if seconds, err := strconv.Atoi(value); err == nil && seconds >= 0 {
		if seconds > 3600 {
			seconds = 3600
		}
		return now.Add(time.Duration(seconds) * time.Second)
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		if at.After(now.Add(time.Hour)) {
			return now.Add(time.Hour)
		}
		return at
	}
	return now.Add(5 * time.Minute)
}
func hudParseClaude(raw []byte) (HUDAccount, error) {
	return hudParseClaudeAt(raw, time.Now())
}

func hudParseClaudeAt(raw []byte, now time.Time) (HUDAccount, error) {
	type window struct {
		Used   *float64 `json:"utilization"`
		Resets string   `json:"resets_at"`
		Reset  string   `json:"reset_at"`
	}
	var body struct {
		Five   *window `json:"five_hour"`
		Seven  *window `json:"seven_day"`
		Limits []struct {
			Kind    string   `json:"kind"`
			Used    *float64 `json:"utilization"`
			Percent *float64 `json:"percent"`
			Resets  string   `json:"resets_at"`
		} `json:"limits"`
		Cedar *struct {
			Eligible *bool `json:"eligible"`
			Grants   []struct {
				Label      string `json:"label"`
				ResetsLeft int    `json:"resets_left"`
				EndsAt     string `json:"ends_at"`
			} `json:"grants"`
		} `json:"cedar_ember"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return HUDAccount{}, hudKindErr("bad_response", "invalid claude usage JSON")
	}
	date := func(s string) string {
		at, err := time.Parse(time.RFC3339, s)
		if err != nil {
			return ""
		}
		return at.UTC().Format(time.RFC3339)
	}
	parse := func(w *window) *HUDWindow {
		if w == nil || w.Used == nil {
			return nil
		}
		s := w.Resets
		if s == "" {
			s = w.Reset
		}
		return &HUDWindow{Used: *w.Used, ResetsAt: date(s)}
	}
	a := HUDAccount{FiveHour: parse(body.Five), Weekly: parse(body.Seven)}
	for _, limit := range body.Limits {
		v := limit.Percent
		if v == nil {
			v = limit.Used
		}
		if v == nil {
			continue
		}
		w := &HUDWindow{Used: *v, ResetsAt: date(limit.Resets)}
		if limit.Kind == "session" && a.FiveHour == nil {
			a.FiveHour = w
		}
		if (limit.Kind == "weekly" || limit.Kind == "weekly_all") && a.Weekly == nil {
			a.Weekly = w
		}
	}
	if body.Cedar != nil && (body.Cedar.Eligible == nil || *body.Cedar.Eligible) {
		a.Coupons = &HUDCoupons{Items: []HUDCoupon{}}
		for _, grant := range body.Cedar.Grants {
			if endsAt, err := time.Parse(time.RFC3339, grant.EndsAt); err == nil && endsAt.Before(now) {
				continue
			}
			if grant.ResetsLeft > 0 {
				a.Coupons.Available += grant.ResetsLeft
				a.Coupons.Items = append(a.Coupons.Items, HUDCoupon{grant.Label, date(grant.EndsAt)})
			}
		}
		hudSortCoupons(a.Coupons)
	}
	if a.FiveHour == nil && a.Weekly == nil {
		return a, hudKindErr("bad_response", "usage response has no supported windows")
	}
	return a, nil
}

func hudGeminiBinary() (string, error) {
	if path, err := exec.LookPath("agy"); err == nil {
		return path, nil
	}
	home, _ := os.UserHomeDir()
	for _, path := range []string{"/opt/homebrew/bin/agy", filepath.Join(home, ".local", "bin", "agy")} {
		if st, err := os.Stat(path); err == nil && !st.IsDir() && st.Mode()&0111 != 0 {
			return path, nil
		}
	}
	return "", errors.New("agy binary not found")
}
func fetchGeminiUsage(ctx context.Context, _ string) (HUDAccount, error) {
	path, err := hudGeminiBinary()
	if err != nil {
		return HUDAccount{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-p", "/usage", "--output-format", "json", "--print-timeout", "20s")
	cmd.Dir = os.TempDir()
	raw, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return HUDAccount{}, hudKindErr("timeout", "gemini usage timed out")
		}
		return HUDAccount{}, errors.New("gemini usage command failed")
	}
	return hudParseGemini(raw)
}
func hudParseGemini(raw []byte) (HUDAccount, error) {
	var body struct {
		Command struct {
			Data struct {
				Groups []struct {
					Name    string `json:"name"`
					Buckets []struct {
						Window    string   `json:"window"`
						Remaining *float64 `json:"remaining_fraction"`
						Reset     string   `json:"reset_time"`
					} `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return HUDAccount{}, hudKindErr("bad_response", "invalid gemini usage JSON")
	}
	a := HUDAccount{}
	for _, group := range body.Command.Data.Groups {
		if !strings.HasPrefix(group.Name, "Gemini") {
			continue
		}
		for _, b := range group.Buckets {
			if b.Remaining == nil || *b.Remaining < 0 || *b.Remaining > 1 {
				continue
			}
			at, err := time.Parse(time.RFC3339, b.Reset)
			if err != nil {
				continue
			}
			w := &HUDWindow{Used: math.Round((1 - *b.Remaining) * 100), ResetsAt: at.UTC().Format(time.RFC3339)}
			switch b.Window {
			case "5h":
				a.FiveHour = w
			case "weekly":
				a.Weekly = w
			}
		}
		break
	}
	if a.FiveHour == nil && a.Weekly == nil {
		return a, hudKindErr("bad_response", "gemini usage response has no supported windows")
	}
	return a, nil
}

// Only the email local part leaves this function; credentials are never cached.
func hudGeminiLabel(ctx context.Context) string {
	raw, err := exec.CommandContext(ctx, "security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w").Output()
	if err != nil {
		return ""
	}
	return hudParseGeminiLabel(string(raw))
}

func hudParseGeminiLabel(raw string) string {
	encoded, ok := strings.CutPrefix(strings.TrimSpace(raw), "go-keyring-base64:")
	if !ok {
		return ""
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return ""
	}
	var value struct {
		Email string `json:"id_token_email"`
	}
	if json.Unmarshal(data, &value) != nil {
		return ""
	}
	local, domain, ok := strings.Cut(value.Email, "@")
	if !ok || domain == "" {
		return ""
	}
	return local
}
