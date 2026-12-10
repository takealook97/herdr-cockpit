package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHUDPanesMarksUnknownLabelsWhenDetailFails(t *testing.T) {
	resetHUDCatalog(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("ORCH_HOME", "")
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	script := `#!/bin/sh
if [ "$1" = ls ]; then
 printf '%s\n' '{"terminals":[{"address":"t1","program":"codex"},{"address":"t2","program":"codex"}]}'
elif [ "$2" = t1 ]; then
 exit 1
else
 printf '%s\n' '{"argv":["codex"],"labels":{"orch.worker":"w"}}'
fi
`
	if err := os.WriteFile(filepath.Join(bin, "hc"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	out := hudPanes(context.Background())
	if len(out.Terminals) != 2 {
		t.Fatalf("panes: %+v", out)
	}
	byAddr := map[string]HUDTerminal{}
	for _, term := range out.Terminals {
		byAddr[term.Address] = term
	}
	if !byAddr["t1"].LabelsUnknown || byAddr["t2"].LabelsUnknown {
		t.Fatalf("labels_unknown: %+v", out.Terminals)
	}
	raw, _ := json.Marshal(byAddr["t2"])
	if strings.Contains(string(raw), "labels_unknown") {
		t.Fatalf("omitempty: %s", raw)
	}
}
