// Adapted from Bifrost (https://github.com/maximhq/bifrost), file
// core/mcp/codemode/starlark/sandbox.go at commit efd25b6, licensed under the
// Apache License 2.0 (see LICENSE-bifrost.txt). Changes: package name, build tag
// removed, Bifrost's schemas.MCPCodeModeLimits replaced by Limits, the tool
// caller reports a failed call as toolErrorValue, parse errors are reported
// as kind "syntax", positional arguments other than one dict are refused, and
// sleep(seconds) and gather([...]) builtins and studio.<tool>.defer(...) added
// (see gather.go).

package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"

	starlarkjson "github.com/canonical/starlark/lib/json"
	starlarkmath "github.com/canonical/starlark/lib/math"
	"github.com/canonical/starlark/starlark"
	"github.com/canonical/starlark/starlarkstruct"
	"github.com/canonical/starlark/syntax"
)

// Limits bounds one execution. A zero field uses its default (Bifrost's code_mode_limits).
type Limits struct {
	MaxSourceBytes  int `json:"max_source_bytes,omitempty"`
	MaxSteps        int `json:"max_steps,omitempty"`
	MaxMemoryBytes  int `json:"max_memory_bytes,omitempty"`
	MaxLogBytes     int `json:"max_log_bytes,omitempty"`
	MaxToolCalls    int `json:"max_tool_calls,omitempty"`
	MaxValueBytes   int `json:"max_value_bytes,omitempty"`
	MaxNestingDepth int `json:"max_nesting_depth,omitempty"`
}

const (
	DefaultMaxSourceBytes  = 64 << 10
	DefaultMaxSteps        = 1_000_000
	DefaultMaxMemoryBytes  = 64 << 20
	DefaultMaxLogBytes     = 64 << 10
	DefaultMaxToolCalls    = 250
	DefaultMaxValueBytes   = 1 << 20
	DefaultMaxNestingDepth = 64
	MaxNestingDepthCeiling = 1000
)

// WithDefaults returns a copy with every zero or negative field set to its default.
func (l Limits) WithDefaults() Limits {
	orDefault := func(value, fallback int) int {
		if value <= 0 {
			return fallback
		}
		return value
	}
	out := Limits{
		MaxSourceBytes:  orDefault(l.MaxSourceBytes, DefaultMaxSourceBytes),
		MaxSteps:        orDefault(l.MaxSteps, DefaultMaxSteps),
		MaxMemoryBytes:  orDefault(l.MaxMemoryBytes, DefaultMaxMemoryBytes),
		MaxLogBytes:     orDefault(l.MaxLogBytes, DefaultMaxLogBytes),
		MaxToolCalls:    orDefault(l.MaxToolCalls, DefaultMaxToolCalls),
		MaxValueBytes:   orDefault(l.MaxValueBytes, DefaultMaxValueBytes),
		MaxNestingDepth: orDefault(l.MaxNestingDepth, DefaultMaxNestingDepth),
	}
	if out.MaxNestingDepth > MaxNestingDepthCeiling {
		out.MaxNestingDepth = MaxNestingDepthCeiling
	}
	return out
}

// ExecutionResult is what one run hands back to the host.
type ExecutionResult struct {
	Result          interface{}     `json:"result"`
	HasResult       bool            `json:"hasResult"`
	Logs            []string        `json:"logs"`
	Errors          *ExecutionError `json:"errors,omitempty"`
	ServerKeys      []string        `json:"serverKeys"`
	FailedToolCalls int             `json:"failedToolCalls,omitempty"`
}

type ExecutionError struct {
	Kind    string   `json:"kind"` // "syntax" or "runtime"
	Message string   `json:"message"`
	Hints   []string `json:"hints"`
}

// toolCaller runs one nested tool call. It returns the decoded result, a
// toolErrorValue for a call that answered with an error, or an error for a
// call that could not finish (timeout, cancellation), which stops the run.
type toolCaller func(ctx context.Context, server, tool string, args map[string]interface{}, log func(string)) (interface{}, error)

// sleeper waits; an error stops the run.
type sleeper func(ctx context.Context, seconds float64) error

// sandboxLimitsKey holds an execution's resolved limits as a thread local, so
// conversions and tool-result checks deep in a call use the same budget.
const sandboxLimitsKey = "codemode.limits"

// sandboxModules are predeclared in every execution: json lets a script parse a result that
// arrives as a string, math covers arithmetic the builtins lack. Every function in both is
// declared CPU-, memory- and time-safe, so the thread's safety requirement admits them.
var sandboxModules = starlark.StringDict{
	"json": starlarkjson.Module,
	"math": starlarkmath.Module,
}

// sandboxLimits returns the limits of the execution running on thread, or the
// defaults for a thread that was not started by runSandbox.
func sandboxLimits(thread *starlark.Thread) Limits {
	if thread != nil {
		if limits, ok := thread.Local(sandboxLimitsKey).(Limits); ok {
			return limits
		}
	}
	return Limits{}.WithDefaults()
}

func sandboxFailure(message string) ExecutionResult {
	return ExecutionResult{Logs: []string{}, ServerKeys: []string{}, Errors: &ExecutionError{Kind: "runtime", Message: message, Hints: []string{}}}
}

func newSandboxThread(ctx context.Context, limits Limits) *starlark.Thread {
	thread := &starlark.Thread{Name: "codemode"}
	thread.SetParentContext(ctx)
	thread.SetLocal(sandboxLimitsKey, limits)
	thread.SetMaxSteps(int64(limits.MaxSteps))
	thread.SetMaxAllocs(int64(limits.MaxMemoryBytes))
	thread.RequireSafety(starlark.CPUSafe | starlark.MemSafe | starlark.TimeSafe)
	return thread
}

// runSandbox evaluates code under limits, which must already have defaults applied.
// Interpreter operations and conversions at tool boundaries share a budget. This is
// cooperative accounting inside the WebAssembly instance, which is itself isolated
// from the host: the script reaches nothing but the bound tools, sleep and print.
func runSandbox(ctx context.Context, limits Limits, code string, bindings map[string][]string, call toolCaller, sleep sleeper) ExecutionResult {
	if len(code) > limits.MaxSourceBytes {
		return sandboxFailure("code exceeds source limit")
	}
	if err := ctx.Err(); err != nil {
		return sandboxFailure("code mode execution cancelled: " + err.Error())
	}
	thread := newSandboxThread(ctx, limits)
	defer thread.Cancel("execution completed")
	logs := []string{}
	logBytes := 0
	appendLog := func(line string) {
		// Charge newlines too: empty print calls must consume the budget.
		if len(line) >= limits.MaxLogBytes-logBytes {
			thread.Cancel("code mode log limit exceeded")
			return
		}
		if err := thread.AddAllocs(starlark.SafeInt(len(line) + 32)); err != nil {
			return
		}
		logBytes += len(line) + 1
		logs = append(logs, line)
	}
	thread.Print = func(_ *starlark.Thread, line string) { appendLog(line) }
	// Tool diagnostics are best effort: a line that no longer fits is dropped,
	// once noted, instead of cancelling an execution whose tools already ran.
	toolLogOmitted := false
	appendToolLog := func(line string) {
		if len(line) < limits.MaxLogBytes-logBytes {
			appendLog(line)
			return
		}
		const marker = "[TOOL] further tool logs omitted"
		if !toolLogOmitted && len(marker) < limits.MaxLogBytes-logBytes {
			toolLogOmitted = true
			appendLog(marker)
		}
	}
	predeclared := starlark.StringDict{}
	servers := make([]string, 0, len(bindings))
	calls := 0
	failedCalls := 0
	// finishCall turns a tool's answer into the script's value, counting failed calls.
	finishCall := func(thread *starlark.Thread, result interface{}) (starlark.Value, error) {
		if _, failed := result.(toolErrorValue); failed {
			failedCalls++
		}
		return newValueConversion(thread).fromGo(result, 0)
	}
	reserveCalls := func(thread *starlark.Thread, n int) error {
		calls += n
		if calls > limits.MaxToolCalls {
			return fmt.Errorf("code mode tool call limit exceeded")
		}
		return thread.AddSteps(starlark.SafeInt(n))
	}
	for client, tools := range bindings {
		members := starlark.StringDict{}
		for _, tool := range tools {
			if !isValidStarlarkIdentifier(tool) {
				continue
			}
			if err := thread.AddAllocs(starlark.SafeInt(1024 + 2*len(client) + 6*len(tool))); err != nil {
				return sandboxFailure(err.Error())
			}
			client, tool := client, tool
			members[tool] = &toolFunction{
				name: client + "." + tool,
				call: starlark.NewBuiltinWithSafety(tool, toolSafety,
					func(thread *starlark.Thread, _ *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
						values, err := toolArguments(thread, client, tool, args, kwargs)
						if err != nil {
							return nil, err
						}
						if err := reserveCalls(thread, 1); err != nil {
							return nil, err
						}
						result, err := call(thread.Context(), client, tool, values, appendToolLog)
						if err != nil {
							return nil, fmt.Errorf("tool call failed: %w", err)
						}
						return finishCall(thread, result)
					}),
				deferFn: starlark.NewBuiltinWithSafety("defer", toolSafety,
					func(thread *starlark.Thread, _ *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
						values, err := toolArguments(thread, client, tool, args, kwargs)
						if err != nil {
							return nil, err
						}
						if err := thread.AddAllocs(starlark.SafeInt(64)); err != nil {
							return nil, err
						}
						return &deferredCall{server: client, tool: tool, args: values}, nil
					}),
			}
		}
		predeclared[client] = starlarkstruct.FromStringDict(starlark.String(client), members)
		servers = append(servers, client)
	}
	predeclared["gather"] = starlark.NewBuiltinWithSafety("gather", toolSafety,
		func(thread *starlark.Thread, fn *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
			var batch starlark.Iterable
			if err := starlark.UnpackPositionalArgs(fn.Name(), args, kwargs, 1, &batch); err != nil {
				return nil, err
			}
			var deferred []*deferredCall
			iter := batch.Iterate()
			defer iter.Done()
			var item starlark.Value
			for iter.Next(&item) {
				d, ok := item.(*deferredCall)
				if !ok {
					return nil, fmt.Errorf("gather: want a list of studio.<tool>.defer(...) calls, got %s", item.Type())
				}
				deferred = append(deferred, d)
			}
			if err := iter.Err(); err != nil {
				return nil, err
			}
			if err := thread.AddAllocs(starlark.SafeMul(len(deferred), 128)); err != nil {
				return nil, err
			}
			if err := reserveCalls(thread, len(deferred)); err != nil {
				return nil, err
			}
			results, err := gatherCalls(thread.Context(), deferred, call, appendToolLog)
			if err != nil {
				return nil, fmt.Errorf("tool call failed: %w", err)
			}
			values := make([]starlark.Value, len(results))
			for i, result := range results {
				if values[i], err = finishCall(thread, result); err != nil {
					return nil, err
				}
			}
			return starlark.NewList(values), nil
		})
	// A server bound under a module's name keeps it, so scripts already calling it still work.
	for name, module := range sandboxModules {
		if _, taken := predeclared[name]; !taken {
			predeclared[name] = module
		}
	}
	if _, taken := predeclared["sleep"]; !taken && sleep != nil {
		predeclared["sleep"] = starlark.NewBuiltinWithSafety("sleep", starlark.CPUSafe|starlark.MemSafe|starlark.TimeSafe,
			func(thread *starlark.Thread, fn *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
				var seconds starlark.Value
				if err := starlark.UnpackPositionalArgs(fn.Name(), args, kwargs, 1, &seconds); err != nil {
					return nil, err
				}
				value, ok := starlark.AsFloat(seconds)
				if !ok || math.IsNaN(value) || value < 0 {
					return nil, fmt.Errorf("sleep: want a number of seconds >= 0, got %s", seconds.Type())
				}
				if err := sleep(thread.Context(), value); err != nil {
					return nil, err
				}
				return starlark.None, nil
			})
	}
	sort.Strings(servers)
	opts := &syntax.FileOptions{TopLevelControl: true, While: true, Set: true, GlobalReassign: true, Recursion: true}
	// Globals never leave this invocation. Avoid ExecFile's unconditional,
	// unmetered Freeze traversal of a potentially deeply nested object graph.
	_, program, err := starlark.SourceProgramOptions(opts, "code.star", code, predeclared.Has)
	var value interface{}
	hasResult := false
	if err == nil {
		var globals starlark.StringDict
		globals, err = program.Init(thread, predeclared)
		if err == nil {
			if result, ok := globals["result"]; ok && result != starlark.None {
				value, err = newValueConversion(thread).toGo(result, 0)
				hasResult = err == nil
			}
		}
	}
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		err = thread.AddSteps(starlark.SafeInt(0))
	}
	result := ExecutionResult{Result: value, HasResult: hasResult, Logs: logs, ServerKeys: servers, FailedToolCalls: failedCalls}
	if err != nil {
		if errors.Is(err, starlark.ErrSafety) {
			err = fmt.Errorf("code mode resource limit: %w", err)
		}
		kind := "runtime"
		var syntaxErr syntax.Error
		if errors.As(err, &syntaxErr) || strings.Contains(err.Error(), "syntax error") {
			kind = "syntax"
		}
		result.Result = nil
		result.HasResult = false
		var hints []string
		if unsupportedStatement(code, err) != "" {
			// The parse error only names an illegal token, so generic hints would bury this one.
			hints = exceptionHandlingHints()
		} else {
			hints = generatePythonErrorHints(err.Error(), servers)
		}
		result.Errors = &ExecutionError{Kind: kind, Message: withTraceback(err), Hints: hints}
	}
	return result
}

// maxTracebackFrames bounds the traceback of a runtime error. Recursion is allowed, so the
// outermost frame (the script line that started the chain) and the innermost ones are kept.
const maxTracebackFrames = 6

// withTraceback renders a runtime error with the script lines that led to it, in the Python
// traceback layout models know. The last line is the error's own message, unchanged, so hints
// keyed on it still apply. Errors raised before the script runs (syntax errors, undefined
// names) already carry their position and come back as they are.
func withTraceback(err error) string {
	var evalErr *starlark.EvalError
	if !errors.As(err, &evalErr) {
		return err.Error()
	}
	frames := evalErr.CallStack
	// A builtin on top (fail, a tool call) has no script position, and the message names it.
	if n := len(frames); n > 0 && frames[n-1].Pos.Filename() == "<builtin>" {
		frames = frames[:n-1]
	}
	if len(frames) == 0 {
		return err.Error()
	}
	var sb strings.Builder
	sb.WriteString("Traceback (most recent call last):\n")
	writeFrame := func(frame starlark.CallFrame) {
		fmt.Fprintf(&sb, "  %s: in %s\n", frame.Pos, frame.Name)
	}
	if len(frames) > maxTracebackFrames {
		writeFrame(frames[0])
		fmt.Fprintf(&sb, "  ... %d more frames ...\n", len(frames)-maxTracebackFrames)
		frames = frames[len(frames)-(maxTracebackFrames-1):]
	}
	for _, frame := range frames {
		writeFrame(frame)
	}
	sb.WriteString("Error: ")
	sb.WriteString(err.Error())
	return sb.String()
}
