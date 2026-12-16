package main

import (
	"context"
	"strings"
	"testing"
)

func run(t *testing.T, code string, limits Limits, call toolCaller) ExecutionResult {
	t.Helper()
	if call == nil {
		call = func(_ context.Context, _, tool string, args map[string]interface{}, _ func(string)) (interface{}, error) {
			if tool == "fails" {
				return toolErrorValue{message: "nope"}, nil
			}
			return decodeToolResult(`{"echo": ` + mustJSON(args) + `, "id": 12345678901}`), nil
		}
	}
	return runSandbox(context.Background(), limits.WithDefaults(), code, map[string][]string{"studio": {"echo", "fails"}}, call, func(context.Context, float64) error { return nil })
}

func mustJSON(v interface{}) string {
	s, err := encodeJSON(v)
	if err != nil {
		panic(err)
	}
	return s
}

func TestCallsToolsWithKeywordArguments(t *testing.T) {
	r := run(t, "r = studio.echo(path=\"game.Workspace\", depth=2)\nprint(type(r[\"id\"]))\nresult = r", Limits{}, nil)
	if r.Errors != nil {
		t.Fatal(r.Errors.Message)
	}
	got := mustJSON(r.Result)
	if got != `{"echo":{"depth":2,"path":"game.Workspace"},"id":12345678901}` || strings.Join(r.Logs, "|") != "int" {
		t.Fatalf("got %s logs %v", got, r.Logs)
	}
}

func TestToolErrorsAreValues(t *testing.T) {
	r := run(t, "r = studio.fails()\nresult = hasattr(r, \"error\") and r.error", Limits{}, nil)
	if r.Errors != nil || r.Result != "nope" || r.FailedToolCalls != 1 {
		t.Fatalf("%+v", r)
	}
}

func TestStepLimitStopsLoops(t *testing.T) {
	r := run(t, "while True:\n  pass", Limits{MaxSteps: 10000}, nil)
	if r.Errors == nil || !strings.Contains(r.Errors.Message, "resource limit") {
		t.Fatalf("%+v", r)
	}
}

func TestTryExceptHint(t *testing.T) {
	r := run(t, "try:\n  x = 1\nexcept:\n  pass", Limits{}, nil)
	if r.Errors == nil || r.Errors.Kind != "syntax" || !strings.Contains(strings.Join(r.Errors.Hints, "\n"), "try/except") {
		t.Fatalf("%+v", r.Errors)
	}
}

func TestNoHostAccess(t *testing.T) {
	r := run(t, "load(\"os\", \"x\")", Limits{}, nil)
	if r.Errors == nil {
		t.Fatal("load should fail")
	}
	r = run(t, "result = [m for m in dir(studio)]", Limits{}, nil)
	if mustJSON(r.Result) != `["echo","fails"]` {
		t.Fatalf("%+v", r)
	}
}

func TestMemoryLimit(t *testing.T) {
	r := run(t, "x = \"a\" * 1000\nl = []\nfor i in range(100000):\n  l.append(x + str(i))", Limits{MaxMemoryBytes: 1 << 20}, nil)
	if r.Errors == nil || !strings.Contains(r.Errors.Message, "limit") {
		t.Fatalf("%+v", r)
	}
}
