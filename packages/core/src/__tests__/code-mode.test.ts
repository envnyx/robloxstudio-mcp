import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { CODE_MODE_RESULT_SCHEMAS } from '../code-mode-results.js';
import {
  formatExecutionResult,
  formatPythonParams,
  getToolDocs,
  listToolFiles,
  parseToolFilePath,
  readToolFile,
  runCode,
  schemaToPython,
  type CodeModeCatalog,
  type ToolCall,
} from '../code-mode.js';
import { createToolServer, publicToolDefinition } from '../mcp-runtime.js';
import { TOOL_DEFINITIONS } from '../tools/definitions.js';
import type { RobloxStudioTools } from '../tools/index.js';

async function connect(invoke: Parameters<typeof createToolServer>[0]['invoke'], codeMode: boolean, extra: Partial<Parameters<typeof createToolServer>[0]> = {}) {
  const server = createToolServer({
    config: { name: 'test', version: '1.0.0', tools: TOOL_DEFINITIONS },
    getTools: () => ({}) as RobloxStudioTools,
    invoke,
    era: 'modern',
    codeMode,
    ...extra,
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const text = (result: { content?: unknown }) =>
  (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === 'text')?.text ?? '';

const catalog = (bindingLevel: CodeModeCatalog['bindingLevel'] = 'server'): CodeModeCatalog => ({
  tools: TOOL_DEFINITIONS.map(publicToolDefinition),
  bindingLevel,
  instructions: 'Use canonical DataModel paths returned by tools.',
});

const echo: ToolCall = async (tool, args) => ({ kind: 'ok', text: JSON.stringify({ tool, args }) });
const run = (code: string, call: ToolCall = echo, timeoutMs = 5_000, limits = {}) =>
  runCode(code, call, ['echo', 'fails', 'hang', 'get_place_info'], { timeoutMs, limits });

describe('code mode', () => {
  test('renders JSON Schema as Python types and signatures', () => {
    expect(schemaToPython({ type: 'string' })).toBe('str');
    expect(schemaToPython({ type: 'array', items: { type: 'integer' } })).toBe('list[int]');
    expect(schemaToPython({ enum: ['a', 'b'] })).toBe('Literal["a", "b"]');
    expect(schemaToPython({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('str | None');
    expect(schemaToPython({ const: true })).toBe('Literal[True]');
    expect(formatPythonParams({
      type: 'object',
      properties: { path: { type: 'string' }, mode: { enum: ['a', 'b'] }, depth: { type: 'number' } },
      required: ['path'],
    })).toBe('path: str, depth: float = None, mode: Literal["a", "b"] = None');
  });

  test('listToolFiles lists the studio server, or one file per tool at tool binding level', () => {
    const server = listToolFiles(catalog());
    expect(server).toContain('# Workflow: listToolFiles -> readToolFile -> (optional) getToolDocs -> executeToolCode');
    expect(server).toContain('servers/\n  studio.pyi');
    const tool = listToolFiles(catalog('tool'));
    expect(tool).toContain('  studio/\n');
    expect(tool).toContain('    get_script_source.pyi');
  });

  test('readToolFile returns compact Python signatures and accepts common spellings', () => {
    const file = readToolFile(catalog(), 'servers/studio.pyi');
    expect(file.isError).toBeUndefined();
    expect(file.text).toMatch(/^# Total lines: \d+ \(this is the complete file, no need to paginate\)\n# studio server tools/);
    expect(file.text).toContain('def get_script_source(instancePath: str');
    expect(file.text).toContain('# ---- server instructions ----\n# Use canonical DataModel paths returned by tools.');
    expect(file.text.match(/^def /gm)).toHaveLength(TOOL_DEFINITIONS.length);
    for (const spelling of ['studio.pyi', 'studio', '/servers/studio.pyi']) {
      expect(readToolFile(catalog(), spelling).text).toBe(file.text);
    }
    const one = readToolFile(catalog('tool'), 'servers/studio/get_script_source.pyi');
    expect(one.text).toContain('# studio.get_script_source tool');
    expect(one.text.match(/^def /gm)).toHaveLength(1);
    expect(readToolFile(catalog(), 'studio.get_script_source').text.match(/^def /gm)).toHaveLength(1);
    expect(readToolFile(catalog(), 'servers/studio.pyi', 2, 3).text.split('\n')).toHaveLength(2);
    expect(readToolFile(catalog(), 'servers/github.pyi')).toMatchObject({ isError: true });
    expect(readToolFile(catalog(), 'servers/studio/nope.pyi')).toMatchObject({ isError: true });
    expect(parseToolFilePath('../etc/passwd')).toBeUndefined();
  });

  test('getToolDocs documents arguments and the known result shape', () => {
    const docs = getToolDocs(catalog(), 'studio', 'get_script_source');
    expect(docs.isError).toBeUndefined();
    expect(docs.text).toContain('# Documentation for studio.get_script_source tool');
    expect(docs.text).toContain('    Args:\n        instancePath (str): ');
    expect(docs.text).toContain('(required)');
    expect(docs.text).toContain('dict with keys:');
    expect(docs.text).toContain('"source" (str)');
    expect(docs.text).toContain('result = studio.get_script_source(instancePath="...")');
    // Calls that outlast the response budget answer with a pending ticket.
    expect(getToolDocs(catalog(), 'studio', 'eval_server_runtime').text).toContain('"state" (Literal["pending"])');
    expect(getToolDocs(catalog(), 'studio', 'get_runtime_logs').text).toContain('Literal["OUT", "WARN", "ERR", "INFO"]');
    expect(getToolDocs(catalog(), 'studio', 'get_place_info').text).toContain('Check type(result) before indexing it.');
    expect(getToolDocs(catalog(), 'servers/studio.pyi', 'studio.get_place_info()').isError).toBeUndefined();
    expect(getToolDocs(catalog(), 'github', 'x')).toMatchObject({ isError: true });
    expect(getToolDocs(catalog(), 'studio', 'nope')).toMatchObject({ isError: true });
  });

  test('every tool with a declared result shape exists and renders it', () => {
    const names = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));
    for (const name of Object.keys(CODE_MODE_RESULT_SCHEMAS)) {
      expect(names.has(name)).toBe(true);
      expect(getToolDocs(catalog(), 'studio', name).text).not.toContain('Check type(result) before indexing it.');
    }
  });

  test('runs Starlark that calls tools with keyword arguments', async () => {
    const result = await run('r = studio.echo(path="game.Workspace", depth=2)\nprint(r["tool"])\nresult = r["args"]');
    expect(result.errors).toBeUndefined();
    expect(result.logs).toEqual(['echo']);
    expect(result.result).toEqual({ path: 'game.Workspace', depth: 2 });
    expect((await run('result = studio.get_place_info()', async () => ({ kind: 'ok', text: '{"placeId": 1818}' }))).result).toEqual({ placeId: 1818 });
    // Integers stay ints: type() reports int and arithmetic is exact.
    expect((await run('r = studio.get_place_info()\nresult = [type(r["placeId"]), r["placeId"] + 1]', async () => ({ kind: 'ok', text: '{"placeId": 9007199254740993}' }))).result)
      .toEqual(['int', 9007199254740994]);
    // Plain text stays a str.
    expect((await run('result = studio.echo()', async () => ({ kind: 'ok', text: 'hello' }))).result).toBe('hello');
  });

  test('a failed call is an error value the script can check', async () => {
    const result = await run('r = studio.fails()\nresult = r.error if hasattr(r, "error") else "ok"', async () => ({ kind: 'error', text: 'missing game.X' }));
    expect(result.result).toBe('missing game.X');
    expect(result.failedToolCalls).toBe(1);
    expect(result.logs).toEqual(['[TOOL] studio.fails returned an error: missing game.X']);
    const stopped = await run('r = studio.fails()\nif hasattr(r, "error"):\n  fail(r.error)', async () => ({ kind: 'error', text: 'boom' }));
    expect(stopped.errors?.message).toContain('fail: boom');
    expect(stopped.errors?.hints[0]).toMatch(/stopped itself with fail/);
  });

  test('reports Python habits with hints', async () => {
    const tryExcept = await run('try:\n  x = 1\nexcept:\n  pass');
    expect(tryExcept.errors?.kind).toBe('syntax');
    expect(tryExcept.errors?.hints.join('\n')).toContain('try/except');
    const missing = await run('r = studio.echo()\nresult = r["nope"]');
    expect(missing.errors?.hints.join('\n')).toContain('sorted(r.keys())');
    const unknownTool = await run('studio.not_a_tool()');
    expect(unknownTool.errors?.hints.join('\n')).toContain('readToolFile lists the exact tool names of studio');
    const positional = await run('studio.echo("x")');
    expect(positional.errors?.message).toContain('takes keyword arguments');
  });

  test('the sandbox reaches nothing but the bound tools', async () => {
    const result = await run('result = [dir(studio), type(json), type(math)]');
    expect(result.result).toEqual([['echo', 'fails', 'get_place_info', 'hang'], 'module', 'module']);
    for (const code of ['load("os", "x")', 'import os', 'open("/etc/passwd")', 'result = process']) {
      expect((await run(code)).errors).toBeDefined();
    }
  });

  test('enforces step, memory, tool-call and output limits', async () => {
    const started = Date.now();
    const loop = await run('while True:\n  pass', echo, 60_000, { max_steps: 100_000 });
    expect(loop.errors?.message).toContain('too many steps');
    expect(Date.now() - started).toBeLessThan(5_000);
    const memory = await run('l = []\nfor i in range(100000):\n  l.append("x" * 1000)', echo, 60_000, { max_memory_bytes: 1 << 20 });
    expect(memory.errors?.message).toMatch(/resource limit/);
    const calls = await run('for i in range(5):\n  studio.echo()', echo, 60_000, { max_tool_calls: 3 });
    expect(calls.errors?.message).toContain('tool call limit exceeded');
    const big = await run('result = studio.echo()', async () => ({ kind: 'ok', text: JSON.stringify('x'.repeat(5000)) }), 60_000, { max_value_bytes: 1024 });
    expect(big.errors?.message).toContain('exceeds size limit');
    // The next run is unaffected.
    expect((await run('result = 1 + 1')).result).toBe(2);
  });

  test('times out while a tool call hangs, and aborts it', async () => {
    let signal: AbortSignal | undefined;
    const result = await run('studio.hang()\nresult = "after"', async (_tool, _args, runSignal) => {
      signal = runSignal;
      return new Promise(() => {});
    }, 100);
    expect(result.errors?.message).toContain('Code timed out after 100 ms');
    expect(signal?.aborted).toBe(true);
  });

  test('sleep waits inside the sandbox and is bounded by the timeout', async () => {
    const started = Date.now();
    const result = await run('sleep(0.05)\nresult = "woke"');
    expect(result.result).toBe('woke');
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    const long = await run('sleep(60)', echo, 100);
    expect(long.errors?.message).toContain('timed out');
  });

  test('runs execute calls concurrently in separate sandboxes', async () => {
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => run(`x = ${i}\nsleep(0.02)\nresult = x`)));
    expect(results.map((result) => result.result)).toEqual([0, 1, 2, 3]);
  });

  test('gather runs deferred calls in parallel, up to 16 at once, in order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const slow: ToolCall = async (tool, args) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return tool === 'fails' ? { kind: 'error', text: `bad ${String(args.i)}` } : { kind: 'ok', text: JSON.stringify(args.i) };
    };
    const started = Date.now();
    const result = await run(
      'calls = [studio.echo.defer(i=i) for i in range(32)] + [studio.fails.defer(i=99)]\nrs = gather(calls)\nresult = [len(rs), rs[0], rs[31], rs[32].error]',
      slow,
    );
    const elapsed = Date.now() - started;
    expect(result.errors).toBeUndefined();
    expect(result.result).toEqual([33, 0, 31, 'bad 99']);
    expect(result.failedToolCalls).toBe(1);
    expect(maxInFlight).toBe(16);
    // 33 calls of 20 ms take about 3 rounds in parallel, not 660 ms one by one.
    expect(elapsed).toBeLessThan(500);
    expect((await run('gather([1])')).errors?.message).toContain('studio.<tool>.defer');
    expect((await run('gather([studio.echo.defer() for i in range(5)])', echo, 5_000, { max_tool_calls: 4 })).errors?.message)
      .toContain('tool call limit exceeded');
  });

  test('a timeout stops a gather and aborts its calls', async () => {
    let aborted = 0;
    const result = await run('gather([studio.hang.defer() for i in range(3)])', async (_tool, _args, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted++; resolve({ kind: 'ok', text: '1' }); });
    }), 100);
    expect(result.errors?.message).toContain('Code timed out after 100 ms');
    expect(aborted).toBe(3);
  });

  test('returns the result as compact JSON', () => {
    expect(formatExecutionResult({ hasResult: true, result: { b: [1, 2], a: 'x' }, logs: [], serverKeys: ['studio'] }).text)
      .toBe('Execution completed successfully.\nReturn value: {"a":"x","b":[1,2]}');
  });

  test('exposes the four Bifrost meta-tools, and executeToolCode chains calls', async () => {
    const calls: string[] = [];
    const { client, close } = await connect(async (_tools, name, args) => {
      calls.push(name);
      if (name === 'get_place_info') return { content: [{ type: 'text', text: JSON.stringify({ placeId: 123, placeName: 'Run' }) }] };
      if (name === 'get_script_source') return { content: [{ type: 'text', text: JSON.stringify({ error: `missing ${String(args.instancePath)}` }) }], isError: true };
      throw new Error(`unexpected ${name}`);
    }, true);
    try {
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      expect(listed).toEqual(['listToolFiles', 'readToolFile', 'getToolDocs', 'executeToolCode']);

      expect(text(await client.callTool({ name: 'listToolFiles', arguments: {} }))).toContain('studio.pyi');
      expect(text(await client.callTool({ name: 'readToolFile', arguments: { fileName: 'servers/studio.pyi' } }))).toContain('def get_place_info(');
      expect(text(await client.callTool({ name: 'getToolDocs', arguments: { server: 'studio', tool: 'get_script_source' } }))).toContain('Returns:');

      const ok = await client.callTool({ name: 'executeToolCode', arguments: { code: 'p = studio.get_place_info()\nresult = p["placeId"]' } });
      expect(ok.isError).toBeFalsy();
      expect(text(ok)).toBe('Execution completed successfully.\nReturn value: 123');

      const failed = await client.callTool({ name: 'executeToolCode', arguments: { code: 'r = studio.get_script_source(instancePath="game.X")\nprint(r.error)' } });
      expect(failed.isError).toBeFalsy();
      expect(text(failed)).toContain('missing game.X');
      expect(text(failed)).toContain('1 nested tool call failed');

      const invalid = await client.callTool({ name: 'executeToolCode', arguments: { code: 'r = studio.get_script_source()\nresult = r.error' } });
      expect(text(invalid)).toContain('invalid arguments');

      const empty = await client.callTool({ name: 'executeToolCode', arguments: { code: 'x = 1' } });
      expect(empty.isError).toBe(true);
      expect(text(empty)).toContain('produced no data');

      const broken = await client.callTool({ name: 'executeToolCode', arguments: { code: 'result = undefined_name' } });
      expect(broken.isError).toBe(true);
      expect(text(broken)).toMatch(/^Execution (runtime|syntax) error:/);
      expect(text(broken)).toContain('Available server keys: studio');
      expect(calls).toEqual(['get_place_info', 'get_script_source']);
    } finally {
      await close();
    }
  });

  test('executeToolCode runs a gather batch against the tools in parallel', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { client, close } = await connect(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { content: [{ type: 'text', text: JSON.stringify({ placeId: 1 }) }] };
    }, true);
    try {
      const result = await client.callTool({ name: 'executeToolCode', arguments: { code: 'rs = gather([studio.get_place_info.defer() for i in range(40)])\nresult = len(rs)' } });
      expect(text(result)).toBe('Execution completed successfully.\nReturn value: 40');
      expect(maxInFlight).toBe(16);
    } finally {
      await close();
    }
  });

  test('tool binding level lists one file per tool', async () => {
    const { client, close } = await connect(async () => ({ content: [] }), true, { codeModeBindingLevel: 'tool' });
    try {
      const files = text(await client.callTool({ name: 'listToolFiles', arguments: {} }));
      expect(files).toContain('    get_script_source.pyi');
      const file = text(await client.callTool({ name: 'readToolFile', arguments: { fileName: 'servers/studio/get_script_source.pyi' } }));
      expect(file.match(/^def /gm)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test('cuts the tools/list payload by over 90%', async () => {
    const size = async (codeMode: boolean) => {
      const { client, close } = await connect(async () => ({ content: [] }), codeMode);
      try {
        return JSON.stringify((await client.listTools()).tools).length;
      } finally {
        await close();
      }
    };
    const full = await size(false);
    const code = await size(true);
    console.log(`tools/list JSON: ${full} chars full, ${code} chars code mode`);
    expect(code / full).toBeLessThan(0.1);
  });
});
