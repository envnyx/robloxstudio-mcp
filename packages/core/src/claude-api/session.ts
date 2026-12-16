// A conversation with Claude through the Messages API, with Roblox Studio tools
// run in this process. It sends the tool set from tools.ts (tool search plus
// programmatic tool calling), runs each tool_use block Claude returns, whether
// Claude called it directly or from code execution, and loops until the turn ends.
import Anthropic from '@anthropic-ai/sdk';
import { fromJsonSchema, type CallToolResult } from '@modelcontextprotocol/server';
import { normalizeToolResult, publicToolErrorBody, serverInstructions, type ToolInvocationContext } from '../mcp-runtime.js';
import type { ToolDefinition } from '../tools/definitions.js';
import {
  buildClaudeTools,
  CLAUDE_TOOL_CATEGORIES,
  type ClaudeCallMode,
  type ClaudeToolSearch,
  type ClaudeToolSet,
} from './tools.js';

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;
type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type BetaImageBlockParam = Anthropic.Beta.Messages.BetaImageBlockParam;
type BetaTextBlockParam = Anthropic.Beta.Messages.BetaTextBlockParam;
type StreamParams = Anthropic.Beta.Messages.MessageCreateParamsStreaming;

export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5';
export const CLAUDE_DEFAULT_EFFORT: ClaudeEffort = 'high';
/** Studio calls run at once per response; the plugin admits at most 128 active requests. */
export const CLAUDE_MAX_PARALLEL_CALLS = 16;
/**
 * A programmatic call that gets no result within about 4 minutes raises
 * TimeoutError inside Claude's code, so this client gives up a little sooner and
 * answers with an error Claude can act on.
 */
export const CLAUDE_PROGRAMMATIC_TIMEOUT_MS = 230_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export interface ClaudeSessionEvents {
  /** Streamed answer text. */
  text?(delta: string): void;
  /** Claude ran the tool search tool. */
  toolSearch?(query: string): void;
  /** Claude started a code execution script (programmatic tool calls follow). */
  script?(code: string): void;
  toolCall?(call: { name: string; programmatic: boolean }): void;
  toolResult?(result: { name: string; programmatic: boolean; ok: boolean; ms: number }): void;
  /** Things the person should know: refusals, truncation, discarded turns. */
  notice?(message: string): void;
}

export interface ClaudeSessionOptions {
  client: Anthropic;
  definitions: readonly ToolDefinition[];
  invoke: (name: string, args: Record<string, unknown>, context: ToolInvocationContext) => Promise<unknown>;
  model?: string;
  effort?: ClaudeEffort;
  callMode?: ClaudeCallMode;
  toolSearch?: ClaudeToolSearch;
  alwaysLoaded?: readonly string[];
  /** Server-side refusal fallbacks (beta); on by default. */
  fallbacks?: boolean;
  maxTokens?: number;
  /** Requests one turn may send before it stops; a guard against runaway loops. */
  maxRequestsPerTurn?: number;
  programmaticTimeoutMs?: number;
  events?: ClaudeSessionEvents;
}

export interface ClaudeTurnSummary {
  stopReason: string | null;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  directCalls: number;
  programmaticCalls: number;
  searches: number;
  /** False when the turn was discarded (cancelled, failed, or cut off mid tool call). */
  kept: boolean;
}

interface ToolOutcome {
  text: string;
  images: BetaImageBlockParam[];
  dropped: number;
  isError: boolean;
}

export function claudeSystemPrompt(definitions: readonly ToolDefinition[], set: ClaudeToolSet, callMode: ClaudeCallMode): string {
  const parts = [
    'You work in Roblox Studio through the robloxstudio-mcp Studio tools. ' + serverInstructions(definitions),
  ];
  if (set.deferred.size > 0) {
    parts.push(
      `Most Studio tools load only when you search for them with the tool search tool. They cover: ${CLAUDE_TOOL_CATEGORIES.join('; ')}.`,
    );
  }
  if (callMode !== 'off') {
    parts.push(
      'Studio tools that allow code execution are async Python functions in code_execution. Each takes one dict of arguments and returns a JSON string: parse it with json.loads. '
      + (callMode === 'auto'
        ? 'Call a tool directly for a single small lookup. When a step needs several calls, or a result is large, write one script instead: '
        : 'Call them from a script: ')
      + `run independent calls together with asyncio.gather (Studio runs up to ${CLAUDE_MAX_PARALLEL_CALLS} at once), filter in code and print only what you need. `
      + 'A failed call returns JSON with an "error" field instead of raising. Tools that return images (screenshots, thumbnails, capture_video, capture_device_matrix) are called directly.',
    );
  }
  return parts.join('\n\n');
}

function emptySummary(): ClaudeTurnSummary {
  return {
    stopReason: null,
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    directCalls: 0,
    programmaticCalls: 0,
    searches: 0,
    kept: true,
  };
}

function isProgrammatic(block: BetaToolUseBlock): boolean {
  return typeof block.caller?.type === 'string' && block.caller.type.startsWith('code_execution');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Turns an MCP-style tool result into text plus Claude API image blocks. */
export function toolOutcome(result: CallToolResult): ToolOutcome {
  const images: BetaImageBlockParam[] = [];
  const texts: string[] = [];
  let dropped = 0;
  for (const block of result.content) {
    if (block.type === 'text') texts.push(block.text);
    else if (block.type === 'image' && IMAGE_TYPES.has(block.mimeType)) {
      images.push({
        type: 'image',
        source: { type: 'base64', media_type: block.mimeType as 'image/png', data: block.data },
      });
    } else dropped++;
  }
  const text = result.structuredContent !== undefined
    ? JSON.stringify(result.structuredContent)
    : texts.join('\n');
  return { text, images, dropped, isError: result.isError === true };
}

export class ClaudeStudioSession {
  readonly messages: BetaMessageParam[] = [];
  container: string | undefined;
  readonly toolSet: ClaudeToolSet;
  readonly system: string;
  private readonly options: ClaudeSessionOptions;
  private readonly callMode: ClaudeCallMode;
  private readonly definitions: Map<string, ToolDefinition>;
  private readonly validators = new Map<string, ReturnType<typeof fromJsonSchema<Record<string, unknown>>>>();

  constructor(options: ClaudeSessionOptions) {
    this.options = options;
    this.callMode = options.callMode ?? 'auto';
    this.definitions = new Map(options.definitions.map((definition) => [definition.name, definition]));
    this.toolSet = buildClaudeTools(options.definitions, {
      callMode: this.callMode,
      toolSearch: options.toolSearch,
      alwaysLoaded: options.alwaysLoaded,
      eagerInputStreaming: true,
    });
    this.system = claudeSystemPrompt(options.definitions, this.toolSet, this.callMode);
  }

  /** The request body for the conversation as it stands. */
  requestBody(): StreamParams {
    const fallbacks = this.options.fallbacks ?? true;
    return {
      model: this.options.model ?? CLAUDE_DEFAULT_MODEL,
      max_tokens: this.options.maxTokens ?? 64_000,
      system: [{ type: 'text', text: this.system }],
      messages: this.messages,
      tools: this.toolSet.tools,
      thinking: { type: 'adaptive' },
      output_config: { effort: this.options.effort ?? CLAUDE_DEFAULT_EFFORT },
      // Caches the stable prefix (tools, system, earlier turns) across requests.
      cache_control: { type: 'ephemeral' },
      ...(this.container ? { container: this.container } : {}),
      ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
      stream: true,
    };
  }

  /**
   * Sends one user message and runs the turn to its end. On cancel or failure
   * the turn is removed from the history (changes already made in Studio stay).
   */
  async send(text: string, signal?: AbortSignal): Promise<ClaudeTurnSummary> {
    const checkpoint = this.messages.length;
    const summary = emptySummary();
    const discard = (reason: string) => {
      this.messages.length = checkpoint;
      // A paused script may still wait in the old container; start a new one.
      this.container = undefined;
      summary.kept = false;
      this.options.events?.notice?.(reason);
    };
    this.messages.push({ role: 'user', content: text });

    try {
      const limit = this.options.maxRequestsPerTurn ?? 200;
      while (summary.requests < limit) {
        const message = await this.request(signal);
        summary.requests++;
        summary.stopReason = message.stop_reason;
        summary.inputTokens += message.usage.input_tokens;
        summary.outputTokens += message.usage.output_tokens;
        summary.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0;
        summary.cacheWriteTokens += message.usage.cache_creation_input_tokens ?? 0;
        if (message.container?.id) this.container = message.container.id;
        this.report(message, summary);

        const calls = message.content.filter((block): block is BetaToolUseBlock => block.type === 'tool_use');
        if (message.stop_reason === 'refusal') {
          const details = message.stop_details;
          discard(`Claude declined this request${details?.category ? ` (${details.category})` : ''}${details?.explanation ? `: ${details.explanation}` : '.'}`);
          return summary;
        }
        if (message.stop_reason === 'max_tokens' && calls.length > 0) {
          discard('The reply hit max_tokens in the middle of a tool call, so the turn was discarded. Ask again, perhaps in smaller steps.');
          return summary;
        }

        this.messages.push({ role: 'assistant', content: message.content });
        if (message.stop_reason === 'pause_turn') continue;
        if (message.stop_reason !== 'tool_use' || calls.length === 0) {
          if (message.stop_reason === 'max_tokens') this.options.events?.notice?.('The reply was cut off at max_tokens.');
          return summary;
        }

        const results = await this.runCalls(calls, summary, signal);
        // Answers to programmatic calls must be the only blocks in the message.
        this.messages.push({ role: 'user', content: results });
      }
      discard(`Stopped after ${limit} requests in one turn.`);
      return summary;
    } catch (error) {
      discard(signal?.aborted
        ? 'Cancelled. This turn was removed from the conversation; changes already made in Studio stay.'
        : `This turn failed and was removed from the conversation: ${error instanceof Error ? error.message : String(error)}`);
      if (signal?.aborted) return summary;
      throw error;
    }
  }

  private async request(signal?: AbortSignal): Promise<BetaMessage> {
    // With eager input streaming the SDK can fail to parse a tool input at all;
    // re-issue that request a couple of times, but never retry API errors.
    for (let attempt = 0; ; attempt++) {
      const stream = this.options.client.beta.messages.stream(this.requestBody(), { signal });
      stream.on('text', (delta) => this.options.events?.text?.(delta));
      try {
        return await stream.finalMessage();
      } catch (error) {
        if (error instanceof Anthropic.APIError || signal?.aborted || attempt >= 2) throw error;
        this.options.events?.notice?.('A tool input could not be parsed; asking again.');
      }
    }
  }

  private report(message: BetaMessage, summary: ClaudeTurnSummary): void {
    for (const block of message.content) {
      if (block.type !== 'server_tool_use') continue;
      const input = asRecord(block.input) ?? {};
      if (block.name.startsWith('tool_search_tool')) {
        summary.searches++;
        this.options.events?.toolSearch?.(String(input.query ?? input.pattern ?? ''));
      } else if (block.name === 'code_execution' || block.name === 'bash_code_execution') {
        this.options.events?.script?.(String(input.code ?? input.command ?? ''));
      }
    }
  }

  private async runCalls(calls: BetaToolUseBlock[], summary: ClaudeTurnSummary, signal?: AbortSignal): Promise<BetaToolResultBlockParam[]> {
    const results: BetaToolResultBlockParam[] = new Array(calls.length);
    let next = 0;
    const worker = async () => {
      while (next < calls.length) {
        const index = next++;
        results[index] = await this.runCall(calls[index], summary, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CLAUDE_MAX_PARALLEL_CALLS, calls.length) }, worker));
    return results;
  }

  private async runCall(block: BetaToolUseBlock, summary: ClaudeTurnSummary, signal?: AbortSignal): Promise<BetaToolResultBlockParam> {
    const programmatic = isProgrammatic(block);
    if (programmatic) summary.programmaticCalls++;
    else summary.directCalls++;
    this.options.events?.toolCall?.({ name: block.name, programmatic });
    const started = Date.now();
    const outcome = await this.execute(block, programmatic, signal);
    if (signal?.aborted) throw new Error('cancelled');
    this.options.events?.toolResult?.({ name: block.name, programmatic, ok: !outcome.isError, ms: Date.now() - started });

    if (programmatic) {
      // Programmatic results may hold only text; errors stay as data for the script.
      const note = outcome.images.length + outcome.dropped > 0
        ? `\n[${outcome.images.length + outcome.dropped} image or media block(s) omitted: call ${block.name} directly to see them]`
        : '';
      return { type: 'tool_result', tool_use_id: block.id, content: `${outcome.text}${note}` };
    }
    const content: Array<BetaTextBlockParam | BetaImageBlockParam> = [{ type: 'text', text: outcome.text || '(no output)' }, ...outcome.images];
    return {
      type: 'tool_result',
      tool_use_id: block.id,
      content,
      ...(outcome.isError ? { is_error: true } : {}),
    };
  }

  private async execute(block: BetaToolUseBlock, programmatic: boolean, signal?: AbortSignal): Promise<ToolOutcome> {
    const fail = (body: Record<string, unknown>): ToolOutcome => ({ text: JSON.stringify(body), images: [], dropped: 0, isError: true });
    const definition = this.definitions.get(block.name);
    if (!definition) return fail({ error: 'unknown_tool', message: `No Studio tool named ${block.name}.` });

    // Inputs stream unvalidated (eager input streaming) and programmatic inputs
    // come from code, so check every input against the tool's schema first.
    let validator = this.validators.get(block.name);
    if (!validator) {
      validator = fromJsonSchema<Record<string, unknown>>(definition.inputSchema as Record<string, unknown>);
      this.validators.set(block.name, validator);
    }
    const checked = await validator['~standard'].validate(block.input ?? {});
    if (checked.issues) {
      return fail({
        error: 'invalid_input',
        message: checked.issues.map((issue) => issue.message).join('; ').slice(0, 500),
        INVALID_JSON: JSON.stringify(block.input ?? null).slice(0, 2000),
      });
    }

    const timeoutMs = programmatic ? this.options.programmaticTimeoutMs ?? CLAUDE_PROGRAMMATIC_TIMEOUT_MS : undefined;
    const signals = [signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined].filter((s): s is AbortSignal => !!s);
    const callSignal = signals.length > 0 ? AbortSignal.any(signals) : new AbortController().signal;
    try {
      const raw = await new Promise<unknown>((resolve, reject) => {
        // Tools that ignore the signal are not waited for once it fires.
        const onAbort = () => reject(callSignal.reason ?? new Error('aborted'));
        if (callSignal.aborted) return onAbort();
        callSignal.addEventListener('abort', onAbort, { once: true });
        this.options.invoke(block.name, checked.value, { signal: callSignal }).then(resolve, reject)
          .finally(() => callSignal.removeEventListener('abort', onAbort));
      });
      return toolOutcome(normalizeToolResult(raw, 'modern'));
    } catch (error) {
      if (signal?.aborted) return fail({ error: 'cancelled', message: 'Cancelled by the user.' });
      if (callSignal.aborted) {
        return fail({
          error: 'timeout',
          message: `${block.name} did not finish within ${Math.round((timeoutMs ?? 0) / 1000)} s, the limit for calls from code. It may still be running in Studio; call it directly for long operations.`,
        });
      }
      return fail(publicToolErrorBody(block.name, error));
    }
  }
}
