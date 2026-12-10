package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type HUDWindow struct {
	Used     float64 `json:"used_pct"`
	ResetsAt string  `json:"resets_at"`
}
type HUDCoupon struct {
	Title     string `json:"title"`
	ExpiresAt string `json:"expires_at"`
}
type HUDCoupons struct {
	Available     int         `json:"available"`
	NextExpiresAt string      `json:"next_expires_at"`
	Items         []HUDCoupon `json:"items"`
}
type HUDAccount struct {
	Selected  bool        `json:"selected,omitempty"`
	Provider  string      `json:"provider"`
	Home      string      `json:"home"`
	ID        string      `json:"id"`
	Label     string      `json:"label"`
	Plan      string      `json:"plan"`
	FiveHour  *HUDWindow  `json:"five_hour"`
	Weekly    *HUDWindow  `json:"weekly"`
	Coupons   *HUDCoupons `json:"coupons"`
	Terminals []string    `json:"terminals"`
	CheckedAt time.Time   `json:"checked_at"`
	Stale     bool        `json:"stale"`
	Error     string      `json:"error"`
	ErrorKind string      `json:"error_kind,omitempty"`
}
type HUDUsage struct {
	At       time.Time    `json:"at"`
	Accounts []HUDAccount `json:"accounts"`
	Error    string       `json:"error,omitempty"`
	Warning  string       `json:"warning,omitempty"`
}
type hudRegistryWindow struct {
	Remaining *float64  `json:"remaining,omitempty"`
	ResetsAt  time.Time `json:"resets_at,omitempty"`
}
type hudRegistryAccount struct {
	Provider     string            `json:"provider"`
	Home         string            `json:"home"`
	Email        string            `json:"email"`
	Plan         string            `json:"plan"`
	PlanOverride string            `json:"plan_override"`
	State        string            `json:"state"`
	Rank         int               `json:"rank"`
	FiveHour     hudRegistryWindow `json:"five_hour"`
	Weekly       hudRegistryWindow `json:"weekly"`
}
type hudRegistry struct {
	present     bool                 // distinguishes a missing registry from an intentionally empty one
	Accounts    []hudRegistryAccount `json:"accounts"`
	Ignored     []string             `json:"ignored"`
	Priority    string               `json:"priority"`
	Capacity    string               `json:"capacity"`
	PlanWeights map[string]int       `json:"plan_weights"`
}

func hudReadRegistry() (hudRegistry, error) {
	home, _ := os.UserHomeDir()
	root := os.Getenv("CR_HOME")
	if root == "" {
		root = filepath.Join(home, ".local", "share", "cr")
	}
	var r hudRegistry
	raw, err := os.ReadFile(filepath.Join(root, "registry.json"))
	if errors.Is(err, os.ErrNotExist) {
		return r, nil
	}
	if err != nil {
		return r, err
	}
	err = json.Unmarshal(raw, &r)
	r.present = true
	return r, err
}
func hudCanonicalHome(provider, home string) string {
	if provider == "codex" && home == "" {
		user, _ := os.UserHomeDir()
		return filepath.Join(user, ".codex")
	}
	return home
}
func hudAccountKey(a HUDAccount) string { return a.Provider + "|" + a.Home }
func hudAccount(provider, home string, r hudRegistry) HUDAccount {
	home = hudCanonicalHome(provider, home)
	id := filepath.Base(home)
	if home == "" {
		id = "default"
	}
	a := HUDAccount{Provider: provider, Home: home, ID: id, Label: "default", Terminals: []string{}}
	for _, entry := range r.Accounts {
		if entry.Provider == provider && hudCanonicalHome(provider, entry.Home) == home {
			a.Label = strings.SplitN(entry.Email, "@", 2)[0]
			if a.Label == "" {
				a.Label = "default"
			}
			a.Plan = entry.Plan
			break
		}
	}
	return a
}

type hudProcess struct {
	PID, PPID int
	Comm      string
}

func hudParseProcesses(raw string) []hudProcess {
	out := []hudProcess{}
	for _, line := range strings.Split(raw, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		ppid, e2 := strconv.Atoi(f[1])
		if e1 == nil && e2 == nil {
			out = append(out, hudProcess{pid, ppid, strings.Join(f[2:], " ")})
		}
	}
	return out
}

var hudClaudeExecutableVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+`)

func hudIsClaudeExecutable(path string) bool {
	if filepath.Base(path) == "claude" {
		return true
	}
	// Native installs use claude/versions/<version>, sometimes with a binary
	// inside the version directory. Never infer Claude from a version alone.
	for i := 0; i < 2; i++ {
		parent := filepath.Dir(path)
		if hudClaudeExecutableVersion.MatchString(filepath.Base(path)) && filepath.Base(parent) == "versions" && filepath.Base(filepath.Dir(parent)) == "claude" {
			return true
		}
		path = parent
	}
	return false
}

// Breadth-first traversal prefers the agent closest to the terminal's shell.
func hudFindAgent(root int, procs []hudProcess, args func(int) string) (int, string) {
	children := map[int][]hudProcess{}
	byID := map[int]hudProcess{}
	for _, p := range procs {
		children[p.PPID] = append(children[p.PPID], p)
		byID[p.PID] = p
	}
	queue := []int{root}
	seen := map[int]bool{}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		if seen[pid] {
			continue
		}
		seen[pid] = true
		p := byID[pid]
		name := filepath.Base(p.Comm)
		if name == "codex" {
			return pid, "codex"
		}
		if hudIsClaudeExecutable(p.Comm) {
			return pid, "claude"
		}
		if name == "node" && args != nil {
			if provider := hudNodeProvider(args(pid)); provider != "" {
				return pid, provider
			}
		}
		for _, child := range children[pid] {
			queue = append(queue, child.PID)
		}
	}
	return 0, ""
}
func hudNodeProvider(raw string) string {
	argv := hudShellSplit(raw)
	if len(argv) < 2 {
		return ""
	}
	i := 1
	for i < len(argv) && strings.HasPrefix(argv[i], "-") {
		i++
	}
	if i == len(argv) {
		return ""
	}
	script := argv[i]
	switch filepath.Base(script) {
	case "codex":
		return "codex"
	case "claude":
		return "claude"
	case "cli.js":
		if strings.Contains(script, "/@anthropic-ai/claude-code/") || strings.HasSuffix(script, "/claude/cli.js") {
			return "claude"
		}
	}
	return ""
}

var hudEnvBoundary = regexp.MustCompile(`(?:^| )[A-Z_][A-Z0-9_]*=`)

func hudEnvValue(raw, key string) string {
	matches := hudEnvBoundary.FindAllStringIndex(strings.TrimSpace(raw), -1)
	raw = strings.TrimSpace(raw)
	value := ""
	for i, m := range matches {
		start := m[0]
		if raw[start] == ' ' {
			start++
		}
		if raw[start:m[1]] != key+"=" {
			continue
		}
		end := len(raw)
		if i+1 < len(matches) {
			end = matches[i+1][0]
		}
		value = raw[m[1]:end]
	}
	return value
}
func hudNodeArgs(ctx context.Context, procs []hudProcess) map[int]string {
	ids := []string{}
	for _, p := range procs {
		if filepath.Base(p.Comm) == "node" {
			ids = append(ids, strconv.Itoa(p.PID))
		}
	}
	out := map[int]string{}
	if len(ids) == 0 {
		return out
	}
	raw, err := exec.CommandContext(ctx, "ps", "-o", "pid=,args=", "-p", strings.Join(ids, ",")).Output()
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err == nil {
			out[pid] = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), fields[0]))
		}
	}
	return out
}
func hudDiscover(ctx context.Context, terminals string, specified bool) ([]HUDAccount, error) {
	r, err := hudReadRegistry()
	if err != nil {
		return nil, fmt.Errorf("registry: %w", err)
	}
	accounts := []HUDAccount{}
	indices := map[string]int{}
	add := func(a HUDAccount, terminal string) {
		key := hudAccountKey(a)
		i, ok := indices[key]
		if !ok {
			i = len(accounts)
			indices[key] = i
			accounts = append(accounts, a)
		}
		if terminal != "" && !slices.Contains(accounts[i].Terminals, terminal) {
			accounts[i].Terminals = append(accounts[i].Terminals, terminal)
		}
	}
	if !specified {
		if !r.present {
			return hudDefaultAccounts(), nil
		}
		for _, entry := range r.Accounts {
			if entry.Provider != "codex" && entry.Provider != "claude" {
				continue
			}
			if slices.Contains(r.Ignored, entry.Provider+":"+strings.ToLower(strings.TrimSpace(entry.Email))) {
				continue
			}
			add(hudAccount(entry.Provider, entry.Home, r), "")
		}
		return accounts, nil
	}
	local := []string{}
	for _, address := range strings.Split(terminals, ",") {
		address = strings.TrimSpace(address)
		if address != "" && !strings.Contains(address, "/") {
			local = append(local, address)
		}
	}
	terminals = strings.Join(local, ",")
	if terminals == "" {
		return accounts, nil
	}
	hc := hudHCPath()
	if hc == "" {
		return accounts, nil
	}
	raw, err := exec.CommandContext(ctx, "ps", "-A", "-o", "pid=,ppid=,comm=").Output()
	if err != nil {
		return accounts, fmt.Errorf("ps: %w", err)
	}
	procs := hudParseProcesses(string(raw))
	nodeArgs := hudNodeArgs(ctx, procs)
	var failures []string
	for _, address := range strings.Split(terminals, ",") {
		address = strings.TrimSpace(address)
		if address == "" {
			continue
		}
		if strings.Contains(address, "/") {
			continue
		}
		raw, err := exec.CommandContext(ctx, hc, "get", address, "--json").Output()
		if err != nil {
			failures = append(failures, "terminal lookup failed")
			continue
		}
		var terminal struct {
			PID    int               `json:"pid"`
			Labels map[string]string `json:"labels"`
		}
		if json.Unmarshal(raw, &terminal) != nil || terminal.PID == 0 {
			failures = append(failures, "terminal has no pid")
			continue
		}
		if terminal.Labels["hub.observer"] != "" {
			continue
		}
		pid, provider := hudFindAgent(terminal.PID, procs, func(pid int) string { return nodeArgs[pid] })
		if pid == 0 {
			continue
		}
		raw, err = exec.CommandContext(ctx, "ps", "eww", "-o", "command=", "-p", strconv.Itoa(pid)).Output()
		if err != nil {
			failures = append(failures, "agent environment unavailable")
			continue
		}
		key := "CODEX_HOME"
		if provider == "claude" {
			key = "CLAUDE_CONFIG_DIR"
		}
		add(hudAccount(provider, hudEnvValue(string(raw), key), r), address)
	}
	if len(failures) > 0 {
		return accounts, errors.New(strings.Join(failures, "; "))
	}
	return accounts, nil
}

type hudCacheEntry struct {
	Account   HUDAccount `json:"account"`
	FetchedAt time.Time  `json:"fetched_at"`
	RetryAt   time.Time  `json:"retry_at,omitempty"`
	FailAt    time.Time  `json:"fail_at,omitempty"`
	Error     string     `json:"error,omitempty"`
	// ObservedAt is when a failure was observed; it orders failures against
	// successes and other failures, including 429s whose FailAt is zero.
	ObservedAt time.Time `json:"observed_at,omitempty"`
	// StartedAt and Status only travel from a fetch to hudMergeCache.
	StartedAt time.Time `json:"-"`
	Status    int       `json:"-"`
}
type hudFetchFunc func(context.Context, string) (HUDAccount, error)
type hudRateLimitError struct{ RetryAt time.Time }

func (e *hudRateLimitError) Error() string { return "HTTP 429" }

var hudFindGemini = hudGeminiBinary

func hudUsage(ctx context.Context, terminals string, specified bool, age time.Duration, refresh bool) HUDUsage {
	return hudUsageMode(ctx, terminals, specified, age, refresh, false)
}
func hudUsageMode(ctx context.Context, terminals string, specified bool, age time.Duration, refresh, selected bool) HUDUsage {
	out := HUDUsage{At: time.Now(), Accounts: []HUDAccount{}}
	var accounts []HUDAccount
	var err error
	if selected {
		accounts, err = hudDiscoverSelected(out.At)
	} else {
		accounts, err = hudDiscover(ctx, terminals, specified)
	}
	if err != nil {
		out.Error = err.Error()
	}
	if _, err := hudFindGemini(); err == nil {
		accounts = append(accounts, HUDAccount{Provider: "gemini", ID: "agy", Label: hudGeminiLabel(ctx), Selected: selected, Terminals: []string{}})
	}
	out.Accounts, out.Warning = hudCachedUsageReport(ctx, accounts, age, refresh, map[string]hudFetchFunc{"codex": fetchCodexUsage, "claude": fetchClaudeUsage, "gemini": fetchGeminiUsage})
	return out
}
func hudCachePath() string { return filepath.Join(hudCacheDir(), "hud-usage.json") }
func hudReadCache() map[string]hudCacheEntry {
	cache := map[string]hudCacheEntry{}
	raw, err := os.ReadFile(hudCachePath())
	if err == nil {
		_ = json.Unmarshal(raw, &cache)
	}
	if cache == nil {
		cache = map[string]hudCacheEntry{}
	}
	return cache
}
func hudWriteCache(cache map[string]hudCacheEntry) error {
	raw, err := json.Marshal(cache)
	if err != nil {
		return err
	}
	return hudWritePrivateFile(hudCachePath(), raw)
}

// Defaults and active-space polls may overlap. Merge only fetched entries under
// a short lock so one poll cannot erase another account's value/backoff.
func hudMergeCache(updates map[string]hudCacheEntry) error {
	_, err := hudMergeCacheEntries(updates)
	return err
}

// hudMergeCacheEntries merges updates and returns the resulting cache entries.
func hudMergeCacheEntries(updates map[string]hudCacheEntry) (map[string]hudCacheEntry, error) {
	if len(updates) == 0 {
		return nil, nil
	}
	unlock, err := hudLockFile(context.Background(), hudCachePath())
	if err != nil {
		return nil, err
	}
	defer unlock()
	cache := hudPruneCache(hudReadCache(), hudNow())
	var events []hudUsageEvent
	for key, entry := range updates {
		prev, existed := cache[key]
		if entry.Error != "" && existed && !hudFailureIsNewer(prev, entry) {
			continue
		}
		if entry.Error == "" && existed && prev.Error != "" && hudFailureObserved(prev).After(entry.FetchedAt) {
			// A success read before the stored failure was observed must not
			// clear it; it may only refresh the windows and reading time.
			if !hudMergeEntry(prev, existed, entry) {
				continue
			}
			entry = hudKeepFailureWithWindows(prev, entry)
		} else if !hudMergeEntry(prev, existed, entry) {
			if entry.Error == "" {
				continue
			}
			entry = hudKeepWindowsWithFailure(prev, entry)
		}
		if ev := hudUsageEventFor(key, prev, existed, entry); ev != nil {
			events = append(events, *ev)
		}
		cache[key] = entry
	}
	if err := hudWriteCache(cache); err != nil {
		return nil, err
	}
	hudAppendUsageEvents(events)
	return cache, nil
}

// Discovery metadata is always current; cache entries never retain terminal lists.
func hudOverlay(cached, identity HUDAccount) HUDAccount {
	cached.Selected = identity.Selected
	cached.Provider = identity.Provider
	cached.Home = identity.Home
	cached.ID = identity.ID
	cached.Label = identity.Label
	cached.Terminals = identity.Terminals
	if cached.Plan == "" {
		cached.Plan = identity.Plan
	}
	return cached
}
func hudCachedUsage(ctx context.Context, accounts []HUDAccount, age time.Duration, refresh bool, fetchers map[string]hudFetchFunc) []HUDAccount {
	out, _ := hudCachedUsageReport(ctx, accounts, age, refresh, fetchers)
	return out
}

// hudCachedUsageReport also returns a warning when the cache could not be saved.
func hudCachedUsageReport(ctx context.Context, accounts []HUDAccount, age time.Duration, refresh bool, fetchers map[string]hudFetchFunc) ([]HUDAccount, string) {
	snapshotAt := time.Now()
	cache := hudReadCache()
	updates := map[string]hudCacheEntry{}
	out := make([]HUDAccount, len(accounts))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, a := range accounts {
		wg.Add(1)
		go func(i int, a HUDAccount) {
			defer wg.Done()
			key := hudAccountKey(a)
			mu.Lock()
			entry, exists := cache[key]
			mu.Unlock()
			now := time.Now()
			floor := hudUsageFloor(a.Provider)
			maxAge, failureAge := hudUsageAges(a.Provider, age)
			if exists {
				if reply, holding := hudReplyFromEntry(entry, a, now, failureAge); holding {
					out[i] = reply
					return
				}
			}
			if exists && !entry.FetchedAt.IsZero() && now.Sub(entry.FetchedAt) >= 0 && (now.Sub(entry.FetchedAt) < floor || !refresh && now.Sub(entry.FetchedAt) < maxAge) {
				out[i], _ = hudReplyFromEntry(entry, a, now, failureAge)
				return
			}
			startedAt := time.Now()
			fetch, ok := fetchers[a.Provider]
			var value HUDAccount
			var err error
			if !ok {
				err = errors.New("unsupported provider")
			} else {
				value, err = fetch(ctx, a.Home)
			}
			if err != nil {
				observedAt := time.Now()
				if exists {
					a = hudOverlay(entry.Account, a)
				}
				a.Stale = true
				a.Error = hudSafeError(err)
				a.ErrorKind = hudErrorKind(err)
				entry.Account = a
				entry.Account.Terminals = []string{}
				entry.Error = a.Error
				entry.RetryAt = time.Time{}
				entry.ObservedAt = observedAt
				// Compare against the cache snapshot, not the attempt start: an
				// overlapping poll may have stored a newer success since then.
				entry.StartedAt, entry.Status = snapshotAt, hudErrorStatus(err)
				var rate *hudRateLimitError
				if errors.As(err, &rate) {
					entry.FailAt = time.Time{}
					entry.RetryAt = rate.RetryAt
					if entry.RetryAt.After(observedAt.Add(time.Hour)) {
						entry.RetryAt = observedAt.Add(time.Hour)
					}
				} else {
					entry.FailAt = observedAt
				}
				mu.Lock()
				updates[key] = entry
				mu.Unlock()
				out[i] = a
				return
			}
			a = hudOverlay(value, a)
			a.CheckedAt = time.Now()
			a.Stale = false
			a.Error, a.ErrorKind = "", ""
			out[i] = a
			stored := a
			stored.Terminals = []string{}
			mu.Lock()
			updates[key] = hudCacheEntry{Account: stored, FetchedAt: a.CheckedAt, StartedAt: startedAt}
			mu.Unlock()
		}(i, a)
	}
	wg.Wait()
	merged, err := hudMergeCacheEntries(updates)
	if err != nil {
		return out, "cache write failed: " + err.Error()
	}
	return hudRepliesFromCache(accounts, out, merged, age, time.Now()), ""
}

// hudUsageAges returns the cache age limit and the failure hold for a provider.
func hudUsageAges(provider string, age time.Duration) (maxAge, failureAge time.Duration) {
	maxAge = age
	if floor := hudUsageFloor(provider); maxAge < floor {
		maxAge = floor
	}
	failureAge = maxAge / 2
	if failureAge < time.Minute {
		failureAge = time.Minute
	}
	return maxAge, failureAge
}

// hudReplyFromEntry turns a stored cache entry into the reply for a at now.
// holding reports whether a recent failure or an active 429 still applies;
// otherwise the reply carries the stored windows with no error.
func hudReplyFromEntry(entry hudCacheEntry, a HUDAccount, now time.Time, failureAge time.Duration) (reply HUDAccount, holding bool) {
	r := hudOverlay(entry.Account, a)
	switch {
	case !entry.FailAt.IsZero() && now.Sub(entry.FailAt) < failureAge:
		r.Stale, r.Error = true, entry.Error
		return r, true
	case now.Before(entry.RetryAt):
		r.Stale = true
		r.Error, r.ErrorKind = "HTTP 429", "rate_limited"
		return r, true
	case entry.Error != "" && r.FiveHour == nil && r.Weekly == nil:
		// No usable windows to show: keep reporting the stored failure, but
		// let the next poll fetch again.
		r.Stale, r.Error, r.ErrorKind = true, entry.Error, entry.Account.ErrorKind
		return r, false
	}
	r.Stale = false
	r.Error, r.ErrorKind = "", ""
	return r, false
}

// hudRepliesFromCache rebuilds every account's reply in the batch, fetched or
// cache hit, from its merged cache entry with hudReplyFromEntry, so a newer
// stored rejection wins and unchanged accounts reply as a cache hit would.
// Accounts without a merged entry keep this poll's own result.
func hudRepliesFromCache(accounts, out []HUDAccount, merged map[string]hudCacheEntry, age time.Duration, now time.Time) []HUDAccount {
	replies := make([]HUDAccount, len(out))
	copy(replies, out)
	for i, a := range accounts {
		entry, ok := merged[hudAccountKey(a)]
		if !ok {
			continue
		}
		_, failureAge := hudUsageAges(a.Provider, age)
		replies[i], _ = hudReplyFromEntry(entry, a, now, failureAge)
	}
	return replies
}
func hudSafeError(err error) string {
	// Do not copy provider response bodies, credentials or account identifiers into
	// public JSON/cache. Fetchers return bounded errors without raw provider data.
	var rate *hudRateLimitError
	if errors.As(err, &rate) {
		return "HTTP 429"
	}
	return err.Error()
}
func hudSortCoupons(c *HUDCoupons) {
	sort.Slice(c.Items, func(i, j int) bool { return c.Items[i].ExpiresAt < c.Items[j].ExpiresAt })
	c.NextExpiresAt = ""
	for _, item := range c.Items {
		if item.ExpiresAt != "" {
			c.NextExpiresAt = item.ExpiresAt
			break
		}
	}
}

func hudUsageFloor(provider string) time.Duration {
	switch provider {
	case "codex":
		return 15 * time.Second
	case "claude":
		return 120 * time.Second
	case "gemini":
		return 300 * time.Second
	}
	return 0
}

// Ported from capacity-roller/main.go:17-152,159-167 (ranking/usable),
// runner.go:225-243 (first usable candidate), and store.go:49-59 (ignored key).
// Like cr, elapsed reset timestamps do not change registry remaining values.
// This read-only snapshot does not run runPreferred's network refresh probes.
func hudCRPlanWeight(provider, plan string) float64 {
	p := strings.ToLower(strings.TrimSpace(plan))
	if provider == "codex" {
		switch {
		case strings.Contains(p, "business"):
			if strings.Contains(p, "100") || strings.Contains(p, "5x") {
				return 4
			}
			return 3
		case strings.Contains(p, "enterprise") || strings.Contains(p, "edu"):
			return 0
		case strings.Contains(p, "pro") && strings.Contains(p, "lite"):
			return 3.5
		case strings.Contains(p, "pro") && strings.Contains(p, "20x"):
			return 5
		case strings.Contains(p, "pro"):
			return 4
		case strings.Contains(p, "plus"):
			return 3
		case strings.Contains(p, "go"):
			return 2
		case strings.Contains(p, "free"):
			return 1
		}
	} else {
		switch {
		case strings.Contains(p, "max") && strings.Contains(p, "20x"):
			return 4
		case strings.Contains(p, "max"):
			return 3
		case strings.Contains(p, "pro"):
			return 2
		case strings.Contains(p, "free"):
			return 1
		}
	}
	return 0
}

func hudCREffectivePlan(a hudRegistryAccount) string {
	if a.PlanOverride != "" {
		return a.PlanOverride
	}
	return a.Plan
}

func hudCRScoreWindow(w hudRegistryWindow) float64 {
	if w.Remaining == nil {
		return -1
	}
	return *w.Remaining
}

func hudCREffectiveWeight(r hudRegistry, a hudRegistryAccount) float64 {
	plan := hudCREffectivePlan(a)
	if n, ok := r.PlanWeights[a.Provider+":"+strings.ToLower(plan)]; ok {
		return float64(n)
	}
	return hudCRPlanWeight(a.Provider, plan)
}
func hudCRUsable(a hudRegistryAccount) bool {
	if a.State != "ready" {
		return false
	}
	if a.FiveHour.Remaining != nil && *a.FiveHour.Remaining <= 0 {
		return false
	}
	if a.Weekly.Remaining != nil && *a.Weekly.Remaining <= 0 {
		return false
	}
	return true
}
func hudCRSortedAccounts(r hudRegistry, provider string) []hudRegistryAccount {
	list := make([]hudRegistryAccount, 0)
	for _, a := range r.Accounts {
		if provider == "" || a.Provider == provider {
			list = append(list, a)
		}
	}
	mode := r.Priority
	if mode == "" {
		mode = "plan-high"
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if mode == "custom" && a.Rank != b.Rank {
			if a.Rank == 0 {
				return false
			}
			if b.Rank == 0 {
				return true
			}
			return a.Rank < b.Rank
		}
		if mode == "custom" {
			return hudCREmailLess(a.Email, b.Email)
		}
		if mode == "plan-high" || mode == "plan-low" {
			x, y := hudCREffectiveWeight(r, a), hudCREffectiveWeight(r, b)
			if x != y {
				if mode == "plan-high" {
					return x > y
				}
				return x < y
			}
		}
		if hudCRUsable(a) != hudCRUsable(b) {
			return hudCRUsable(a)
		}
		if r.Capacity != "neutral" && (a.Weekly.Remaining == nil) != (b.Weekly.Remaining == nil) {
			return a.Weekly.Remaining != nil
		}
		if r.Capacity != "neutral" && hudCRScoreWindow(a.Weekly) != hudCRScoreWindow(b.Weekly) {
			if r.Capacity == "least" && mode != "custom" {
				return hudCRScoreWindow(a.Weekly) < hudCRScoreWindow(b.Weekly)
			}
			return hudCRScoreWindow(a.Weekly) > hudCRScoreWindow(b.Weekly)
		}
		if r.Capacity != "neutral" && (a.FiveHour.Remaining == nil) != (b.FiveHour.Remaining == nil) {
			return a.FiveHour.Remaining != nil
		}
		if r.Capacity != "neutral" && hudCRScoreWindow(a.FiveHour) != hudCRScoreWindow(b.FiveHour) {
			if r.Capacity == "least" && mode != "custom" {
				return hudCRScoreWindow(a.FiveHour) < hudCRScoreWindow(b.FiveHour)
			}
			return hudCRScoreWindow(a.FiveHour) > hudCRScoreWindow(b.FiveHour)
		}
		return hudCREmailLess(a.Email, b.Email)
	})
	return list
}

func hudCREmailLess(a, b string) bool {
	aLocal, _, _ := strings.Cut(a, "@")
	bLocal, _, _ := strings.Cut(b, "@")
	if aLocal != bLocal {
		return aLocal < bLocal
	}
	return a < b
}

func hudCRPick(reg hudRegistry, provider string, now time.Time) (hudRegistryAccount, bool) {
	_ = now // cr's snapshot ranking does not adjust elapsed resets.
	for _, a := range hudCRSortedAccounts(reg, provider) {
		if hudCRUsable(a) {
			return a, true
		}
	}
	return hudRegistryAccount{}, false
}
func hudDiscoverSelected(now time.Time) ([]HUDAccount, error) {
	r, err := hudReadRegistry()
	if err != nil {
		return nil, fmt.Errorf("registry: %w", err)
	}
	if !r.present {
		return hudDefaultAccounts(), nil
	}
	accounts := []HUDAccount{}
	for _, provider := range []string{"codex", "claude"} {
		if a, ok := hudCRPick(r, provider, now); ok {
			identity := hudAccount(provider, a.Home, r)
			identity.Selected = true
			accounts = append(accounts, identity)
		}
	}
	return accounts, nil
}
