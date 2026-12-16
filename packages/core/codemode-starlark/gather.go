// Parallel tool calls for code mode. Not part of Bifrost: Starlark has no
// async, so a script describes calls with studio.<tool>.defer(param=value) and
// runs a batch with gather([...]). The batch's tool calls run concurrently
// (at most MaxParallelCalls at once); the script itself stays single-threaded
// and resumes once every call in the batch has answered.

package main

import (
	"context"
	"fmt"
	"sync"

	"github.com/canonical/starlark/starlark"
)

// MaxParallelCalls bounds the calls one gather runs at once. The Studio plugin
// admits at most 128 active requests.
const MaxParallelCalls = 16

const toolSafety = starlark.CPUSafe | starlark.MemSafe | starlark.TimeSafe

// toolFunction is studio.<tool>: callable like a builtin, with a .defer method.
type toolFunction struct {
	name    string
	call    *starlark.Builtin
	deferFn *starlark.Builtin
}

var (
	_ starlark.Callable     = (*toolFunction)(nil)
	_ starlark.HasSafeAttrs = (*toolFunction)(nil)
	_ starlark.SafetyAware  = (*toolFunction)(nil)
)

func (t *toolFunction) String() string        { return fmt.Sprintf("<tool %s>", t.name) }
func (t *toolFunction) Type() string          { return "tool" }
func (t *toolFunction) Freeze()               {}
func (t *toolFunction) Truth() starlark.Bool  { return starlark.True }
func (t *toolFunction) Hash() (uint32, error) { return 0, fmt.Errorf("unhashable type: tool") }
func (t *toolFunction) Name() string          { return t.name }
func (t *toolFunction) Safety() starlark.SafetyFlags {
	return toolSafety
}
func (t *toolFunction) CallInternal(thread *starlark.Thread, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	return t.call.CallInternal(thread, args, kwargs)
}
func (t *toolFunction) AttrNames() []string { return []string{"defer"} }
func (t *toolFunction) Attr(name string) (starlark.Value, error) {
	if name == "defer" {
		return t.deferFn, nil
	}
	return nil, nil
}
func (t *toolFunction) SafeAttr(_ *starlark.Thread, name string) (starlark.Value, error) {
	if name == "defer" {
		return t.deferFn, nil
	}
	return nil, starlark.ErrNoAttr
}

// deferredCall is a tool call described by studio.<tool>.defer(...), run by gather.
type deferredCall struct {
	server, tool string
	args         map[string]interface{}
}

func (d *deferredCall) String() string        { return fmt.Sprintf("<deferred %s.%s>", d.server, d.tool) }
func (d *deferredCall) Type() string          { return "deferred_call" }
func (d *deferredCall) Freeze()               {}
func (d *deferredCall) Truth() starlark.Bool  { return starlark.True }
func (d *deferredCall) Hash() (uint32, error) { return 0, fmt.Errorf("unhashable type: deferred_call") }

// toolArguments converts a call's keyword arguments (or one dict) for the host.
func toolArguments(thread *starlark.Thread, server, tool string, args starlark.Tuple, kwargs []starlark.Tuple) (map[string]interface{}, error) {
	converter := newValueConversion(thread)
	values := map[string]interface{}{}
	for _, kw := range kwargs {
		key := string(kw[0].(starlark.String))
		if err := converter.stringSize(key); err != nil {
			return nil, err
		}
		value, err := converter.toGo(kw[1], 0)
		if err != nil {
			return nil, err
		}
		values[key] = value
	}
	if len(args) > 0 {
		dict, ok := args[0].(*starlark.Dict)
		if !ok || len(args) > 1 || len(kwargs) > 0 {
			return nil, fmt.Errorf("%s.%s takes keyword arguments: %s.%s(param=value)", server, tool, server, tool)
		}
		value, err := converter.toGo(dict, 0)
		if err != nil {
			return nil, err
		}
		values = value.(map[string]interface{})
	}
	return values, nil
}

// gatherCalls runs calls concurrently and returns their results in order. Tool
// log lines are buffered per call and written in call order afterwards, so the
// output does not depend on which call answered first. An error (a timeout or
// cancellation) is returned once every call has finished.
func gatherCalls(ctx context.Context, calls []*deferredCall, call toolCaller, log func(string)) ([]interface{}, error) {
	results := make([]interface{}, len(calls))
	errs := make([]error, len(calls))
	logs := make([][]string, len(calls))
	slots := make(chan struct{}, MaxParallelCalls)
	var wg sync.WaitGroup
	for i, deferred := range calls {
		wg.Add(1)
		slots <- struct{}{}
		go func(i int, deferred *deferredCall) {
			defer wg.Done()
			defer func() { <-slots }()
			results[i], errs[i] = call(ctx, deferred.server, deferred.tool, deferred.args, func(line string) {
				logs[i] = append(logs[i], line)
			})
		}(i, deferred)
	}
	wg.Wait()
	for _, lines := range logs {
		for _, line := range lines {
			log(line)
		}
	}
	for i, err := range errs {
		if err != nil {
			return nil, fmt.Errorf("%s.%s: %w", calls[i].server, calls[i].tool, err)
		}
	}
	return results, nil
}
