// Code Mode: expose the whole tool catalog through two tools, `search` and
// `execute`, instead of one MCP tool per Studio operation. The model searches
// for the TypeScript signatures it needs, then writes JavaScript that calls
// `studio.<tool>(input)` and returns only what matters. Design follows
// Cloudflare's "Code Mode" (https://blog.cloudflare.com/code-mode/) and its
// two-tool search/execute server (https://blog.cloudflare.com/code-mode-mcp/).
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import { CODE_MODE_RESULT_SCHEMAS } from './code-mode-results.js';
import { quickJSVariant } from './quickjs-variant.js';

type JsonSchema = Record<string, unknown>;

export interface CodeModeTool {
  name: string;
  description: string;
  inputSchema: object;
}

/** Most tool calls one `execute` runs at once; the plugin admits at most 128 active requests. */
export const CODE_MODE_MAX_PARALLEL_CALLS = 16;

export const CODE_MODE_INSTRUCTIONS = 'Code mode: Studio tools are not listed individually. Call search to get TypeScript signatures (several exact tool names separated by spaces return all of them in one call), then call execute with JavaScript that awaits studio.<tool_name>(input) and returns or console.logs only what you need. Batch: do a whole step in one execute. Chain dependent calls with await and run independent ones together with Promise.all (up to 16 run in parallel; Promise.allSettled keeps the other results when one fails). Use await sleep(ms) to wait, for example during a playtest. Tool names below are those studio methods.';

export function codeModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.ROBLOX_MCP_CODE_MODE ?? '');
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function docComment(text: unknown, indent: string): string {
  return typeof text === 'string' && text ? `${indent}/** ${text.replace(/\*\//g, '*\\/')} */\n` : '';
}

/** Renders the subset of JSON Schema the tool catalog uses as a TypeScript type. */
export function schemaToTs(schema: unknown, indent = ''): string {
  if (!schema || typeof schema !== 'object') return 'unknown';
  const s = schema as JsonSchema;
  if (Array.isArray(s.enum)) return s.enum.map((value) => JSON.stringify(value)).join(' | ');
  if ('const' in s) return JSON.stringify(s.const);
  const union = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(union)) return union.map((branch) => schemaToTs(branch, indent)).join(' | ');
  if (Array.isArray(s.type)) return s.type.map((type) => schemaToTs({ ...s, type }, indent)).join(' | ');

  switch (s.type) {
    case 'string': return 'string';
    case 'number':
    case 'integer': return 'number';
    case 'boolean': return 'boolean';
    case 'null': return 'null';
    case 'array': {
      const item = schemaToTs(s.items, indent);
      return /^[\w"]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
  }
  const properties = s.properties as Record<string, unknown> | undefined;
  if (!properties || Object.keys(properties).length === 0) {
    return s.type === 'object' || s.additionalProperties !== undefined ? 'Record<string, unknown>' : 'unknown';
  }
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const inner = `${indent}  `;
  const fields = Object.entries(properties).map(([name, child]) => {
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    const optional = required.has(name) ? '' : '?';
    return `${docComment((child as JsonSchema | undefined)?.description, inner)}${inner}${key}${optional}: ${schemaToTs(child, inner)};`;
  });
  return `{\n${fields.join('\n')}\n${indent}}`;
}

export function toolDeclaration(tool: CodeModeTool): string {
  const resultSchema = CODE_MODE_RESULT_SCHEMAS[tool.name];
  const result = resultSchema ? schemaToTs(resultSchema) : 'any';
  return `${docComment(tool.description, '')}${tool.name}(input: ${schemaToTs(tool.inputSchema)}): Promise<${result}>;`;
}

/** Keyword search over tool names and descriptions; an empty query lists every tool. */
export function searchTools(tools: readonly CodeModeTool[], query: string, limit = 8): string {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (terms.length === 0) {
    return tools.map((tool) => `${tool.name}: ${tool.description}`).join('\n');
  }
  // Exact tool names (space, comma or | separated) return exactly those signatures, ignoring `limit`.
  const words = query.split(/[\s,|]+/).filter(Boolean);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  if (words.length > 0 && words.every((word) => byName.has(word))) {
    const exact = [...new Set(words)].map((word) => byName.get(word)!);
    return `declare const studio: {\n${exact.map(toolDeclaration).join('\n\n')}\n};`;
  }
  const ranked = tools
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      const score = terms.reduce((sum, term) =>
        sum + (name.includes(term) ? 3 : 0) + (description.includes(term) ? 1 : 0), 0);
      return { tool, score: score + (words.includes(tool.name) ? 100 : 0) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit));
  if (ranked.length === 0) return `No tools match "${query}". Call search with an empty query to list every tool.`;
  return `declare const studio: {\n${ranked.map(({ tool }) => toolDeclaration(tool)).join('\n\n')}\n};`;
}

export interface CodeRunResult {
  result?: unknown;
  error?: string;
  logs: string[];
}

export interface RunCodeOptions {
  /** Longest stretch the code may run without awaiting; defaults to CODE_MODE_MAX_SYNC_MS. */
  maxSyncMs?: number;
  /** Heap the sandbox may allocate; defaults to CODE_MODE_MEMORY_LIMIT_BYTES. */
  memoryLimitBytes?: number;
}

/** Longest stretch code may run without awaiting, so a busy loop cannot stall the server. */
export const CODE_MODE_MAX_SYNC_MS = 10_000;
/** Heap one `execute` call may allocate inside the sandbox. */
export const CODE_MODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
// QuickJS checks this limit itself; larger values let deep recursion overflow
// the host's native stack first (measured: 512 KiB overflows, 256 KiB does not).
const MAX_STACK_BYTES = 192 * 1024;

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error && typeof error === 'object' && 'message' in error) {
    const { name, message } = error as { name?: unknown; message?: unknown };
    return `${typeof name === 'string' ? name : 'Error'}: ${String(message)}`;
  }
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

// Runs inside the sandbox before the model's code. It captures the host
// bridge functions, removes them from the global scope, and defines the
// `studio`, `console`, `sleep` and `setTimeout` globals the model sees.
function prelude(toolNames: ReadonlySet<string>): string {
  return `(() => {
  const hostCall = globalThis.__mcpCall, hostLog = globalThis.__mcpLog, hostSleep = globalThis.__mcpSleep;
  delete globalThis.__mcpCall; delete globalThis.__mcpLog; delete globalThis.__mcpSleep;
  const format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.name + ': ' + value.message;
    try { const text = JSON.stringify(value); return text === undefined ? String(value) : text; } catch { return String(value); }
  };
  const log = (...values) => { hostLog(values.map(format).join(' ')); };
  const studio = Object.create(null);
  for (const name of ${JSON.stringify([...toolNames])}) {
    studio[name] = (input = {}) => hostCall(name, JSON.stringify(input) ?? 'null')
      .then((text) => (text === undefined ? undefined : JSON.parse(text)));
  }
  const sleep = (ms) => hostSleep(Number(ms) || 0);
  const cancelled = new Set();
  let nextTimer = 1;
  globalThis.studio = Object.freeze(studio);
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
  globalThis.sleep = sleep;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = nextTimer++;
    sleep(ms).then(() => { if (!cancelled.delete(id) && typeof fn === 'function') fn(...args); });
    return id;
  };
  globalThis.clearTimeout = (id) => { cancelled.add(id); };
})();`;
}

/**
 * Runs model-written JavaScript in a QuickJS (WebAssembly) sandbox with only
 * `studio`, `console`, `sleep` and `setTimeout` in scope. Accepts either a
 * function body (`return await studio.x({})`) or an async arrow/function
 * expression, the shape Cloudflare's execute tool takes.
 *
 * The sandbox has no access to Node, the file system, the network or the
 * server's environment: tool calls cross the boundary as JSON strings. Each
 * run gets its own WebAssembly instance (about 3 ms to create), so a run that
 * fails badly cannot affect another. A run stops at `timeoutMs`, and any
 * stretch without an `await` stops at `maxSyncMs`, so a busy loop cannot hold
 * the server's event loop. When the run ends, `signal` is aborted so tool
 * calls still in flight can stop.
 */
export async function runCode(
  code: string,
  call: (name: string, input: unknown, signal: AbortSignal) => Promise<unknown>,
  toolNames: ReadonlySet<string>,
  timeoutMs: number,
  options: RunCodeOptions = {},
): Promise<CodeRunResult> {
  const maxSyncMs = options.maxSyncMs ?? CODE_MODE_MAX_SYNC_MS;
  const logs: string[] = [];
  const abort = new AbortController();
  const pending = new Set<QuickJSDeferredPromise>();
  const timers = new Set<NodeJS.Timeout>();
  // The time limit covers the caller's code, not loading the sandbox, which can
  // be slow the first time a process compiles the WebAssembly module.
  let deadline = Number.POSITIVE_INFINITY;
  let sliceStart = Date.now();
  let interruptReason: string | undefined;
  let closed = false;
  let fail: (message: string) => void = () => {};
  const failed = new Promise<{ fatal: string }>((resolve) => { fail = (message) => resolve({ fatal: message }); });

  const module = await newQuickJSWASMModuleFromVariant(quickJSVariant);
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(options.memoryLimitBytes ?? CODE_MODE_MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  runtime.setInterruptHandler(() => {
    const now = Date.now();
    if (now >= deadline) interruptReason = `Code timed out after ${timeoutMs} ms.`;
    else if (now - sliceStart > maxSyncMs) {
      interruptReason = `Code ran for ${maxSyncMs} ms without awaiting; split the work or await between steps.`;
    }
    return interruptReason !== undefined;
  });
  const context = runtime.newContext();

  const describe = (handle: QuickJSHandle): string => {
    if (interruptReason) return interruptReason;
    try {
      return errorText(context.dump(handle));
    } catch {
      return 'Error: the sandbox stopped unexpectedly.';
    }
  };
  const hostFailure = (error: unknown) => `Error: the sandbox stopped: ${errorText(error)}`;

  // Runs queued promise callbacks inside the sandbox. Uncatchable errors
  // (interrupts, out of memory) surface here and end the run.
  const pumpJobs = () => {
    sliceStart = Date.now();
    const jobs = runtime.executePendingJobs();
    if (jobs.error) {
      const message = describe(jobs.error);
      jobs.error.dispose();
      fail(message);
    }
  };

  // Host callbacks re-enter the sandbox; a failure there ends the run instead
  // of escaping as an unhandled rejection.
  const settle = (deferred: QuickJSDeferredPromise, apply: () => void) => {
    pending.delete(deferred);
    if (closed) return;
    try {
      apply();
      deferred.dispose();
      pumpJobs();
    } catch (error) {
      fail(hostFailure(error));
    }
  };

  const newDeferred = () => {
    const deferred = context.newPromise();
    pending.add(deferred);
    return deferred;
  };

  let timer: NodeJS.Timeout | undefined;
  try {
    context.newFunction('__mcpCall', (nameHandle, inputHandle) => {
      const name = context.getString(nameHandle);
      const inputText = context.getString(inputHandle);
      const deferred = newDeferred();
      Promise.resolve()
        .then(() => {
          if (!toolNames.has(name)) throw new Error(`Unknown tool: ${name}`);
          return call(name, JSON.parse(inputText) as unknown, abort.signal);
        })
        .then((value) => (value === undefined ? undefined : JSON.stringify(value)))
        .then(
          (text) => settle(deferred, () => {
            if (text === undefined) deferred.resolve();
            else context.newString(text).consume((handle) => deferred.resolve(handle));
          }),
          (error: unknown) => settle(deferred, () => {
            const shape = error instanceof Error
              ? { name: error.name, message: error.message }
              : { name: 'Error', message: errorText(error) };
            context.newError(shape).consume((handle) => deferred.reject(handle));
          }),
        );
      return deferred.handle;
    }).consume((fn) => context.setProp(context.global, '__mcpCall', fn));

    context.newFunction('__mcpLog', (lineHandle) => {
      logs.push(context.getString(lineHandle));
    }).consume((fn) => context.setProp(context.global, '__mcpLog', fn));

    context.newFunction('__mcpSleep', (msHandle) => {
      const ms = Math.max(0, Math.min(context.getNumber(msHandle), deadline - Date.now()));
      const deferred = newDeferred();
      const sleepTimer = setTimeout(() => {
        timers.delete(sleepTimer);
        settle(deferred, () => deferred.resolve());
      }, ms);
      timers.add(sleepTimer);
      return deferred.handle;
    }).consume((fn) => context.setProp(context.global, '__mcpSleep', fn));

    const setup = context.evalCode(prelude(toolNames), 'code-mode-prelude.js');
    if (setup.error) {
      const message = describe(setup.error);
      setup.error.dispose();
      return { error: message, logs };
    }
    setup.value.dispose();

    const source = /^\s*async\b/.test(code) ? `(${code})()` : `(async () => {\n${code}\n})()`;
    deadline = Date.now() + timeoutMs;
    sliceStart = Date.now();
    const evaluated = context.evalCode(source, 'code-mode.js');
    if (evaluated.error) {
      const message = describe(evaluated.error);
      evaluated.error.dispose();
      return { error: message, logs };
    }
    const settled = context.resolvePromise(evaluated.value);
    evaluated.value.dispose();
    pumpJobs();

    const timeout = new Promise<{ fatal: string }>((resolve) => {
      timer = setTimeout(() => resolve({ fatal: `Code timed out after ${timeoutMs} ms.` }), Math.max(0, deadline - Date.now()));
    });
    const outcome = await Promise.race([settled, failed, timeout]);
    if ('fatal' in outcome) return { error: outcome.fatal, logs };
    if (outcome.error) {
      const message = describe(outcome.error);
      outcome.error.dispose();
      return { error: message, logs };
    }
    const result: unknown = context.dump(outcome.value);
    outcome.value.dispose();
    return { result, logs };
  } catch (error) {
    // The sandbox itself failed (for example the host stack ran out inside WebAssembly).
    return { error: hostFailure(error), logs };
  } finally {
    clearTimeout(timer);
    closed = true;
    abort.abort(new Error('Code mode run ended.'));
    for (const pendingTimer of timers) clearTimeout(pendingTimer);
    for (const deferred of pending) {
      try { deferred.dispose(); } catch { /* the instance is discarded below */ }
    }
    pending.clear();
    try {
      context.dispose();
      runtime.dispose();
    } catch {
      // After out-of-memory or a host stack overflow QuickJS may refuse to free
      // cleanly. This run's WebAssembly instance is dropped either way.
    }
  }
}
