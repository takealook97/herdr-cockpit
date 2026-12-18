package main

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

const linearPascalOnlyTools = `{"tools":[` +
	`{"name":"ListIssues","inputSchema":{"type":"object","properties":{"filter":{},"select":{},"skip":{},"view":{}}}},` +
	`{"name":"UpdateIssue","inputSchema":{"type":"object","properties":{"filter":{},"select":{}}}},` +
	`{"name":"CreateIssue","inputSchema":{"type":"object","properties":{"select":{}}}}]}`

func linearPascalMCP(t *testing.T) *fakeMCP {
	t.Helper()
	env := setupLinear(t)
	env.claude = linearClaudeCreds(map[string]map[string]any{"linear|a": linearMCPCred(time.Now().Add(time.Hour).UnixMilli())})
	mcp := newFakeMCP(t)
	mcp.stateTools = linearPascalOnlyTools
	return mcp
}

type linearToolCall struct {
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments"`
}

func linearToolCalls(t *testing.T, mcp *fakeMCP) []linearToolCall {
	t.Helper()
	out := []linearToolCall{}
	for _, c := range mcp.calls() {
		if c.Method != "tools/call" {
			continue
		}
		var call linearToolCall
		if err := json.Unmarshal(c.Params, &call); err != nil {
			t.Fatal(err)
		}
		out = append(out, call)
	}
	return out
}

func TestLinearMCPLegacyFallbackIssues(t *testing.T) {
	mcp := linearPascalMCP(t)
	code, stdout, stderr := linearRun(t, "issues")
	var out linearIssuesPayload
	if code != 0 || stderr != "" || json.Unmarshal([]byte(stdout), &out) != nil || out.Error != nil {
		t.Fatalf("exit %d stdout %q stderr %q", code, stdout, stderr)
	}
	if got := linearIdentifiers(out.Issues); !reflect.DeepEqual(got, []string{"FIX-12", "OPS2-7"}) {
		t.Fatalf("issues %v", got)
	}
	if out.OrgURL == nil || *out.OrgURL != "https://linear.app/fixture" {
		t.Fatalf("whoami not used: %s", stdout)
	}
	calls := linearToolCalls(t, mcp)
	names := []string{}
	for _, c := range calls {
		names = append(names, c.Name)
	}
	if !reflect.DeepEqual(names, []string{"whoami", "list_issues", "list_issues"}) {
		t.Fatalf("calls %v", names)
	}
	want := linearMCPListArgs(legacyTool(map[string]mcpTool{}, "list_issues"), "")
	wantJSON, _ := json.Marshal(want)
	gotJSON, _ := json.Marshal(calls[1].Arguments)
	if string(wantJSON) != string(gotJSON) || len(calls[1].Arguments) != 4 {
		t.Fatalf("page 1 args %s want %s", gotJSON, wantJSON)
	}
	if calls[2].Arguments["cursor"] != "cursor-page-2" || calls[2].Arguments["assignee"] != "me" {
		t.Fatalf("page 2 args %v", calls[2].Arguments)
	}
}

func TestLinearMCPLegacyFallbackIssueDetail(t *testing.T) {
	mcp := linearPascalMCP(t)
	mcp.issueResult = linearDetailMCPResult(`{"identifier":"FIX-12","title":"Issue","status":"In Progress","statusType":"started"}`)
	detail := linearDetailReply(t, "FIX-12", linearSourceClaudeMCP, "")
	if detail == nil || detail.Identifier != "FIX-12" {
		t.Fatalf("detail %+v", detail)
	}
	calls := linearToolCalls(t, mcp)
	if len(calls) != 1 || calls[0].Name != "get_issue" || !reflect.DeepEqual(calls[0].Arguments, map[string]any{"id": "FIX-12"}) {
		t.Fatalf("calls %+v", calls)
	}
}

func TestLinearMCPLegacyFallbackCompleteRestore(t *testing.T) {
	issue := func(status, kind string) string {
		return linearDetailMCPResult(`{"identifier":"FIX-12","title":"Issue","status":"` + status + `","statusType":"` + kind + `"}`)
	}
	for _, tc := range []struct {
		name  string
		args  []string
		state string
		want  []string
	}{
		{"complete", []string{"complete", "FIX-12"}, "completed", []string{"get_issue", "save_issue", "get_issue"}},
		{"restore", []string{"restore", "FIX-12", "In Progress"}, "In Progress", []string{"save_issue", "get_issue"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mcp := linearPascalMCP(t)
			mcp.issueResult = issue("In Progress", "started")
			mcp.savedIssueResult = issue("Done", "completed")
			if tc.state != "completed" {
				mcp.issueResult = issue("Done", "completed")
				mcp.savedIssueResult = issue("In Progress", "started")
			}
			mcp.saveResult = linearDetailMCPResult("Updated issue")
			linearStateCache(t)
			out := linearStateReply(t, tc.args, 0, linearSourceClaudeMCP, "")
			if out.Identifier == nil || *out.Identifier != "FIX-12" {
				t.Fatalf("state %+v", out)
			}
			calls := linearToolCalls(t, mcp)
			if len(calls) != len(tc.want) {
				t.Fatalf("calls %+v", calls)
			}
			for i, name := range tc.want {
				want := map[string]any{"id": "FIX-12"}
				if name == "save_issue" {
					want["state"] = tc.state
				}
				if calls[i].Name != name || !reflect.DeepEqual(calls[i].Arguments, want) {
					t.Fatalf("call %d %+v", i, calls[i])
				}
			}
		})
	}
}
