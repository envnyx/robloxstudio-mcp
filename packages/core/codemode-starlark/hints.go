// Adapted from Bifrost (https://github.com/maximhq/bifrost), file
// core/mcp/codemode/starlark/utils.go at commit efd25b6, licensed under the
// Apache License 2.0 (see LICENSE-bifrost.txt). Only the error hints, result
// decoding and identifier helpers are kept. Changes: package name, build tag
// removed, encoding/json in place of sonic, and JSON integers decode to int
// so a Studio id stays an int in the script.

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/canonical/starlark/starlarkstruct"
	"github.com/canonical/starlark/syntax"
)

// decodeToolResult turns a tool's text result into the value a script receives: the decoded
// JSON when the text is JSON, the text itself otherwise. Some servers wrap their JSON payload
// in a JSON string, so a decode that yields a string holding an object or array is decoded
// once more. A quoted scalar such as "123" stays the string the server sent.
func decodeToolResult(raw string) interface{} {
	value, err := decodeJSON(raw)
	if err != nil {
		return raw
	}
	if wrapped, ok := value.(string); ok {
		trimmed := strings.TrimSpace(wrapped)
		if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
			if inner, err := decodeJSON(trimmed); err == nil {
				return inner
			}
		}
	}
	return value
}

// decodeJSON decodes one JSON document, keeping integers as int64 (or uint64)
// and every other number as float64.
func decodeJSON(raw string) (interface{}, error) {
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	var value interface{}
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err == nil {
		return nil, errors.New("trailing data after JSON value")
	}
	return normalizeNumbers(value), nil
}

func normalizeNumbers(value interface{}) interface{} {
	switch v := value.(type) {
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return i
		}
		var u uint64
		if err := json.Unmarshal([]byte(v.String()), &u); err == nil {
			return u
		}
		f, _ := v.Float64()
		return f
	case []interface{}:
		for i, item := range v {
			v[i] = normalizeNumbers(item)
		}
		return v
	case map[string]interface{}:
		for key, item := range v {
			v[key] = normalizeNumbers(item)
		}
		return v
	}
	return value
}

// encodeJSON marshals without escaping <, > and &, so script text stays readable.
func encodeJSON(value interface{}) (string, error) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

// codeModeDiagnosticBytes bounds any tool text surfaced to the caller.
const codeModeDiagnosticBytes = 2048

func truncateDiagnostic(text string) string {
	if len(text) <= codeModeDiagnosticBytes {
		return text
	}
	// The marker counts against the cap, so reserve it before picking the prefix.
	const marker = "... (truncated)"
	cut := text[:codeModeDiagnosticBytes-len(marker)]
	for len(cut) > 0 && !utf8.ValidString(cut) {
		cut = cut[:len(cut)-1]
	}
	return cut + marker
}

// exceptionHandlingHints explains that Starlark has no exception handling.
func exceptionHandlingHints() []string {
	return []string{
		"Starlark does NOT support try/except/finally/raise — there is no exception handling.",
		"A failed tool call returns an error value instead of raising. Check it:",
		"  r = server.tool(param=\"value\")",
		"  if hasattr(r, \"error\"):",
		"    fail(r.error)  # or handle it and carry on",
	}
}

// unsupportedStatement returns the try/except/finally/raise keyword a parse error
// stopped at. Canonical's scanner reports these keywords as "illegal token", so
// the error text alone does not name them.
func unsupportedStatement(code string, err error) string {
	var syntaxErr syntax.Error
	if !errors.As(err, &syntaxErr) || syntaxErr.Pos.Line < 1 || syntaxErr.Pos.Col < 1 {
		return ""
	}
	lines := strings.Split(code, "\n")
	if int(syntaxErr.Pos.Line) > len(lines) {
		return ""
	}
	line := []rune(lines[syntaxErr.Pos.Line-1])
	if int(syntaxErr.Pos.Col) > len(line) {
		return ""
	}
	word := string(line[syntaxErr.Pos.Col-1:])
	if end := strings.IndexFunc(word, func(r rune) bool { return !unicode.IsLetter(r) }); end >= 0 {
		word = word[:end]
	}
	switch word {
	case "try", "except", "finally", "raise":
		return word
	}
	return ""
}

// The patterns below capture at most 80 characters of a name or key, which the hints repeat. A
// script can take a name from tool data (getattr(d, name)), and the error line already carries it
// once, so a longer one is not matched and its error gets the generic hints instead.
var (
	// serverMemberPattern matches a missing tool on a server object: besides a failed call's
	// tool_error, a server is the only struct a script can hold.
	serverMemberPattern = regexp.MustCompile(`"([^"]{1,80})" struct has no \.([A-Za-z_][A-Za-z0-9_]{0,79}) attribute`)
	// missingMemberPattern matches Starlark's message for a method or field a built-in type lacks.
	missingMemberPattern = regexp.MustCompile(`\b(string|dict|module) has no \.([A-Za-z_][A-Za-z0-9_]{0,79}) field or method`)
	// missingKeyPattern matches Starlark's message for a dict lookup that misses.
	missingKeyPattern = regexp.MustCompile(`key (.{1,80}) not in dict`)
)

// dictMethods are the methods a script calls on a value it took for a dict.
var dictMethods = []string{"get", "items", "keys", "values"}

// moduleMemberHints names what each sandbox module offers, read from the modules themselves so
// the hint cannot drift from them.
var moduleMemberHints = func() map[string]string {
	hints := map[string]string{}
	for name, value := range sandboxModules {
		if module, ok := value.(*starlarkstruct.Module); ok {
			hints[name] = fmt.Sprintf("The %s module has %s.", name, strings.Join(module.Members.Keys(), ", "))
		}
	}
	return hints
}()

// generatePythonErrorHints generates helpful hints for Python/Starlark errors.
func generatePythonErrorHints(errorMessage string, serverKeys []string) []string {
	hints := []string{}
	missingMember := missingMemberPattern.FindStringSubmatch(errorMessage)
	serverMember := serverMemberPattern.FindStringSubmatch(errorMessage)

	if strings.HasPrefix(errorMessage, "fail: ") {
		// The script chose to stop; generic advice about the code would only mislead.
		hints = append(hints, "The script stopped itself with fail(); the message above is the reason it gave.")
	} else if strings.Contains(errorMessage, "unhandled index operation struct[") || strings.Contains(errorMessage, `"tool_error" struct has no`) ||
		strings.Contains(errorMessage, "value of type struct has no len") || strings.Contains(errorMessage, "struct value is not iterable") {
		hints = append(hints, "If this value came from a tool call, the call failed: its result is an error value, not a dict or list.")
		hints = append(hints, "Check it first: if hasattr(r, \"error\"): ... (r.error holds the message)")
	} else if serverMember != nil && slices.Contains(serverKeys, serverMember[1]) {
		hints = append(hints, fmt.Sprintf("%s has no tool %s. readToolFile lists the exact tool names of %s.", serverMember[1], serverMember[2], serverMember[1]))
	} else if strings.Contains(errorMessage, " not in dict") {
		key := "key"
		if match := missingKeyPattern.FindStringSubmatch(errorMessage); match != nil {
			key = match[1]
			hints = append(hints, fmt.Sprintf("The dict has no key %s.", key))
		}
		hints = append(hints, fmt.Sprintf("List its keys with sorted(r.keys()), or read it with r.get(%s, default).", key))
	} else if strings.Contains(errorMessage, "string index") ||
		(missingMember != nil && missingMember[1] == "string" && slices.Contains(dictMethods, missingMember[2])) {
		hints = append(hints, "The value is a str, not a dict: the server's text was not JSON, or was JSON wrapped in a string.")
		if !slices.Contains(serverKeys, "json") {
			hints = append(hints, "If it holds JSON, parse it first: data = json.decode(result)")
		}
		hints = append(hints, "Check the shape with type(result) before indexing a tool result.")
	} else if missingMember != nil {
		switch name := missingMember[2]; missingMember[1] {
		case "string":
			hints = append(hints, fmt.Sprintf("Starlark's str has no .%s method; it lacks some Python string methods.", name))
		case "dict":
			hints = append(hints, fmt.Sprintf("A dict is read with brackets: r[%q] or r.get(%q, default), never r.%s.", name, name, name))
		case "module":
			// The message does not name the module, so list each one a server does not shadow.
			for _, module := range sandboxModules.Keys() {
				if !slices.Contains(serverKeys, module) {
					hints = append(hints, moduleMemberHints[module])
				}
			}
		}
	} else if strings.Contains(errorMessage, "undefined") || strings.Contains(errorMessage, "not defined") {
		var undefinedVar string
		if match := regexp.MustCompile(`name ['"]([^'"]+)['"] is not defined`).FindStringSubmatch(errorMessage); len(match) > 1 {
			undefinedVar = match[1]
		} else if match := regexp.MustCompile(`undefined:\s*([A-Za-z_][A-Za-z0-9_]*)`).FindStringSubmatch(errorMessage); len(match) > 1 {
			undefinedVar = match[1]
		} else if match := regexp.MustCompile(`([A-Za-z_][A-Za-z0-9_]*)[^A-Za-z0-9_]+(?:undefined|not defined)`).FindStringSubmatch(errorMessage); len(match) > 1 {
			undefinedVar = match[1]
		}
		if undefinedVar != "" {
			hints = append(hints, fmt.Sprintf("Variable '%s' is not defined.", undefinedVar))
			hints = append(hints, "Note: Each executeToolCode call runs in a fresh scope — no variables persist between calls.")
			if len(serverKeys) > 0 {
				hints = append(hints, fmt.Sprintf("Available server keys: %s", strings.Join(serverKeys, ", ")))
				hints = append(hints, "Access tools using: server_name.tool_name(param=\"value\")")
			}
		}
	} else if strings.Contains(errorMessage, "syntax error") {
		hints = append(hints, "Python syntax error detected.")
		hints = append(hints, "Check for proper indentation (use spaces, not tabs).")
		hints = append(hints, "Ensure colons after if/for/def statements.")
		hints = append(hints, "Check for matching parentheses and brackets.")
	} else if strings.Contains(errorMessage, "not callable") {
		hints = append(hints, "You're trying to call something that is not a function.")
		hints = append(hints, "Ensure you're using the correct tool name.")
		if len(serverKeys) > 0 {
			hints = append(hints, fmt.Sprintf("Available server keys: %s", strings.Join(serverKeys, ", ")))
		}
		hints = append(hints, "Use readToolFile to see available tools for a server.")
	} else {
		hints = append(hints, "Check the error message above for details.")
		if len(serverKeys) > 0 {
			hints = append(hints, fmt.Sprintf("Available server keys: %s", strings.Join(serverKeys, ", ")))
		}
		hints = append(hints, "Use: result = server_name.tool_name(param=\"value\")")
		hints = append(hints, "Access dict values with brackets: result[\"key\"]")
	}

	return hints
}

func isValidStarlarkIdentifier(name string) bool {
	if name == "" {
		return false
	}

	runes := []rune(name)
	first := runes[0]
	if !unicode.IsLetter(first) && first != '_' && first != '$' {
		return false
	}

	for _, r := range runes[1:] {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '$' {
			return false
		}
	}

	return true
}
