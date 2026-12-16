import Anthropic from '@anthropic-ai/sdk';
import { formatTurnSummary, parseClaudeCliArgs } from '../claude-api/cli.js';
import { ClaudeStudioSession, type ClaudeSessionOptions } from '../claude-api/session.js';
import {
  buildClaudeTools,
  CLAUDE_DEFAULT_ALWAYS_LOADED,
  CLAUDE_MEDIA_TOOLS,
  CODE_EXECUTION_CALLER,
  resultShape,
} from '../claude-api/tools.js';
import { CODE_MODE_RESULT_SCHEMAS } from '../code-mode-results.js';
import { TOOL_DEFINITIONS } from '../tools/definitions.js';

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaTool = Anthropic.Beta.Messages.BetaTool;
type Body = Anthropic.Beta.Messages.MessageCreateParamsStreaming;

/** Content blocks of the n-th message of a request, loosely typed for assertions. */
const blocks = (body: Body, index: number) => body.messages[index].content as unknown as Array<Record<string, unknown>>;

function message(content: unknown[], stopReason: string, extra: Record<string, unknown> = {}): BetaMessage {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason: stopReason,
    stop_details: null,
    container: null,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
    ...extra,
  } as unknown as BetaMessage;
}

const direct = { type: 'direct' };
const fromCode = { type: CODE_EXECUTION_CALLER, tool_id: 'srvtoolu_1' };
const toolUse = (id: string, name: string, input: unknown, caller: unknown = direct) => ({ type: 'tool_use', id, name, input, caller });

/** A stand-in for client.beta.messages.stream that replays scripted responses. */
function fakeClient(responses: Array<BetaMessage | ((body: Body) => BetaMessage)>) {
  const bodies: Body[] = [];
  const client = {
    beta: {
      messages: {
        stream(body: Body, options?: { signal?: AbortSignal }) {
          bodies.push(structuredClone(body));
          const next = responses.shift();
          if (!next) throw new Error('no scripted response left');
          const reply = typeof next === 'function' ? next(body) : next;
          const listeners: Array<(delta: string) => void> = [];
          return {
            on(event: string, listener: (delta: string) => void) {
              if (event === 'text') listeners.push(listener);
              return this;
            },
            async finalMessage() {
              if (options?.signal?.aborted) throw new Anthropic.APIUserAbortError();
              for (const block of reply.content) {
                if (block.type === 'text') listeners.forEach((listener) => listener(block.text));
              }
              return reply;
            },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, bodies };
}

function session(responses: Parameters<typeof fakeClient>[0], invoke: ClaudeSessionOptions['invoke'], extra: Partial<ClaudeSessionOptions> = {}) {
  const fake = fakeClient(responses);
  const notices: string[] = [];
  const s = new ClaudeStudioSession({
    client: fake.client,
    definitions: TOOL_DEFINITIONS,
    invoke,
    ...extra,
    events: { notice: (text) => notices.push(text), ...extra.events },
  });
  return { session: s, bodies: fake.bodies, notices };
}

const studioTool = (tools: ReturnType<typeof buildClaudeTools>['tools'], name: string) =>
  tools.find((tool) => 'name' in tool && tool.name === name && !('type' in tool && tool.type)) as BetaTool;

describe('Claude API tool set', () => {
  it('defers every Studio tool except the always-loaded ones and adds tool search and code execution', () => {
    const set = buildClaudeTools(TOOL_DEFINITIONS, { eagerInputStreaming: true });
    expect(set.tools[0]).toEqual({ type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' });
    expect(set.tools[1]).toEqual({ type: 'code_execution_20260521', name: 'code_execution' });
    expect(set.tools).toHaveLength(TOOL_DEFINITIONS.length + 2);

    for (const definition of TOOL_DEFINITIONS) {
      const tool = studioTool(set.tools, definition.name);
      expect(tool.input_schema.type).toBe('object');
      expect(tool.eager_input_streaming).toBe(true);
      expect(tool.cache_control).toBeUndefined();
      expect(Boolean(tool.defer_loading)).toBe(!CLAUDE_DEFAULT_ALWAYS_LOADED.includes(definition.name));
      expect(tool.allowed_callers).toEqual(CLAUDE_MEDIA_TOOLS.has(definition.name)
        ? ['direct']
        : ['direct', CODE_EXECUTION_CALLER]);
    }
    expect(set.deferred.size).toBe(TOOL_DEFINITIONS.length - CLAUDE_DEFAULT_ALWAYS_LOADED.length);
    expect(set.programmatic.get('capture_screenshot')).toBe(false);
    expect(set.programmatic.get('get_script_source')).toBe(true);
  });

  it('describes each result so code can parse it', () => {
    const set = buildClaudeTools(TOOL_DEFINITIONS);
    const description = studioTool(set.tools, 'get_script_source').description!;
    expect(description).toContain('Returns a JSON object: {path: str, className: str, lineCount: float');
    expect(description).toContain('revision?: str');
    expect(description).toContain('A failed call returns JSON with "error" and "message" fields.');
    expect(studioTool(set.tools, 'capture_screenshot').description).toContain('followed by image blocks');
    expect(resultShape(CODE_MODE_RESULT_SCHEMAS.edit_script_lines)).toContain(' | ');
  });

  it('supports code-only calls, direct-only calls and no tool search', () => {
    const codeOnly = buildClaudeTools(TOOL_DEFINITIONS, { callMode: 'code' });
    expect(studioTool(codeOnly.tools, 'grep_scripts').allowed_callers).toEqual([CODE_EXECUTION_CALLER]);
    expect(studioTool(codeOnly.tools, 'get_asset_thumbnail').allowed_callers).toEqual(['direct']);

    const plain = buildClaudeTools(TOOL_DEFINITIONS, { callMode: 'off', toolSearch: 'off' });
    expect(plain.tools).toHaveLength(TOOL_DEFINITIONS.length);
    expect(plain.tools.every((tool) => !('allowed_callers' in tool) && !('defer_loading' in tool))).toBe(true);

    const regex = buildClaudeTools(TOOL_DEFINITIONS, { toolSearch: 'regex', alwaysLoaded: ['get_place_info', 'nope'] });
    expect(regex.tools[0]).toEqual({ type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' });
    expect(regex.deferred.has('get_place_info')).toBe(false);
    expect(regex.deferred.size).toBe(TOOL_DEFINITIONS.length - 1);
  });

  it('keeps the up-front tool definitions small', () => {
    const set = buildClaudeTools(TOOL_DEFINITIONS);
    const loaded = set.tools.filter((tool) => !('defer_loading' in tool && tool.defer_loading));
    const all = JSON.stringify(set.tools).length;
    expect(JSON.stringify(loaded).length).toBeLessThan(all * 0.25);
  });
});

describe('Claude API session', () => {
  beforeEach(() => {
    // Failed tool calls are logged by publicToolErrorBody.
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('builds the request with adaptive thinking, effort, caching and refusal fallbacks', () => {
    const { session: s } = session([], async () => ({}));
    const body = s.requestBody();
    expect(body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 64_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      stream: true,
    });
    expect(body.container).toBeUndefined();
    const system = (body.system as Array<{ text: string }>)[0].text;
    expect(system).toContain('tool search tool');
    expect(system).toContain('asyncio.gather');
    expect(system).toContain('json.loads');

    const { session: plain } = session([], async () => ({}), { fallbacks: false, effort: 'low', model: 'claude-sonnet-5-5', callMode: 'off' });
    const plainBody = plain.requestBody();
    expect(plainBody).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'low' } });
    expect(plainBody.betas).toBeUndefined();
    expect(plainBody.fallbacks).toBeUndefined();
    expect((plainBody.system as Array<{ text: string }>)[0].text).not.toContain('asyncio');
  });

  it('runs a direct call and returns its JSON result', async () => {
    const invoke = jest.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify({ placeId: 42, name: 'Obby' }) }] }));
    const texts: string[] = [];
    const { session: s, bodies } = session([
      message([{ type: 'text', text: 'Checking. ' }, toolUse('toolu_1', 'get_place_info', {})], 'tool_use'),
      message([{ type: 'text', text: 'It is Obby.' }], 'end_turn'),
    ], invoke, { events: { text: (delta) => texts.push(delta) } });

    const summary = await s.send('Which place is open?');
    expect(invoke).toHaveBeenCalledWith('get_place_info', {}, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(summary).toMatchObject({ requests: 2, directCalls: 1, programmaticCalls: 0, kept: true, stopReason: 'end_turn' });
    expect(summary.inputTokens).toBe(200);
    expect(summary.cacheReadTokens).toBe(100);
    expect(texts.join('')).toBe('Checking. It is Obby.');
    const result = bodies[1].messages[2];
    expect(result.role).toBe('user');
    expect(result.content).toEqual([{
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: [{ type: 'text', text: JSON.stringify({ placeId: 42, name: 'Obby' }) }],
    }]);
    expect(s.messages).toHaveLength(4);
  });

  it('answers programmatic calls with text only, keeps the container and drops images', async () => {
    const scripts: string[] = [];
    const invoke = jest.fn(async (name: string) => (name === 'get_place_info'
      ? { content: [{ type: 'text', text: '{"placeId":1}' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }
      : { content: [{ type: 'text', text: '{"path":"game.Workspace.Script","source":"1: print(1)","lineCount":1,"className":"Script"}' }] }));
    const { session: s, bodies } = session([
      message([
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'code_execution', input: { code: 'import asyncio\nr = await asyncio.gather(...)' } },
        toolUse('toolu_a', 'get_script_source', { instancePath: 'game.Workspace.Script' }, fromCode),
        toolUse('toolu_b', 'get_place_info', {}, fromCode),
      ], 'tool_use', { container: { id: 'container_1', expires_at: '2026-12-16T00:00:00Z' } }),
      message([{ type: 'text', text: 'Done.' }], 'end_turn'),
    ], invoke, { events: { script: (code) => scripts.push(code) } });

    const summary = await s.send('Read the script');
    expect(summary).toMatchObject({ programmaticCalls: 2, directCalls: 0, requests: 2 });
    expect(scripts).toEqual(['import asyncio\nr = await asyncio.gather(...)']);
    expect(bodies[1].container).toBe('container_1');
    const results = blocks(bodies[1], 2);
    expect(results.map((block) => block.type)).toEqual(['tool_result', 'tool_result']);
    expect(results[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_a',
      content: '{"path":"game.Workspace.Script","source":"1: print(1)","lineCount":1,"className":"Script"}',
    });
    expect(results[1].content).toBe('{"placeId":1}\n[1 image or media block(s) omitted: call get_place_info directly to see them]');
    expect(results.every((block) => block.is_error === undefined)).toBe(true);
  });

  it('passes images back on direct calls', async () => {
    const { session: s, bodies } = session([
      message([toolUse('toolu_1', 'capture_screenshot', {})], 'tool_use'),
      message([{ type: 'text', text: 'ok' }], 'end_turn'),
    ], async () => ({ content: [{ type: 'text', text: '{"success":true}' }, { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }] }));
    await s.send('screenshot');
    const result = blocks(bodies[1], 2)[0];
    expect(result.content).toEqual([
      { type: 'text', text: '{"success":true}' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
    ]);
  });

  it('reports failures as error results without throwing', async () => {
    const invoke = jest.fn(async () => { throw new Error('Studio is not connected'); });
    const { session: s, bodies } = session([
      message([
        toolUse('toolu_1', 'get_place_info', {}),
        toolUse('toolu_2', 'get_place_info', {}, fromCode),
        toolUse('toolu_3', 'no_such_tool', {}),
      ], 'tool_use'),
      message([{ type: 'text', text: 'Studio is closed.' }], 'end_turn'),
    ], invoke);
    await s.send('place?');
    const [directResult, codeResult, unknown] = blocks(bodies[1], 2);
    expect(directResult.is_error).toBe(true);
    expect(JSON.parse((directResult.content as Array<{ text: string }>)[0].text)).toEqual({ error: 'tool_failed', message: 'Studio is not connected' });
    expect(codeResult.is_error).toBeUndefined();
    expect(JSON.parse(codeResult.content as string)).toEqual({ error: 'tool_failed', message: 'Studio is not connected' });
    expect(JSON.parse((unknown.content as Array<{ text: string }>)[0].text).error).toBe('unknown_tool');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('validates inputs before running a tool', async () => {
    const invoke = jest.fn(async () => ({}));
    const { session: s, bodies } = session([
      message([toolUse('toolu_1', 'get_script_source', { instancePath: 123 })], 'tool_use'),
      message([{ type: 'text', text: 'retrying' }], 'end_turn'),
    ], invoke);
    await s.send('read');
    expect(invoke).not.toHaveBeenCalled();
    const result = (blocks(bodies[1], 2))[0];
    expect(result.is_error).toBe(true);
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.error).toBe('invalid_input');
    expect(body.INVALID_JSON).toBe('{"instancePath":123}');
  });

  it('runs up to 16 calls at once and keeps result order', async () => {
    let active = 0;
    let maxActive = 0;
    const invoke = jest.fn(async (_name: string, args: Record<string, unknown>) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { content: [{ type: 'text', text: JSON.stringify({ path: args.instancePath }) }] };
    });
    const calls = Array.from({ length: 40 }, (_, i) => toolUse(`toolu_${i}`, 'get_script_source', { instancePath: `game.S${i}` }, fromCode));
    const { session: s, bodies } = session([
      message(calls, 'tool_use', { container: { id: 'c', expires_at: '' } }),
      message([{ type: 'text', text: 'ok' }], 'end_turn'),
    ], invoke);
    await s.send('read all');
    expect(maxActive).toBe(16);
    const results = blocks(bodies[1], 2) as Array<{ tool_use_id: string; content: string }>;
    expect(results.map((result) => result.tool_use_id)).toEqual(calls.map((call) => call.id));
    expect(JSON.parse(results[39].content)).toEqual({ path: 'game.S39' });
  });

  it('continues a paused turn without a new user message', async () => {
    const { session: s, bodies } = session([
      message([{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'tool_search_tool_bm25', input: { query: 'playtest' } }], 'pause_turn'),
      message([{ type: 'text', text: 'done' }], 'end_turn'),
    ], async () => ({}));
    const searches: string[] = [];
    (s as unknown as { options: ClaudeSessionOptions }).options.events = { toolSearch: (query) => searches.push(query) };
    const summary = await s.send('start a playtest');
    expect(searches).toEqual(['playtest']);
    expect(summary.searches).toBe(1);
    expect(bodies[1].messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('discards a refused turn and never runs its tools', async () => {
    const invoke = jest.fn(async () => ({}));
    const { session: s, notices } = session([
      message([toolUse('toolu_1', 'get_place_info', {})], 'refusal', { stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } }),
    ], invoke);
    const summary = await s.send('something');
    expect(summary.kept).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(s.messages).toHaveLength(0);
    expect(notices[0]).toContain('(cyber)');
  });

  it('discards a turn cut off at max_tokens in a tool call', async () => {
    const invoke = jest.fn(async () => ({}));
    const { session: s } = session([message([toolUse('toolu_1', 'set_script_source', { instancePath: 'x' })], 'max_tokens')], invoke);
    expect((await s.send('write')).kept).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(s.messages).toHaveLength(0);
  });

  it('rolls back a cancelled turn and drops the container', async () => {
    const controller = new AbortController();
    const invoke = jest.fn(async (_name: string, _args: Record<string, unknown>, context: { signal: AbortSignal }) => {
      controller.abort();
      return new Promise((_resolve, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const { session: s, notices } = session([
      message([toolUse('toolu_1', 'get_place_info', {}, fromCode)], 'tool_use', { container: { id: 'c1', expires_at: '' } }),
    ], invoke);
    s.container = 'c0';
    const summary = await s.send('go', controller.signal);
    expect(summary.kept).toBe(false);
    expect(s.messages).toHaveLength(0);
    expect(s.container).toBeUndefined();
    expect(notices[0]).toContain('Cancelled');
  });

  it('times out slow calls from code with an error Claude can act on', async () => {
    const { session: s, bodies } = session([
      message([toolUse('toolu_1', 'solo_playtest', { action: 'start' }, fromCode)], 'tool_use'),
      message([{ type: 'text', text: 'ok' }], 'end_turn'),
    ], () => new Promise(() => {}), { programmaticTimeoutMs: 30 });
    await s.send('playtest');
    const result = (blocks(bodies[1], 2) as Array<{ content: string }>)[0];
    expect(JSON.parse(result.content).error).toBe('timeout');
  });
});

describe('claude command line', () => {
  it('parses options and ignores MCP-only flags', () => {
    expect(parseClaudeCliArgs(['--effort', 'xhigh', '--calls', 'code', '--tool-search', 'regex', '--no-fallback', '--auto-install-plugin', '--plugin-path', 'x', 'list', 'scripts'])).toMatchObject({
      effort: 'xhigh',
      callMode: 'code',
      toolSearch: 'regex',
      fallbacks: false,
      prompt: 'list scripts',
    });
    expect(parseClaudeCliArgs(['--always-load', 'a, b']).alwaysLoaded).toEqual(['a', 'b']);
    expect(() => parseClaudeCliArgs(['--effort', 'huge'])).toThrow('--effort must be one of');
    expect(() => parseClaudeCliArgs(['--model'])).toThrow('--model needs a value');
    expect(() => parseClaudeCliArgs(['--nope'])).toThrow('Unknown option --nope');
  });

  it('summarizes a turn', () => {
    expect(formatTurnSummary({
      stopReason: 'end_turn', requests: 3, inputTokens: 1200, cacheReadTokens: 10_000, cacheWriteTokens: 500,
      outputTokens: 900, directCalls: 1, programmaticCalls: 6, searches: 2, kept: true,
    })).toBe('3 requests · 11.7k input (10.0k cached) · 900 output · 7 Studio calls, 6 from code · 2 tool searches');
  });
});
