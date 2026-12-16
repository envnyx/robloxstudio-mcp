// Studio tools as Claude API (Messages API) tool definitions, for Anthropic
// models only. Two API features cut tokens and round trips here:
//
// - Tool search (tool_search_tool_bm25_20251119 / _regex_): every Studio tool is
//   sent with defer_loading, so only the few that Claude searches for enter its
//   context. https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
// - Programmatic tool calling: tools that list a code execution caller in
//   allowed_callers become async Python functions inside Claude's code execution
//   container, so one script can call many tools and only its printed output
//   reaches Claude's context.
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling
//
// Neither can be switched on by an MCP server: both live in the API request the
// client builds, which is why they come with their own session (session.ts).
import type Anthropic from '@anthropic-ai/sdk';
import { CODE_MODE_RESULT_SCHEMAS } from '../code-mode-results.js';
import type { ToolDefinition } from '../tools/definitions.js';

type BetaToolUnion = Anthropic.Beta.Messages.BetaToolUnion;
type BetaTool = Anthropic.Beta.Messages.BetaTool;
type JsonSchema = Record<string, unknown>;

/** The code execution caller named in allowed_callers and in programmatic tool_use blocks. */
export const CODE_EXECUTION_CALLER = 'code_execution_20260120' as const;

/**
 * How Studio tools may be called:
 * - `auto`: text-result tools take both direct and programmatic calls, so Claude
 *   writes a script only when a step has several calls or large results.
 * - `code`: text-result tools are callable only from code execution.
 * - `off`: no code execution tool; every tool is called directly.
 * Tools whose results carry images are always direct, because a programmatic
 * tool result may hold only text.
 */
export type ClaudeCallMode = 'auto' | 'code' | 'off';

/** `off` sends every tool definition up front. */
export type ClaudeToolSearch = 'bm25' | 'regex' | 'off';

/** Tools whose results include images (screenshots, thumbnails, contact sheets). */
export const CLAUDE_MEDIA_TOOLS: ReadonlySet<string> = new Set([
  'capture_device_matrix',
  'capture_screenshot',
  'capture_video',
  'get_asset_thumbnail',
]);

/**
 * Kept loaded so the commonest jobs need no search first (the docs suggest three
 * to five): reading and editing scripts, finding code, Creator Store search and Luau.
 */
export const CLAUDE_DEFAULT_ALWAYS_LOADED: readonly string[] = [
  'get_script_source',
  'edit_script_lines',
  'grep_scripts',
  'search_assets',
  'execute_luau',
];

export interface ClaudeToolOptions {
  callMode?: ClaudeCallMode;
  toolSearch?: ClaudeToolSearch;
  /** Tools sent without defer_loading; unknown names are ignored. */
  alwaysLoaded?: readonly string[];
  /** Set on every Studio tool when requests are streamed (see session.ts). */
  eagerInputStreaming?: boolean;
}

export interface ClaudeToolSet {
  tools: BetaToolUnion[];
  /** Studio tool name -> whether Claude may call it from code execution. */
  programmatic: ReadonlyMap<string, boolean>;
  deferred: ReadonlySet<string>;
}

const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** A compact, Python-flavoured rendering of a result schema, for tool descriptions. */
export function resultShape(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== 'object') return 'any';
  const s = schema as JsonSchema;
  if (Array.isArray(s.enum)) return s.enum.map((value) => JSON.stringify(value)).join(' | ');
  if ('const' in s) return s.const === true ? 'True' : s.const === false ? 'False' : JSON.stringify(s.const);
  const union = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(union)) return union.map((branch) => resultShape(branch, depth)).join(' | ');
  if (Array.isArray(s.type)) return s.type.map((type) => resultShape({ ...s, type }, depth)).join(' | ');
  switch (s.type) {
    case 'string': return 'str';
    case 'integer': return 'int';
    case 'number': return 'float';
    case 'boolean': return 'bool';
    case 'null': return 'None';
    case 'array': return `list[${resultShape(s.items, depth + 1)}]`;
  }
  const properties = s.properties as Record<string, unknown> | undefined;
  if (!properties || Object.keys(properties).length === 0 || depth > 4) return 'dict';
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const fields = Object.entries(properties).map(([name, child]) => {
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    return `${key}${required.has(name) ? '' : '?'}: ${resultShape(child, depth + 1)}`;
  });
  return `{${fields.join(', ')}}`;
}

/** The tool description Claude sees: what it does, then what its result looks like. */
export function claudeToolDescription(definition: ToolDefinition, media: boolean): string {
  const shape = CODE_MODE_RESULT_SCHEMAS[definition.name];
  const returns = media
    ? 'Returns a JSON object followed by image blocks.'
    : definition.name === 'get_roblox_docs'
      ? 'Returns documentation text.'
      : `Returns a JSON object${shape ? `: ${resultShape(shape)}` : ''}.`;
  return `${definition.description}\n\n${returns} A failed call returns JSON with "error" and "message" fields.`;
}

function inputSchema(definition: ToolDefinition): BetaTool['input_schema'] {
  const schema = definition.inputSchema as JsonSchema;
  if (schema.type !== 'object') {
    throw new Error(`${definition.name}: the Claude API needs an object input schema`);
  }
  return schema as BetaTool['input_schema'];
}

export function buildClaudeTools(definitions: readonly ToolDefinition[], options: ClaudeToolOptions = {}): ClaudeToolSet {
  const callMode = options.callMode ?? 'auto';
  const toolSearch = options.toolSearch ?? 'bm25';
  const names = new Set(definitions.map((definition) => definition.name));
  const alwaysLoaded = new Set((options.alwaysLoaded ?? CLAUDE_DEFAULT_ALWAYS_LOADED).filter((name) => names.has(name)));
  const programmatic = new Map<string, boolean>();
  const deferred = new Set<string>();

  const tools: BetaToolUnion[] = [];
  if (toolSearch === 'bm25') tools.push({ type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' });
  if (toolSearch === 'regex') tools.push({ type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' });
  if (callMode !== 'off') tools.push({ type: 'code_execution_20260521', name: 'code_execution' });

  for (const definition of definitions) {
    const media = CLAUDE_MEDIA_TOOLS.has(definition.name);
    const fromCode = callMode !== 'off' && !media;
    const allowedCallers: BetaTool['allowed_callers'] = !fromCode
      ? ['direct']
      : callMode === 'code'
        ? [CODE_EXECUTION_CALLER]
        : ['direct', CODE_EXECUTION_CALLER];
    const defer = toolSearch !== 'off' && !alwaysLoaded.has(definition.name);
    programmatic.set(definition.name, fromCode);
    if (defer) deferred.add(definition.name);
    tools.push({
      name: definition.name,
      description: claudeToolDescription(definition, media),
      input_schema: inputSchema(definition),
      ...(callMode !== 'off' ? { allowed_callers: allowedCallers } : {}),
      ...(defer ? { defer_loading: true } : {}),
      ...(options.eagerInputStreaming ? { eager_input_streaming: true } : {}),
    });
  }

  return { tools, programmatic, deferred };
}

/** Tool categories named in the system prompt, so searches use the right words. */
export const CLAUDE_TOOL_CATEGORIES = [
  'scripts (read, grep, edit, insert or delete lines, find and replace)',
  'instances and properties (search, project structure, attributes, selection, create/delete/move)',
  'Luau execution (edit mode, server and client runtime)',
  'playtests (solo, multiplayer, runtime logs, simulated mouse/keyboard input, character navigation)',
  'device and network simulation',
  'profiling and capture (script profiler, micro profiler, memory, screenshots, video)',
  'assets (Creator Store search, details, thumbnails, insert, upload, generate, rbxm import/export)',
  'monetization and experience settings',
  'Roblox docs and skills',
];
