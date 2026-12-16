# Code mode Starlark sandbox

The `executeToolCode` sandbox of code mode (`--code-mode`). It is the Starlark
runtime of [Bifrost's Code Mode](https://docs.getbifrost.ai/mcp/code-mode),
ported from `core/mcp/codemode/starlark` in
[maximhq/bifrost](https://github.com/maximhq/bifrost) (commit `efd25b6`, Apache
License 2.0, see `LICENSE-bifrost.txt`) and built for Node as WebAssembly.

- `sandbox.go`, `values.go`, `hints.go`: Bifrost's interpreter setup, value
  conversion and error hints, on [canonical/starlark](https://github.com/canonical/starlark)
  (BSD 3-Clause, see `LICENSE-starlark.txt`), which meters steps and memory.
  Each file's header lists what changed from Bifrost.
- `gather.go`: not from Bifrost. `studio.<tool>.defer(...)` and `gather([...])`,
  which run a batch of tool calls concurrently (up to 16 at once).
- `host_js.go`: the bridge to `packages/core/src/code-mode.ts` (one instance per run).

The server loads `packages/core/assets/codemode-starlark.wasm.gz` with Go's
`wasm_exec.js` (BSD 3-Clause, see `LICENSE-go.txt`), vendored at
`packages/core/src/vendor/wasm_exec.js`. Both come from the Go release recorded in
`packages/core/assets/codemode-starlark.json`.

After changing the Go code, with that Go release installed (`go.mod` pins it as
the toolchain):

```bash
go test ./...                              # in this directory
node scripts/build-codemode-wasm.mjs       # from the repository root
```

CI rebuilds the module and fails if the committed files differ
(`node scripts/build-codemode-wasm.mjs --check`); the build is reproducible.
