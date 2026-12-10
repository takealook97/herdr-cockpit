package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHUDModelDisplay(t *testing.T) {
	for id, want := range map[string]string{
		"claude-opus-5-5": "opus-5.5", "claude-sonnet-5-5": "sonnet-5.5",
		"claude-haiku-5-5-20261001": "haiku-5.5", "claude-fable-5-1": "fable-5.1",
		"gpt-6.1-sol": "gpt-6.1-sol", "opus": "opus", "claude-opus-4-20250514": "opus-4",
	} {
		if got := hudModelDisplay(id); got != want {
			t.Errorf("%s: got %q, want %q", id, got, want)
		}
	}
}

func TestHUDClaudeTranscriptModel(t *testing.T) {
	home := t.TempDir()
	cwd := "/tmp/project_a.b 한"
	dir := filepath.Join(home, "projects", "-tmp-project-a-b--")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, content string, when time.Time) {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, when, when); err != nil {
			t.Fatal(err)
		}
	}
	writeHUDClaudeSession(t, home, 101, "new", cwd)
	writeHUDClaudeSession(t, home, 102, "old", cwd)
	now := time.Now()
	write("old.jsonl", "{\"model\":\"claude-haiku-5-5\"}\n", now.Add(-time.Hour))
	write("new.jsonl", "{\"model\":\"claude-sonnet-5-5\"}\n{\"message\":{\"model\":\"claude-opus-5-5\"}}\n{\"model\":\"claude-haiku", now)
	if got := hudClaudeTranscriptModel(home, 101); got != "claude-opus-5-5" {
		t.Fatalf("newest/last/truncated: %q", got)
	}
	if got := hudClaudeTranscriptModel(home, 102); got != "claude-haiku-5-5" {
		t.Fatalf("second session in same cwd: %q", got)
	}
	if got := hudClaudeTranscriptModel(home, 103); got != "" {
		t.Fatalf("missing session must not guess newest transcript: %q", got)
	}
	write("new.jsonl", "{\"model\":\"claude-too-old-1-0\"}\n"+strings.Repeat("x", 300*1024)+"\n{\"model\":\"claude-fable-5-1\"}\n", now)
	if got := hudClaudeTranscriptModel(home, 101); got != "claude-fable-5-1" {
		t.Fatalf("tail: %q", got)
	}
	write("new.jsonl", "{\"model\":\"claude-too-old-1-0\"}\n"+strings.Repeat("x", 300*1024), now)
	if got := hudClaudeTranscriptModel(home, 101); got != "" {
		t.Fatalf("must not read before tail: %q", got)
	}
	if got := hudClaudeTranscriptModel(home, 104); got != "" {
		t.Fatalf("missing: %q", got)
	}
	if got := hudClaudeTranscriptModel(home, 0); got != "" {
		t.Fatalf("empty cwd: %q", got)
	}
}

func TestHUDClaudeVersionedExecutableResolve(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home := t.TempDir()
	dir := filepath.Join(home, "projects", "-fixture")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	transcript := `{"type":"assistant","message":{"model":"claude-fable-5-1"},"perTurnEffort":"medium"}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(transcript), 0600); err != nil {
		t.Fatal(err)
	}
	writeHUDClaudeSession(t, home, 101, "session", "/fixture")
	bin := t.TempDir()
	ps := `#!/bin/sh
if [ "$1" = "-A" ]; then
  printf '%s\n' '100 1 /bin/zsh' '101 100 /fixture/.local/share/claude/versions/2.1.319'
else
  printf '%s\n' "2.1.319 CLAUDE_CONFIG_DIR=$FIXTURE_HOME"
fi
`
	if err := os.WriteFile(filepath.Join(bin, "ps"), []byte(ps), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	t.Setenv("FIXTURE_HOME", home)
	for _, program := range []string{"claude-code", "/fixture/.local/share/claude/versions/2.1.319", "/fixture/.local/share/claude/versions/2.1.319/native"} {
		t.Run(program, func(t *testing.T) {
			out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: program, pid: 100, detailLoaded: true}}}
			hudResolveClaudeModelsWithin(context.Background(), &out, 10*time.Second)
			if got := out.Terminals[0]; got.Model != "fable-5.1" || got.Effort != "medium" {
				t.Fatalf("terminal: %+v, want fable-5.1 medium", got)
			}
		})
	}
}

func TestHUDClaudeLiveOverride(t *testing.T) {
	// Race-enabled suites can delay fixture subprocess startup under load.
	// Keep the production deadline separate from this source-precedence test.
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home := t.TempDir()
	dir := filepath.Join(home, "projects", "-fixture")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte("{\"message\":{\"model\":\"claude-opus-5-5\"}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	writeHUDClaudeSession(t, home, 101, "session", "/fixture")
	bin := t.TempDir()
	scripts := map[string]string{
		"hc": "#!/bin/sh\nprintf '%s\\n' '{\"pid\":100,\"cwd\":\"/fixture\"}'\n",
		"ps": "#!/bin/sh\nif [ \"$1\" = \"-A\" ]; then\nprintf '%s\\n' '100 1 zsh' '101 100 claude'\nelse\nprintf '%s\\n' \"claude CLAUDE_CONFIG_DIR=$FIXTURE_HOME OTHER=value\"\nfi\n",
	}
	for name, script := range scripts {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	t.Setenv("FIXTURE_HOME", home)
	out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: "claude-code", Model: "sonnet"}}, Runs: []HUDRun{{Workers: []HUDWorker{{Terminal: "t1", Model: "opus", Effort: "high"}, {Terminal: "t2", Model: "catalog-fallback"}}}}}
	hudResolveClaudeModelsWithin(context.Background(), &out, 10*time.Second)
	if got := out.Terminals[0].Model; got != "opus-5.5" {
		t.Fatalf("terminal: %q", got)
	}
	if got := out.Runs[0].Workers[0]; got.Model != "opus-5.5" || got.Effort != "high" {
		t.Fatalf("worker: %+v", got)
	}
	if got := out.Runs[0].Workers[1].Model; got != "catalog-fallback" {
		t.Fatalf("other worker: %q", got)
	}
	hudApplyClaudeModel(&out, "t1", "")
	if out.Runs[0].Workers[0].Model != "opus-5.5" {
		t.Fatal("empty model replaced fallback")
	}

	// Only the first twelve Claude terminals are inspected.
	bounded := HUDPanes{}
	for i := 0; i < 13; i++ {
		bounded.Terminals = append(bounded.Terminals, HUDTerminal{Address: fmt.Sprintf("t%d", i), Program: "claude", Model: "sonnet"})
	}
	hudResolveClaudeModelsWithin(context.Background(), &bounded, 10*time.Second)
	for i, terminal := range bounded.Terminals {
		want := "opus-5.5"
		if i == 12 {
			want = "sonnet"
		}
		if terminal.Model != want {
			t.Fatalf("terminal %d: %q, want %q", i, terminal.Model, want)
		}
	}
	// Missing transcript keeps both argv and catalog values.
	t.Setenv("FIXTURE_HOME", t.TempDir())
	out.Terminals[0].Model = "sonnet"
	out.Runs[0].Workers[0].Model = "opus"
	hudResolveClaudeModelsWithin(context.Background(), &out, 10*time.Second)
	if out.Terminals[0].Model != "sonnet" || out.Runs[0].Workers[0].Model != "opus" {
		t.Fatal("missing transcript replaced fallback")
	}
}

func TestHUDClaudeResolutionDeadline(t *testing.T) {
	bin := t.TempDir()
	for name, script := range map[string]string{
		"ps": "#!/bin/sh\nprintf '%s\\n' '100 1 claude'\n",
		"hc": "#!/bin/sh\nexec /bin/sleep 10\n",
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: "claude", Model: "opus"}}}
	start := time.Now()
	hudResolveClaudeModels(context.Background(), &out)
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("deadline exceeded: %v", elapsed)
	}
	if out.Terminals[0].Model != "opus" {
		t.Fatal("deadline replaced fallback")
	}
}

func writeHUDClaudeSession(t *testing.T, home string, pid int, id, cwd string) {
	t.Helper()
	dir := filepath.Join(home, "sessions")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"pid": pid, "sessionId": id, "cwd": cwd})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d.json", pid)), raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestHUDClaudeTranscriptEffort(t *testing.T) {
	home := t.TempDir()
	cwd := "/tmp/effort"
	dir := filepath.Join(home, "projects", "-tmp-effort")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	writeHUDClaudeSession(t, home, 201, "s", cwd)
	lines := "{\"effort\":\"medium\"}\n{\"message\":{\"model\":\"claude-opus-5-5\"}}\n{\"perTurnEffort\":\"high\",\"effort\":\"high\"}\n{\"type\":\"user\"}\n"
	if err := os.WriteFile(filepath.Join(dir, "s.jsonl"), []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}
	model, effort := hudClaudeTranscript(home, 201)
	if model != "claude-opus-5-5" || effort != "high" {
		t.Fatalf("got %q %q, want claude-opus-5-5 high", model, effort)
	}
	out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1"}}}
	hudApplyClaudeEffort(&out, "t1", "high")
	if out.Terminals[0].Effort != "high" {
		t.Fatalf("terminal effort %q", out.Terminals[0].Effort)
	}
}

func TestHUDClaudeTranscriptPersistentCache(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	writeHUDClaudeSession(t, home, 301, "cached", "/fixture")
	dir := filepath.Join(home, "projects", "-fixture")
	os.MkdirAll(dir, 0700)
	path := filepath.Join(dir, "cached.jsonl")
	original := []byte("{\"model\":\"claude-opus-5-5\",\"effort\":\"high\"}\n")
	os.WriteFile(path, original, 0600)
	info, _ := os.Stat(path)
	model, effort := hudClaudeTranscript(home, 301)
	if model != "claude-opus-5-5" || effort != "high" {
		t.Fatalf("cold: %s %s", model, effort)
	}
	// Same identity, timestamp and size must use the persisted result, not reread.
	os.WriteFile(path, []byte(strings.Repeat("x", len(original))), 0600)
	os.Chtimes(path, info.ModTime(), info.ModTime())
	model, effort = hudClaudeTranscript(home, 301)
	if model != "claude-opus-5-5" || effort != "high" {
		t.Fatalf("warm: %s %s", model, effort)
	}
	os.WriteFile(path, []byte("{\"model\":\"claude-sonnet-5-5\",\"effort\":\"low\"}\n"), 0600)
	model, effort = hudClaudeTranscript(home, 301)
	if model != "claude-sonnet-5-5" || effort != "low" {
		t.Fatalf("invalidation: %s %s", model, effort)
	}
	raw, err := os.ReadFile(hudClaudeCachePath())
	if err != nil || !json.Valid(raw) {
		t.Fatalf("persistent cache: %s %v", raw, err)
	}
}

func TestHUDClaudeTranscriptCommands(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home := t.TempDir()
	writeHUDClaudeSession(t, home, 401, "commands", "/fixture")
	dir := filepath.Join(home, "projects", "-fixture")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "commands.jsonl")
	assistant := `{"type":"assistant","message":{"model":"claude-opus-5"},"perTurnEffort":"medium"}` + "\n"
	cases := []struct{ name, lines, model, effort string }{
		{"new model", assistant + `{"type":"user","message":{"content":"<local-command-stdout>Set model to ` + "`Opus 5.5`" + ` and saved as your default for new sessions</local-command-stdout>"}}` + "\n", "opus-5.5", "medium"},
		{"older command", `{"type":"user","message":{"content":"<local-command-stdout>Set model to Sonnet 5.5</local-command-stdout>"}}` + "\n" + assistant, "claude-opus-5", "medium"},
		{"array and effort", assistant + `{"type":"user","message":{"content":[{"type":"text","text":"<local-command-stdout>Set model to Fable 5.1</local-command-stdout>"},{"type":"text","text":"<local-command-stdout>SET EFFORT LEVEL TO ` + "`XHIGH`" + `</local-command-stdout>"}]}}` + "\n", "fable-5.1", "xhigh"},
		{"default and effort", assistant + `{"type":"user","message":{"content":"<local-command-stdout>Set model to Default</local-command-stdout>"}}` + "\n" + `{"type":"user","message":{"content":"<local-command-stdout>Set effort to max</local-command-stdout>"}}` + "\n", "default", "max"},
		{"newer effort", `{"type":"user","message":{"content":"<local-command-stdout>Set effort to low</local-command-stdout>"}}` + "\n" + assistant, "claude-opus-5", "medium"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.lines), 0600); err != nil {
				t.Fatal(err)
			}
			model, effort := hudClaudeTranscript(home, 401)
			if model != tc.model || effort != tc.effort {
				t.Fatalf("got %q %q, want %q %q", model, effort, tc.model, tc.effort)
			}
			model, effort = hudClaudeTranscript(home, 401)
			if model != tc.model || effort != tc.effort {
				t.Fatalf("cached got %q %q, want %q %q", model, effort, tc.model, tc.effort)
			}
		})
	}
}

func TestHUDClaudeIdleSwitchAndTailRetention(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home := t.TempDir()
	writeHUDClaudeSession(t, home, 501, "idle", "/fixture")
	dir := filepath.Join(home, "projects", "-fixture")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "idle.jsonl")
	original := `{"type":"assistant","message":{"model":"claude-sonnet-5-5"},"perTurnEffort":"medium"}` + "\n"
	write := func(content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(wantModel, wantEffort string) {
		t.Helper()
		for i := 0; i < 2; i++ {
			m, e := hudClaudeTranscript(home, 501)
			if m != wantModel || e != wantEffort {
				t.Fatalf("read %d: %q %q, want %q %q", i, m, e, wantModel, wantEffort)
			}
		}
	}
	write(original)
	check("claude-sonnet-5-5", "medium")
	switched := original + `{"type":"user","message":{"content":"<local-command-stdout>Set model to Opus 5.5 with high effort</local-command-stdout>"}}` + "\n"
	write(switched)
	check("opus-5.5", "high")
	// No assistant turn is required; a newer effort command invalidates the cache.
	switched += strings.Repeat("x", 300*1024) + "\n" + `{"type":"user","message":{"content":"<local-command-stdout>Set effort to max</local-command-stdout>"}}` + "\n"
	write(switched)
	check("opus-5.5", "max")
	// Truncation must not retain metadata from the old transcript.
	write("{bad}\n")
	check("", "")
}

func TestHUDClaudeBeforeFirstTurn(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	for _, tc := range []struct {
		name, user, project, local, session, env, argvModel, argvEffort, model, effort string
	}{
		{name: "no evidence"},
		{name: "user default alias", user: `{"model":"opus"}`, model: "opus"},
		{name: "user exact default", user: `{"model":"claude-opus-5-5","effortLevel":"high"}`, model: "claude-opus-5-5", effort: "high"},
		{name: "project wins", user: `{"model":"opus","effortLevel":"low"}`, project: `{"model":"claude-sonnet-5-5","effortLevel":"medium"}`, model: "claude-sonnet-5-5", effort: "medium"},
		{name: "local wins per field", project: `{"model":"sonnet","effortLevel":"medium"}`, local: `{"model":"haiku"}`, model: "haiku", effort: "medium"},
		{name: "malformed local ignored", project: `{"model":"sonnet"}`, local: `{"model":`, model: "sonnet"},
		{name: "wrong types ignored", user: `{"model":"opus"}`, project: `{"model":42}`, model: "opus"},
		{name: "anthropic env", user: `{"model":"opus"}`, env: "claude ANTHROPIC_MODEL=claude-haiku-5-5", model: "claude-haiku-5-5"},
		{name: "claude env", env: "claude ANTHROPIC_MODEL=haiku CLAUDE_MODEL=sonnet OTHER=value", model: "haiku"},
		{name: "argv wins defaults", local: `{"model":"haiku","effortLevel":"low"}`, env: "CLAUDE_MODEL=opus", argvModel: "sonnet", argvEffort: "max"},
		{name: "argv wins session metadata", session: `{"pid":901,"model":"claude-opus-5-5","effortLevel":"high"}`, env: "CLAUDE_MODEL=haiku", argvModel: "sonnet", argvEffort: "low"},
		{name: "argv wins session effort", session: `{"pid":901,"effort":"high"}`, argvEffort: "low"},
		{name: "session effort", session: `{"pid":901,"model":"sonnet","effort":"medium"}`, model: "sonnet", effort: "medium"},
		{name: "session pid mismatch", session: `{"pid":902,"model":"haiku","effort":"max"}`, user: `{"model":"opus"}`, model: "opus"},
		{name: "malformed session", session: `{"pid":901,`, user: `{"model":"opus"}`, model: "opus"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home, cwd := t.TempDir(), t.TempDir()
			for path, raw := range map[string]string{
				filepath.Join(home, "settings.json"):                 tc.user,
				filepath.Join(cwd, ".claude", "settings.json"):       tc.project,
				filepath.Join(cwd, ".claude", "settings.local.json"): tc.local,
				filepath.Join(home, "sessions", "901.json"):          tc.session,
			} {
				if raw != "" {
					if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			model, effort := hudClaudeResolve(home, 901, cwd, tc.env, tc.argvModel, tc.argvEffort)
			if model != tc.model || effort != tc.effort {
				t.Fatalf("got %q %q, want %q %q", model, effort, tc.model, tc.effort)
			}
		})
	}
}

func TestHUDClaudeFallbackThenTranscript(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home, cwd := t.TempDir(), t.TempDir()
	writeHUDClaudeSession(t, home, 902, "new", cwd)
	settings := filepath.Join(cwd, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(settings), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settings, []byte(`{"model":"claude-opus-5-5","effortLevel":"high"}`), 0600); err != nil {
		t.Fatal(err)
	}
	// The session cwd wins over a terminal's stale shell cwd.
	model, effort := hudClaudeResolve(home, 902, t.TempDir(), "", "", "")
	if hudModelDisplay(model) != "opus-5.5" || effort != "high" {
		t.Fatalf("before first turn: %q %q", model, effort)
	}
	path := filepath.Join(home, "projects", hudClaudeProjectChar.ReplaceAllString(cwd, "-"), "new.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"type":"assistant","message":{"model":"claude-sonnet-5-5"},"perTurnEffort":"medium"}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		model, effort = hudClaudeResolve(home, 902, cwd, "", "opus", "max")
		if model != "claude-sonnet-5-5" || effort != "medium" {
			t.Fatalf("after first turn (read %d): %q %q", i, model, effort)
		}
	}
}

func TestHUDClaudeMetadataBounds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "metadata.json")
	var value hudClaudeSession
	if hudClaudeReadMetadata(filepath.Dir(path), &value) {
		t.Fatal("directory accepted")
	}
	if err := os.WriteFile(path, []byte(`{"model":"opus","extra":"`+strings.Repeat("x", 64*1024)+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if hudClaudeReadMetadata(path, &value) {
		t.Fatal("oversized metadata accepted")
	}
}

func TestHUDClaudeResolverFallbackIntegration(t *testing.T) {
	resetHUDCatalog(t)
	relaxHUDClaudeBudgets(t)
	home, cwd, bin := t.TempDir(), t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	home = filepath.Join(home, ".claude")
	if err := os.MkdirAll(home, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	if err := os.WriteFile(filepath.Join(bin, "orch"), []byte("#!/bin/sh\nprintf '%s\\n' '[{\"key\":\"claude-high-m\",\"model\":\"claude-opus-5-5\"}]'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FIXTURE_HOME", home)
	if err := os.WriteFile(filepath.Join(home, "settings.json"), []byte(`{"model":"opus","effortLevel":"high"}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, script, want string }{
		{"process environment", "#!/bin/sh\nif [ \"$1\" = \"-A\" ]; then\nprintf '%s\\n' '100 1 zsh' '101 100 claude'\nelse\nprintf '%s\\n' \"claude CLAUDE_CONFIG_DIR=$FIXTURE_HOME CLAUDE_MODEL=claude-sonnet-5-5\"\nfi\n", "sonnet-5.5"},
		{"environment unreadable", "#!/bin/sh\nif [ \"$1\" = \"-A\" ]; then\nprintf '%s\\n' '100 1 zsh' '101 100 claude'\nelse\nexit 1\nfi\n", "opus-5.5"},
		{"process listing unavailable", "#!/bin/sh\nexit 1\n", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(bin, "ps"), []byte(tc.script), 0700); err != nil {
				t.Fatal(err)
			}
			out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: "claude-code", Cwd: cwd, pid: 100, detailLoaded: true}}, Runs: []HUDRun{{Workers: []HUDWorker{{Terminal: "t1", Model: "catalog", Effort: "medium"}}}}}
			hudResolveClaudeModels(context.Background(), &out)
			if got := out.Terminals[0]; got.Model != tc.want || (tc.want != "" && got.Effort != "high") || (tc.want == "" && got.Effort != "") {
				t.Fatalf("terminal: %+v", got)
			}
			if got := out.Runs[0].Workers[0]; got.Model != "catalog" || got.Effort != "medium" {
				t.Fatalf("worker: %+v", got)
			}
		})
	}
}

func TestHUDClaudeCatalogAliases(t *testing.T) {
	resetHUDCatalog(t)
	relaxHUDClaudeBudgets(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	script := `#!/bin/sh
printf '%s\n' '[{"key":"claude-high-m","model":"claude-opus-5-5","effort":"medium"},{"key":"claude-sonnet","model":"claude-sonnet-5-5"},{"key":"claude-haiku","model":"claude-haiku-4-5-20251001"},{"key":"claude-top-m","model":"claude-fable-5-2","effort":"medium"}]'
`
	if err := os.WriteFile(filepath.Join(bin, "orch"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	for alias, want := range map[string]string{"opus": "opus-5.5", "opusplan": "opus-5.5", "sonnet": "sonnet-5.5", "haiku": "haiku-4.5", "opus[1m]": "opus-5.5", "fable": "fable-5.2", "claude-fable": "fable-5.2", "fable[1m]": "fable-5.2", "unknown": "unknown", "claude-opus-4-6": "opus-4.6"} {
		if got := hudModelDisplay(hudClaudeCatalogModel(context.Background(), alias)); got != want {
			t.Fatalf("%s: got %s want %s", alias, got, want)
		}
	}
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, "settings.json"), []byte(`{"model":"opus","effortLevel":"high"}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ env, cli, want string }{{"", "", "high"}, {"CLAUDE_CODE_EFFORT_LEVEL=max", "", "max"}, {"CLAUDE_CODE_EFFORT_LEVEL=max", "low", "low"}} {
		model, effort := hudClaudeResolve(home, 901, "", tc.env, "", tc.cli)
		if effort == "" {
			effort = tc.cli
		}
		if got := hudModelDisplay(hudClaudeCatalogModel(context.Background(), model)) + "-" + effort; got != "opus-5.5-"+tc.want {
			t.Fatal(got)
		}
	}
	// No catalog within the retry window: aliases stay unresolved.
	hudCatalogCache, hudCatalogFailed = nil, hudCatalogNow()
	if got := hudClaudeCatalogModel(context.Background(), "opus"); got != "opus" {
		t.Fatal(got)
	}
}

func TestHUDClaudeSettingsModelSanitization(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"claude-opus-5-5", "claude-opus-5-5"},
		{"op\x00us\n\x1b", "opus"},
		{"opus[31m", ""}, {"bad model", ""}, {"模型", ""},
		{"a.Z_0:-", "a.Z_0:-"}, {strings.Repeat("a", 41), strings.Repeat("a", 40)},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			home := t.TempDir()
			raw, _ := json.Marshal(map[string]string{"model": tc.raw})
			if err := os.WriteFile(filepath.Join(home, "settings.json"), raw, 0600); err != nil {
				t.Fatal(err)
			}
			model, _ := hudClaudeResolve(home, 901, "", "", "", "")
			if model != tc.want {
				t.Fatalf("got %q want %q", model, tc.want)
			}
			if model, effort := hudClaudeResolve(home, 0, "", "ANTHROPIC_MODEL=opus", "", ""); model != "" || effort != "" {
				t.Fatal("pid zero used fallback")
			}
		})
	}
}

func TestHUDClaudeFallbackRequiresDetailAndProcess(t *testing.T) {
	home, bin := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	t.Setenv("PATH", bin)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte(`{"model":"opus"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "hc"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, processes string
		pid             int
		loaded          bool
	}{
		{"detail failed", "100 1 claude", 0, false},
		{"no pid", "100 1 claude", 0, true},
		{"other provider", "100 1 codex", 100, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			script := "#!/bin/sh\nprintf '%s\\n' '" + tc.processes + "'\n"
			if err := os.WriteFile(filepath.Join(bin, "ps"), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: "claude", pid: tc.pid, detailLoaded: tc.loaded}}, Runs: []HUDRun{{Workers: []HUDWorker{{Terminal: "t1", Model: "catalog"}}}}}
			hudResolveClaudeModels(context.Background(), &out)
			if out.Terminals[0].Model != "" || out.Runs[0].Workers[0].Model != "catalog" {
				t.Fatalf("unexpected fallback: %+v", out)
			}
		})
	}
}

func TestHUDClaudeBanner(t *testing.T) {
	for _, tc := range []struct{ screen, model, effort string }{
		{"Claude Code v2\n  Opus 5.5 with high effort · Claude Ultra\n", "opus-5.5", "high"},
		{"Claude Code\nHaiku 5.5 · Claude Ultra", "haiku-5.5", ""},
		{"Claude Code\nSONNET 5 with XHIGH effort", "sonnet-5", "xhigh"},
		{"Claude Code v2\n  Fable 5.2 with medium effort · Claude Ultra\n", "fable-5.2", "medium"},
		{"Claude Code\nFable 5.2 with high effort", "fable-5.2", "high"},
		{"Welcome to Claude Code", "", ""},
		{"Sonnet 4 with low effort", "", ""},
		{"Claude Code\nline\nline\nline\nSonnet 4 with low effort", "", ""},
		{"Claude Code\nline\nline\nSonnet 4 with low effort", "sonnet-4", "low"},
		{strings.Repeat("line\n", 15) + "Opus 5.5 with high effort", "", ""},
		{strings.Repeat("line\n", 13) + "Claude Code\nOpus 5.5 with max effort", "opus-5.5", "max"},
	} {
		if m, e := hudClaudeBanner(tc.screen); m != tc.model || e != tc.effort {
			t.Errorf("%q: got %q/%q, want %q/%q", tc.screen, m, e, tc.model, tc.effort)
		}
	}
}

func TestHUDClaudeStartupBannerFallback(t *testing.T) {
	// Shell-script fakes can exceed the production deadlines on a loaded machine;
	// this test checks resolution, not deadlines, so widen both.
	oldChild := hudClaudeBannerChildTimeout
	hudClaudeBannerChildTimeout = 10 * time.Second
	defer func() { hudClaudeBannerChildTimeout = oldChild }()
	for _, mode := range []string{"head", "argv", "worker", "env-worker", "transcript", "absent", "no-effort", "sonnet-no-effort", "get-failed"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("XDG_CACHE_HOME", t.TempDir())
			home, bin := t.TempDir(), t.TempDir()
			if err := os.WriteFile(filepath.Join(home, "settings.json"), []byte(`{"model":"sonnet-5.5","effortLevel":"low"}`), 0600); err != nil {
				t.Fatal(err)
			}
			count := filepath.Join(t.TempDir(), "reads")
			screen := "Claude Code\nOpus 5.5 with high effort · Claude Ultra"
			if mode == "absent" {
				screen = "Welcome"
			}
			if mode == "no-effort" {
				screen = "Claude Code\nHaiku 5.5 · Claude Ultra"
			}
			if mode == "sonnet-no-effort" {
				screen = "Claude Code\nSonnet 4 · Claude Ultra"
			}
			scripts := map[string]string{
				"hc": "#!/bin/sh\nif [ \"$1\" = read ]; then\n echo read >> \"$READ_COUNT\"\n printf '%s\\n' \"$SCREEN\"\nelse\n if [ \"$MODE\" = get-failed ]; then exit 1; fi\n printf '%s\\n' '{\"pid\":100,\"cwd\":\"/fixture\"}'\nfi\n",
				"ps": "#!/bin/sh\nif [ \"$1\" = -A ]; then\n printf '%s\\n' '100 1 zsh' '101 100 claude'\nelse\n printf '%s\\n' \"claude CLAUDE_CONFIG_DIR=$FIXTURE_HOME $WORKER_ENV\"\nfi\n",
			}
			for name, script := range scripts {
				if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0700); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", bin)
			t.Setenv("FIXTURE_HOME", home)
			t.Setenv("READ_COUNT", count)
			t.Setenv("SCREEN", screen)
			t.Setenv("MODE", mode)
			t.Setenv("WORKER_ENV", "")
			if mode == "env-worker" {
				t.Setenv("WORKER_ENV", "ORCH_ROLE=worker")
			}
			if mode == "transcript" {
				writeHUDClaudeSession(t, home, 101, "session", "/fixture")
				dir := filepath.Join(home, "projects", "-fixture")
				if err := os.MkdirAll(dir, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte("{\"message\":{\"model\":\"claude-sonnet-5-5\"},\"effort\":\"max\"}\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			for refresh := 0; refresh < 2; refresh++ {
				out := HUDPanes{Terminals: []HUDTerminal{{Address: "t1", Program: "claude"}}}
				if mode == "argv" {
					out.Terminals[0].Model, out.Terminals[0].Effort = "haiku-5.5", "medium"
				}
				if mode == "worker" {
					out.Runs = []HUDRun{{Workers: []HUDWorker{{Terminal: "t1", Model: "catalog", Effort: "max"}}}}
				}
				hudResolveClaudeModelsWithin(context.Background(), &out, 20*time.Second)
				wantModel, wantEffort := "opus-5.5", "high"
				switch mode {
				case "argv":
					wantModel, wantEffort = "haiku-5.5", "medium"
				case "worker", "env-worker", "absent":
					wantModel, wantEffort = "sonnet-5.5", "low"
				case "transcript":
					wantModel, wantEffort = "sonnet-5.5", "max"
				case "no-effort":
					wantModel, wantEffort = "haiku-5.5", ""
				case "sonnet-no-effort":
					wantModel, wantEffort = "sonnet-4", "low"
				case "get-failed":
					wantModel, wantEffort = "", ""
				}
				if got := out.Terminals[0]; got.Model != wantModel || got.Effort != wantEffort {
					t.Fatalf("refresh %d: got %+v, want %s/%s", refresh, got, wantModel, wantEffort)
				}
				if mode == "worker" && out.Runs[0].Workers[0].Model != "catalog" {
					t.Fatal("worker catalog changed")
				}
			}
			raw, _ := os.ReadFile(count)
			expected := 1
			if mode == "argv" || mode == "worker" || mode == "env-worker" || mode == "transcript" || mode == "get-failed" {
				expected = 0
			}
			if got := strings.Count(string(raw), "read\n"); got != expected {
				t.Fatalf("screen read %d times, want %d", got, expected)
			}
		})
	}
}

func TestHUDClaudeScreenBufferBounded(t *testing.T) {
	var screen hudClaudeScreenBuffer
	raw := strings.Repeat("x", 128*1024)
	n, err := screen.Write([]byte(raw))
	if err != nil || n != len(raw) || screen.buffer.Len() != 64*1024 {
		t.Fatalf("write=%d, err=%v, retained=%d", n, err, screen.buffer.Len())
	}
	if n, err := screen.Write([]byte("discard")); n != 7 || err != nil || screen.buffer.Len() != 64*1024 {
		t.Fatal("full buffer did not discard subsequent output")
	}
}

func TestHUDClaudeBannerDeadlineAndCache(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	bin := t.TempDir()
	count := filepath.Join(t.TempDir(), "reads")
	t.Setenv("READ_COUNT", count)
	if err := os.WriteFile(filepath.Join(bin, "hc"), []byte("#!/bin/sh\necho read >> \"$READ_COUNT\"\nexec /bin/sleep 10\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	// A banner must not wait for the transcript cache, even while hc stalls.
	hudClaudeCacheMu.Lock()
	defer hudClaudeCacheMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	start := time.Now()
	if model, effort := hudClaudeStartupBanner(ctx, 987, "t1"); model != "" || effort != "" {
		t.Fatalf("unexpected banner: %q/%q", model, effort)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("banner extended caller deadline: %v", elapsed)
	}
	// Failed reads must stay off disk and be throttled until the retry time.
	cached, err := os.ReadFile(hudClaudeCachePath() + ".banner")
	if !os.IsNotExist(err) {
		t.Fatalf("negative cache persisted: %q, error: %v", cached, err)
	}
	before, _ := os.ReadFile(count)
	hudClaudeStartupBanner(context.Background(), 987, "t1")
	after, _ := os.ReadFile(count)
	if string(before) != string(after) {
		t.Fatalf("cached banner retried hc: before %q, after %q", before, after)
	}
}

func TestHUDClaudeBannerRetry(t *testing.T) {
	for _, first := range []string{"empty", "failure"} {
		t.Run(first, func(t *testing.T) {
			// This tests retry state, not the child-process deadline.
			timeout := hudClaudeBannerChildTimeout
			hudClaudeBannerChildTimeout = 2 * time.Second
			t.Cleanup(func() { hudClaudeBannerChildTimeout = timeout })
			t.Setenv("HOME", t.TempDir())
			t.Setenv("XDG_CACHE_HOME", t.TempDir())
			bin := t.TempDir()
			t.Setenv("PATH", bin)
			marker := filepath.Join(t.TempDir(), "read")
			t.Setenv("BANNER_MARKER", marker)
			t.Setenv("FIRST_READ", first)
			script := "#!/bin/sh\nif [ \"$1\" = --warmup ]; then exit 0; fi\nif [ ! -f \"$BANNER_MARKER\" ]; then\n : > \"$BANNER_MARKER\"\n if [ \"$FIRST_READ\" = failure ]; then exit 1; fi\n exit 0\nfi\nprintf 'Claude Code\\nSonnet 4 with low effort\\n'\n"
			if err := os.WriteFile(filepath.Join(bin, "hc"), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			// Exclude macOS cold-launch latency without consuming the first read.
			if err := exec.Command(filepath.Join(bin, "hc"), "--warmup").Run(); err != nil {
				t.Fatal(err)
			}
			if m, e := hudClaudeStartupBanner(context.Background(), 123, "retry"); m != "" || e != "" {
				t.Fatalf("first read: %q/%q", m, e)
			}
			if _, err := os.Stat(hudClaudeCachePath() + ".banner"); !os.IsNotExist(err) {
				t.Fatalf("negative result persisted: %v", err)
			}
			key := hudClaudeCachePath() + ".banner:banner:123:retry"
			hudClaudeBannerCacheMu.Lock()
			retry := hudClaudeBannerRetryAfter[key]
			hudClaudeBannerCacheMu.Unlock()
			if remaining := time.Until(retry); remaining < 14*time.Second || remaining > 15*time.Second {
				t.Fatalf("retry delay: %v", remaining)
			}
			if m, _ := hudClaudeStartupBanner(context.Background(), 123, "retry"); m != "" {
				t.Fatal("retried before retry time")
			}
			hudClaudeBannerCacheMu.Lock()
			hudClaudeBannerRetryAfter[key] = time.Now().Add(-time.Second)
			hudClaudeBannerCacheMu.Unlock()
			if m, e := hudClaudeStartupBanner(context.Background(), 123, "retry"); m != "sonnet-4" || e != "low" {
				t.Fatalf("second read: %q/%q", m, e)
			}
		})
	}
}

func TestHUDClaudeBannerParentDeadline(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	bin := t.TempDir()
	marker := filepath.Join(t.TempDir(), "read")
	t.Setenv("PATH", bin)
	t.Setenv("BANNER_MARKER", marker)
	script := "#!/bin/sh\nif [ \"$1\" = --warmup ]; then exit 0; fi\n: > \"$BANNER_MARKER\"\nprintf 'Claude Code\\nOpus 5.5 with high effort\\n'\n"
	if err := os.WriteFile(filepath.Join(bin, "hc"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	// Warm up without creating the marker checked by the deadline assertion.
	if err := exec.Command(filepath.Join(bin, "hc"), "--warmup").Run(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel()
	if m, _ := hudClaudeStartupBanner(ctx, 456, "deadline"); m != "" {
		t.Fatal("read despite insufficient parent deadline")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("hc called despite insufficient budget: %v", err)
	}
	// A healthy poll must not depend on the machine's process-launch speed.
	timeout := hudClaudeBannerChildTimeout
	hudClaudeBannerChildTimeout = 2 * time.Second
	t.Cleanup(func() { hudClaudeBannerChildTimeout = timeout })
	if m, e := hudClaudeStartupBanner(context.Background(), 456, "deadline"); m != "opus-5.5" || e != "high" {
		t.Fatalf("healthy poll: %q/%q", m, e)
	}
}

// relaxHUDClaudeBudgets widens the catalog and resolve budgets under parallel test load.
func relaxHUDClaudeBudgets(t *testing.T) {
	t.Helper()
	oldCatalog, oldResolve := hudCatalogTimeout, hudClaudeResolveBudget
	hudCatalogTimeout, hudClaudeResolveBudget = time.Minute, time.Minute
	t.Cleanup(func() { hudCatalogTimeout, hudClaudeResolveBudget = oldCatalog, oldResolve })
}
