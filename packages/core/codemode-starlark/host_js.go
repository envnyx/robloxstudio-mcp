//go:build js && wasm

// Entry point of the WebAssembly build. The Node host (packages/core/src/code-mode.ts)
// starts one instance per executeToolCode call with argv [program, key], where
// globalThis[key] holds the host object:
//
//	request:  JSON {"code": string, "limits": Limits, "bindings": {server: [tool, ...]}}
//	callTool(server, tool, argsJSON) -> Promise<{kind: "ok"|"error"|"fatal", text: string}>
//	sleep(milliseconds)              -> Promise<{kind: "ok"|"fatal", text: string}>
//	done(resultJSON)                    called once with the ExecutionResult
//
// The instance sets host.cancel(reason), which stops the script at its next step.
// Nothing else of the host is reachable from a script: Starlark code sees only
// the bound tools, sleep, print, json and math.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"syscall/js"
)

type request struct {
	Code     string              `json:"code"`
	Limits   Limits              `json:"limits"`
	Bindings map[string][]string `json:"bindings"`
}

type hostOutcome struct {
	kind string
	text string
}

// await blocks this goroutine until promise settles. The Go runtime returns
// control to the JavaScript event loop meanwhile.
func await(promise js.Value) hostOutcome {
	settled := make(chan hostOutcome, 1)
	onResolve := js.FuncOf(func(_ js.Value, args []js.Value) any {
		outcome := hostOutcome{kind: "fatal", text: "host returned no outcome"}
		if len(args) > 0 && args[0].Type() == js.TypeObject {
			outcome = hostOutcome{kind: args[0].Get("kind").String(), text: args[0].Get("text").String()}
		}
		settled <- outcome
		return nil
	})
	onReject := js.FuncOf(func(_ js.Value, args []js.Value) any {
		text := "host call failed"
		if len(args) > 0 {
			text = args[0].Call("toString").String()
		}
		settled <- hostOutcome{kind: "fatal", text: text}
		return nil
	})
	defer onResolve.Release()
	defer onReject.Release()
	promise.Call("then", onResolve, onReject)
	return <-settled
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "codemode-starlark: missing host key")
		return
	}
	key := os.Args[1]
	host := js.Global().Get(key)
	js.Global().Delete(key)
	if host.Type() != js.TypeObject {
		fmt.Fprintln(os.Stderr, "codemode-starlark: host object not found")
		return
	}

	finish := func(result ExecutionResult) {
		text, err := encodeJSON(result)
		if err != nil {
			text, _ = encodeJSON(sandboxFailure("result is not JSON-serializable: " + err.Error()))
		}
		host.Call("done", text)
	}

	var req request
	if err := json.Unmarshal([]byte(host.Get("request").String()), &req); err != nil {
		finish(sandboxFailure("invalid code mode request: " + err.Error()))
		return
	}
	limits := req.Limits.WithDefaults()

	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	cancelFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		reason := "cancelled"
		if len(args) > 0 && args[0].Type() == js.TypeString {
			reason = args[0].String()
		}
		cancel(fmt.Errorf("%s", reason))
		return nil
	})
	defer cancelFn.Release()
	host.Set("cancel", cancelFn)

	call := func(ctx context.Context, server, tool string, args map[string]interface{}, log func(string)) (interface{}, error) {
		if err := ctx.Err(); err != nil {
			return nil, context.Cause(ctx)
		}
		argsJSON, err := encodeJSON(args)
		if err != nil {
			return nil, fmt.Errorf("failed to encode arguments for %s.%s: %v", server, tool, err)
		}
		outcome := await(host.Call("callTool", server, tool, argsJSON))
		switch outcome.kind {
		case "ok":
			if len(outcome.text) > limits.MaxValueBytes {
				return nil, fmt.Errorf("code mode tool result exceeds size limit (%d bytes, limit %d) from %s.%s", len(outcome.text), limits.MaxValueBytes, server, tool)
			}
			return decodeToolResult(outcome.text), nil
		case "error":
			message := outcome.text
			if message == "" {
				message = "tool call returned an error"
			}
			message = truncateDiagnostic(message)
			log(fmt.Sprintf("[TOOL] %s.%s returned an error: %s", server, tool, message))
			return toolErrorValue{message: message}, nil
		default:
			return nil, fmt.Errorf("%s.%s: %s", server, tool, outcome.text)
		}
	}
	sleep := func(ctx context.Context, seconds float64) error {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		outcome := await(host.Call("sleep", seconds*1000))
		if outcome.kind != "ok" {
			return fmt.Errorf("sleep: %s", outcome.text)
		}
		return nil
	}

	finish(runSandbox(ctx, limits, req.Code, req.Bindings, call, sleep))
}
