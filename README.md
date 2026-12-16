# Roblox Studio MCP

Connect your coding agent directly to Roblox Studio. It can edit places, run Luau
in live server and client contexts, start and stop playtests, and collect logs,
screenshots, memory reports, and profiler captures from each peer.

[![NPM Version](https://img.shields.io/npm/v/@envnyx/robloxstudio-mcp)](https://www.npmjs.com/package/@envnyx/robloxstudio-mcp)

## What it can do

### Debug a running game

- Run Luau with `eval_server_runtime` or `eval_client_runtime`. Both tools execute in a live server or client context and use the same `require` cache as your game scripts.
- Instrument live code with `breakpoints`. It records each hit without pausing the playtest.
- Read output from edit mode, the server, or a specific client with `get_runtime_logs`, including messages logged during startup.

### Automate playtests

- Start, inspect, and stop solo or multi-client sessions with `solo_playtest` and `multiplayer_playtest`.
- Open or close Studio windows with `manage_instance`. It can launch a baseplate, a local place file, a published place, or an older place revision.

### Find performance problems

- Record server or client CPU timings with `capture_script_profiler` and `capture_micro_profiler`. MicroProfiler captures are saved for re-analysis, and `capture_micro_profiler` also analyzes `.gprx` dumps from Studio's MicroProfiler.
- Break down memory use with `get_memory_breakdown` or attribute scene cost with `get_scene_analysis`.

### Work in edit mode

- Run Luau in Studio's edit context with `execute_luau`.
- Use `set_properties` for instance properties and `find_and_replace_in_scripts` for script text. For project-specific bulk edits, use `execute_luau`.
- For large generated Luau, use the [verified chunk-staging workflow](docs/large-inputs.md): explicit instance routing, UTF-8 byte/hash readback, ownership-checked cleanup, and bounded recovery without blindly replaying mutations.
- Use `selection` to inspect or update Studio selection and frame a part or model before capturing the viewport.
- Capture the viewport with `capture_screenshot`, then send mouse or keyboard input. See [Configuration](docs/configuration.md#host-window-capture).
- Record the viewport to MP4 with `capture_video` to review cutscenes, tweens, or animations. Each recording returns a storyboard image of evenly spaced frames. Requires Windows or WSL, plus FFmpeg 8+; see [Video recording](docs/configuration.md#video-recording).

### Inspect Creator Store assets

- Find public assets with `search_assets`, then read the full catalog metadata with `get_asset_details`.
- Check an asset's hierarchy, media metadata, and security scan with `preview_asset` before adding it to the place.
- Add an asset with `insert_asset`. The tool removes scripts and package links, verifies the cleaned result, and then parents it in Studio.

### Manage monetization

- List, create, and update developer products and game passes with `manage_monetization`. New items stay off sale unless you ask, and a name that already exists is refused because Roblox cannot delete these items. Requires an Open Cloud API key; see [Configuration](docs/configuration.md#environment-variables).

### Manage experience settings

- Read and change the experience title, description, server size, devices, voice chat, private server price, and social links with `manage_experience`. Private server price changes need `confirm`, which the agent sets itself, so it is not a human approval step. It cannot make an experience public or private: Open Cloud ignores visibility changes, and Roblox can refuse to make an experience public through an API key, so change visibility in Creator Hub. The agent can use every permission the key grants, so give the key only the scopes you want an agent to use. Requires an Open Cloud API key; see [Configuration](docs/configuration.md#environment-variables).

### Look up Roblox APIs

- Fetch official engine API documentation as Markdown with `get_roblox_docs`.
- List and retrieve Roblox-authored skills with `get_roblox_skills`.

See the [complete tool list](packages/core/src/tools/definitions.ts).

## Setup

### 1. Connect your client

Choose your MCP client below. Each setup installs the matching Studio plugin automatically.

The server is published on npm as `@envnyx/robloxstudio-mcp`. The inspector
edition is not on npm yet, so its commands build it from the
[GitHub repo](https://github.com/envnyx/robloxstudio-mcp): the
first run takes a few minutes, `git` must be signed in to GitHub (the repo is
private), and `--allow-git=all` is needed because npm 12 refuses git installs by default.

<details>
<summary>Codex CLI</summary>

```bash
codex mcp add robloxstudio -- npx -y @envnyx/robloxstudio-mcp@latest --auto-install-plugin
```

</details>

<details>
<summary>Claude Code</summary>

```bash
claude mcp add robloxstudio -- npx -y @envnyx/robloxstudio-mcp@latest --auto-install-plugin
```

</details>

<details>
<summary>Antigravity CLI</summary>

```bash
agy mcp add robloxstudio -- npx -y @envnyx/robloxstudio-mcp@latest --auto-install-plugin
```

</details>

<details>
<summary>Other clients (Cursor, Claude Desktop, etc..)</summary>

```json
{
  "mcpServers": {
    "robloxstudio-mcp": {
      "command": "npx",
      "args": ["-y", "@envnyx/robloxstudio-mcp@latest", "--auto-install-plugin"]
    }
  }
}
```

</details>

### 2. Restart Studio

Fully close and reopen Studio after installation or updates.
When the plugin displays **Connected**, you're ready.

<details>
<summary>Advanced setup</summary>

**Custom Plugins folder.** Set `MCP_PLUGINS_DIR` to use a custom location.

**Manual plugin installation.**

```bash
npx -y @envnyx/robloxstudio-mcp@latest --install-plugin
```

Both editions prefer the bundled plugin. If it is missing, installation downloads
the GitHub release matching the installed npm package version and validates the
plugin's version and edition before replacing the installed file. This also
applies to development versions; a missing matching release is an error.

</details>

<details>
<summary>Native Linux (Wine)</summary>

On native Linux, Studio runs under Wine. To let the server launch and close it,
set `ROBLOX_STUDIO_WINE_LAUNCHER` to an executable script and `ROBLOX_STUDIO_EXE`
to `RobloxStudioBeta.exe` inside your Wine prefix. The server runs
`<launcher> <RobloxStudioBeta.exe path> <Studio arguments...>`; the launcher sets
up the prefix and display, then must `exec wine "$@"` so Studio keeps its PID.
See [Native Linux with Wine](docs/configuration.md#native-linux-with-wine).

</details>

## Code mode (Reduce Token Usage / Increased Productivity)

Add `--code-mode` (or set `ROBLOX_MCP_CODE_MODE=1`, which also works for the
inspector edition) to replace the full tool list with the four meta-tools of
[Bifrost's Code Mode](https://docs.getbifrost.ai/mcp/code-mode). The Studio tools
become one server, `studio`, that the model calls from Python-like code:

1. `listToolFiles`: lists the virtual stub files, `servers/studio.pyi`.
2. `readToolFile`: compact Python signatures of every Studio tool
   (`def get_script_source(instancePath: str, line_range: str = None) -> dict:  # ...`).
   `startLine`/`endLine` read part of the file.
3. `getToolDocs` (optional): the full documentation of one tool, every argument,
   and how to read its result. The script tools (`get_script_source`,
   `set_script_source`, `edit_script_lines`, `insert_script_lines`,
   `delete_script_lines`, `grep_scripts`, `find_and_replace_in_scripts`),
   `upload_asset`, `search_assets`, `get_asset_details` and the testing tools
   (`execute_luau`, `eval_server_runtime`, `eval_client_runtime`, `solo_playtest`,
   `multiplayer_playtest`, `get_runtime_logs`, `get_request_status`,
   `simulate_mouse_input`, `simulate_keyboard_input`, `character_navigation`) also
   document the fields of their result. A call that outlasts the response budget
   returns a pending `requestId` for `get_request_status`.
4. `executeToolCode`: runs [Starlark](https://github.com/bazelbuild/starlark), a
   subset of Python. Tools are called synchronously with keyword arguments, and only
   `print()` output and the `result` variable go back to the model:

```python
hits = studio.grep_scripts(pattern="TODO")
if hasattr(hits, "error"):
    fail(hits.error)          # a failed call is an error value, not an exception
result = [h["instancePath"] for h in hits["results"]][:10]
```

Independent calls run in parallel with `gather`: describe each call with
`.defer(...)` and `gather` runs up to 16 at once, returning the results in order
(a failed one is an error value, so the others still come back):

```python
paths = ["game.ServerScriptService.Main", "game.ReplicatedStorage.Shared.Util"]
sources = gather([studio.get_script_source.defer(instancePath=p) for p in paths])
result = {p: s["lineCount"] for p, s in zip(paths, sources) if not hasattr(s, "error")}
```

Inputs are checked against each tool's schema. There is no `try`/`except`,
`import`, class or `async`; `json` (`json.decode`, `json.encode`) and `math` are
available, and `sleep(seconds)` waits, for example during a playtest. Each call
starts in a fresh scope.

```bash
claude mcp add robloxstudio -- npx -y @envnyx/robloxstudio-mcp@latest --auto-install-plugin --code-mode
```

With the 52 standard tools, the `tools/list` payload drops from about 54,650 to
4,560 characters. Return values come back as compact JSON.

The code runs in Bifrost's Starlark sandbox
([canonical/starlark](https://github.com/canonical/starlark), ported from
[Bifrost](https://github.com/maximhq/bifrost) and compiled to WebAssembly from
`packages/core/codemode-starlark`), a new instance for each `executeToolCode` call.
A script reaches only `studio`, `print`, `sleep`, `json` and `math`: no Node APIs,
files, network or environment variables, so it cannot read your Open Cloud API key.
Bifrost's per-run limits apply: 64 KiB of source, 1,000,000 steps, 64 MiB of
memory, 64 KiB of output, 250 tool calls (each call in a `gather` counts), 1 MiB per value or tool result, and
nesting depth 64. Change them with `ROBLOX_MCP_CODE_MODE_LIMITS`, a JSON object
with Bifrost's `code_mode_limits` keys, for example
`ROBLOX_MCP_CODE_MODE_LIMITS='{"max_tool_calls":500}'`. A run may last 5 minutes in
total; when it ends, calls still running are cancelled where the tool supports it
(`grep_scripts`, the `eval_*_runtime` waits, playtest control, `get_runtime_logs`,
`get_request_status`, `import_rbxm`); other calls, such as script writes, finish,
and cancelling never undoes changes already made. Set
`ROBLOX_MCP_CODE_MODE_BINDING_LEVEL=tool` for one stub file per tool
(`servers/studio/<tool>.pyi`) instead of one per server. Tool calls still act on
Studio and Roblox as usual, so code mode is off by default and meant for agents
you already trust with `execute_luau`.

## Claude API session (Anthropic models only)

`robloxstudio-mcp claude` talks to Claude through the Anthropic Messages API
directly, instead of through an MCP client, so it can use two API features that
an MCP server cannot switch on by itself:

- [Tool search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool):
  every Studio tool is sent with `defer_loading`, and Claude searches for the
  ones it needs. Five tools stay loaded (`get_script_source`, `edit_script_lines`,
  `grep_scripts`, `search_assets`, `execute_luau`), so the definitions Claude
  sees up front drop from 62,702 to 6,242 characters.
- [Programmatic tool calling](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling):
  Studio tools become async Python functions in Claude's code execution
  container. One script can call many tools (`asyncio.gather` runs up to 16 at
  once in Studio) and only what it prints reaches Claude's context. Each tool's
  description includes the shape of its JSON result. Tools that return images
  (`capture_screenshot`, `capture_video`, `capture_device_matrix`,
  `get_asset_thumbnail`) are called directly, because results passed to code
  must be text.

```bash
ant auth login            # once; or set ANTHROPIC_API_KEY
npx -y @envnyx/robloxstudio-mcp@latest claude --auto-install-plugin
npx -y @envnyx/robloxstudio-mcp@latest claude "list the scripts that use DataStoreService"
```

Without a prompt it opens a chat in the terminal (`/clear` starts over, `/exit`
quits, Ctrl+C cancels a running turn). It runs the Studio bridge itself, like
the MCP server, and logs the bridge to `robloxstudio-mcp-claude.log` in the
temp folder (`--verbose` shows it in the terminal instead). Options:
`--model` (default `claude-opus-5-5`), `--effort` (default `high`),
`--calls auto|code|off` (default `auto`: Claude may call a tool directly or from
code; `code` forces scripts; `off` turns code execution off),
`--tool-search bm25|regex|off`, `--always-load <tools>` and `--no-fallback`
(server-side refusal fallbacks are on by default). After each turn it prints the
requests, tokens (cached and not) and Studio calls it used.

Usage is billed to the Anthropic API account you signed in with, not to a
Claude plan, and code execution is billed as described in Anthropic's
[code execution pricing](https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool#usage-and-pricing).
A call made from code that takes longer than about 4 minutes (for example a
long playtest step) gets a timeout error in the script; call such tools directly.

Claude Code already defers MCP tools and finds them with tool search by default
([docs](https://code.claude.com/docs/en/mcp#configure-tool-search)), so the
regular MCP setup above gets tool search without this command; programmatic tool
calling is what needs it.

## Inspector edition

Read-only access to the DataModel.

[![NPM Version](https://img.shields.io/npm/v/@chrrxs/robloxstudio-mcp-inspector)](https://www.npmjs.com/package/@chrrxs/robloxstudio-mcp-inspector)

<details>
<summary>Installation and permissions</summary>

No DataModel or script edits. The selection tool can change editor selection and
camera framing; export and profiler tools can write files only to explicit local
paths, except that `capture_micro_profiler` keeps its 10 most recent captures in
the system temp directory.

Install only one variant at a time (the installers remove the other automatically):

**Codex CLI**

```bash
codex mcp add robloxstudio-inspector -- npx -y --allow-git=all -p github:envnyx/robloxstudio-mcp robloxstudio-mcp-inspector --auto-install-plugin
```

**Claude Code**

```bash
claude mcp add robloxstudio-inspector -- npx -y --allow-git=all -p github:envnyx/robloxstudio-mcp robloxstudio-mcp-inspector --auto-install-plugin
```

**Antigravity CLI**

```bash
agy mcp add robloxstudio-inspector -- npx -y --allow-git=all -p github:envnyx/robloxstudio-mcp robloxstudio-mcp-inspector --auto-install-plugin
```

**Other clients (Cursor, Claude Desktop, etc.)**

```json
{
  "mcpServers": {
    "robloxstudio-inspector": {
      "command": "npx",
      "args": ["-y", "--allow-git=all", "-p", "github:envnyx/robloxstudio-mcp", "robloxstudio-mcp-inspector", "--auto-install-plugin"]
    }
  }
}
```

</details>

## Documentation

| Topic | Guides |
| --- | --- |
| **Setup & usage** | [Configuration and HTTP bridge](docs/configuration.md) · [Large inputs & recovery](docs/large-inputs.md) · [Creator Store assets](docs/creator-store-assets.md) |
| **Development** | [Building from source](docs/building-from-source.md) · [API migration](docs/deprecated-api.md) · [Token budgets](docs/token-efficiency.md) |

---

[Report issues](https://github.com/chrrxs/robloxstudio-mcp/issues) · [Report a security vulnerability](SECURITY.md) · MIT Licensed · Based on [boshyxd/robloxstudio-mcp](https://github.com/boshyxd/robloxstudio-mcp) v2.7.0
