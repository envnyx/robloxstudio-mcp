import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type McpHttpHandler,
  type McpRequestContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { MultiplayerGroupInUseError, RequestFailure, RoutingFailure, StudioOperationError } from './bridge-service.js';
import {
  CODE_MODE_INSTRUCTIONS,
  codeModeBindingLevel,
  codeModeEnabled,
  codeModeLimits,
  formatExecutionResult,
  getToolDocs,
  listToolFiles,
  listToolFilesDescription,
  readToolFile,
  runCode,
  type CodeModeBindingLevel,
  type CodeModeCatalog,
  type CodeModeLimits,
  type ToolOutcome,
} from './code-mode.js';
import { registerResourceHandlers } from './mcp-compat.js';
import { OpenCloudOperationError } from './opencloud-client.js';
import { StudioLaunchPreDispatchError } from './studio-instance-manager.js';
import type { RobloxStudioTools } from './tools/index.js';
import { ReferenceUploadError } from './tools/reference-uploads.js';
import type { ToolDefinition } from './tools/definitions.js';

export type ProtocolEra = McpRequestContext['era'];

export interface ToolInvocationContext {
  signal: AbortSignal;
}

export interface McpRuntimeConfig {
  name: string;
  version: string;
  tools: ToolDefinition[];
}

export interface McpRuntimeOptions {
  config: McpRuntimeConfig;
  getTools: () => RobloxStudioTools;
  invoke: (
    tools: RobloxStudioTools,
    name: string,
    args: Record<string, unknown>,
    context: ToolInvocationContext,
  ) => Promise<unknown>;
  allowedTools?: ReadonlySet<string>;
  era: ProtocolEra;
  /** Expose Bifrost-style code mode instead of every tool; defaults to ROBLOX_MCP_CODE_MODE. */
  codeMode?: boolean;
  /** One .pyi per server or per tool; defaults to ROBLOX_MCP_CODE_MODE_BINDING_LEVEL, else server. */
  codeModeBindingLevel?: CodeModeBindingLevel;
  /** Per-execution budgets; defaults to ROBLOX_MCP_CODE_MODE_LIMITS. */
  codeModeLimits?: CodeModeLimits;
  /** Wall-clock budget of one executeToolCode call; defaults to 5 minutes. */
  codeModeTimeoutMs?: number;
}

type ResultContent =
  | { type: 'text'; text: string; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

type ToolResultLike = {
  content?: ResultContent[];
  structuredContent?: unknown;
  isError?: boolean;
};

const INTERNAL_ENVELOPE_KEYS: Record<string, true> = {
  bundleModifiedAt: true,
  bundlePath: true,
  bundleSha256: true,
  connectedAt: true,
  debug: true,
  diagnostics: true,
  internal: true,
  lastActivity: true,
  transportPeerId: true,
  pluginVariant: true,
  pluginVersion: true,
  serverVersion: true,
};

const TEXT_RESULT_TOOLS = new Set(['get_roblox_docs']);
// These remain in the inspector catalog because they do not mutate the
// DataModel, but they can write caller-selected files on the MCP host.
const SIDE_EFFECTING_READ_TOOLS = new Set([
  'capture_micro_profiler',
  'capture_script_profiler',
  'capture_video',
  'export_rbxm',
  'selection',
]);
const NON_DESTRUCTIVE_SIDE_EFFECT_TOOLS = new Set([
  'capture_device_matrix',
  'generate_model',
  'import_rbxm',
  'insert_asset',
  'insert_script_lines',
  'upload_asset',
  'selection',
]);
const IDEMPOTENT_WRITE_TOOLS = new Set([
  'capture_device_matrix',
  'export_rbxm',
  'reset_simulation_state',
  'set_device_simulator',
  'set_network_profile',
  'set_properties',
  'set_script_source',
  'selection',
]);
const OPEN_WORLD_TOOLS = new Set([
  'eval_client_runtime',
  'eval_server_runtime',
  'execute_luau',
  'generate_model',
  'get_asset_details',
  'get_asset_thumbnail',
  'get_roblox_docs',
  'insert_asset',
  'manage_experience',
  'manage_monetization',
  'preview_asset',
  'search_assets',
  'upload_asset',
]);
const STRUCTURED_OBJECT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
} as const;

function compactPublicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactPublicValue);
  if (!value || typeof value !== 'object') return value;

  // Nested objects can contain user-defined keys (attributes, properties, etc.).
  // Only omit undefined values; fromEntries also preserves own "__proto__" keys.
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .map(([key, child]) => [key, compactPublicValue(child)]));
}

function compactPublicEnvelope(value: object): Record<string, unknown> {
  // Metadata names are reserved on the tool response envelope, not its payload.
  // Producers of nested server metadata must explicitly project public fields.
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => child !== undefined && !Object.hasOwn(INTERNAL_ENVELOPE_KEYS, key))
    .map(([key, child]) => [key, compactPublicValue(child)]));
}

function asStructuredObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return compactPublicEnvelope(value);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asStructuredObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Converts the historic JSON-in-text result shape into the lean 2026 MCP shape.
 * Modern clients receive JSON once in structuredContent (the MCP handler adds it
 * back as text on failures; see withErrorText); legacy clients keep the text
 * projection required by older SDKs. Human-readable text and media survive.
 */
export function normalizeToolResult(raw: unknown, era: ProtocolEra): CallToolResult {
  const result = (raw && typeof raw === 'object' ? raw : {}) as ToolResultLike;
  const originalContent = Array.isArray(result.content) ? result.content : [];
  let structured = asStructuredObject(result.structuredContent);
  const jsonTextIndex = originalContent.findIndex((block) =>
    block.type === 'text' && typeof block.text === 'string' && !!parseJsonObject(block.text));

  if (!structured) {
    if (jsonTextIndex >= 0) {
      structured = parseJsonObject((originalContent[jsonTextIndex] as { type: 'text'; text: string }).text);
    }
  }

  if (!structured) {
    return {
      content: originalContent as CallToolResult['content'],
      ...(result.isError ? { isError: true } : {}),
    };
  }

  // Handler failures are returned as data, not necessarily thrown. Only inspect
  // the response envelope: nested Luau return values and logs are ordinary data.
  const isError = result.isError
    || structured.success === false
    || (typeof structured.error === 'string' && structured.error.length > 0);

  const content = era === 'modern'
    ? originalContent.filter((_, index) => index !== jsonTextIndex)
    : [
        { type: 'text' as const, text: JSON.stringify(structured) },
        ...originalContent.filter((_, index) => index !== jsonTextIndex),
      ];

  return {
    content: content as CallToolResult['content'],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

// Some MCP clients (e.g., Antigravity CLI, Claude Code on errors) only render
// content blocks and ignore structuredContent. Per the MCP spec, include the
// serialized JSON as a text content block alongside structuredContent whenever
// no text block is already present.
function withStructuredText(result: CallToolResult): CallToolResult {
  if (!result.structuredContent || result.content.some((block) => block.type === 'text')) {
    return result;
  }
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify(result.structuredContent) }, ...result.content],
  };
}

function publicRoutingError(error: RoutingFailure): Record<string, unknown> {
  return {
    error: error.routingError.code,
    message: error.routingError.message,
    count: error.routingError.data.count,
    instances: error.routingError.data.instances.map((instance) => ({
      instance_id: instance.id,
      multiplayer_group_id: instance.multiplayerGroupId,
      place_id: instance.placeId,
      place_name: instance.placeName,
      peers: instance.peers,
    })),
    multiplayer_groups: error.routingError.data.multiplayerGroups.map((group) => ({
      multiplayer_group_id: group.id,
      controller_instance_id: group.controllerInstanceId,
      instances: group.instances,
    })),
  };
}

export function publicToolErrorBody(name: string, error: unknown): Record<string, unknown> {
  if (error instanceof MultiplayerGroupInUseError) {
    return { error: error.code, message: error.message, multiplayer_group_id: error.groupId };
  }
  if (error instanceof StudioLaunchPreDispatchError) {
    return compactPublicEnvelope(error.toResponseBody());
  }
  if (error instanceof RoutingFailure) return publicRoutingError(error);
  if (error instanceof RequestFailure) {
    return { error: error.code, message: error.message.slice(0, 500), ...error.details };
  }
  if (error instanceof StudioOperationError) {
    return { error: error.code, message: error.message.slice(0, 500), ...error.details };
  }
  if (error instanceof OpenCloudOperationError) {
    return {
      error: 'asset_upload_failed',
      message: error.providerMessage.slice(0, 500),
      ...(error.providerCode !== undefined ? { provider_code: error.providerCode } : {}),
      operation_path: error.operationPath,
    };
  }
  if (error instanceof ReferenceUploadError) {
    return { error: error.code, message: error.message.slice(0, 500) };
  }

  console.error(`[tool:${name}]`, error);
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Tool execution failed.';
  return { error: 'tool_failed', message: message.slice(0, 500) };
}

function concise(text: string, maxLength: number, firstSentence = false): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const sentenceEnd = firstSentence ? normalized.search(/\.(?:\s|$)/) : -1;
  const candidate = sentenceEnd >= 0 ? normalized.slice(0, sentenceEnd + 1) : normalized;
  if (candidate.length <= maxLength) return candidate;
  const textBudget = maxLength - 1;
  const clipped = candidate.slice(0, textBudget + 1);
  const wordEnd = clipped.lastIndexOf(' ');
  return `${clipped.slice(0, wordEnd > textBudget / 2 ? wordEnd : textBudget).trimEnd()}…`;
}

function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => compactSchema(entry));
  if (!value || typeof value !== 'object') return value;

  const compact: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    if (key === 'description' && typeof child === 'string') {
      compact[key] = concise(child, 64);
      continue;
    }
    compact[key] = compactSchema(child);
  }
  return compact;
}

export function toolAnnotations(definition: ToolDefinition): ToolAnnotations {
  const readOnly = definition.category === 'read'
    && !SIDE_EFFECTING_READ_TOOLS.has(definition.name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && !NON_DESTRUCTIVE_SIDE_EFFECT_TOOLS.has(definition.name),
    idempotentHint: readOnly || IDEMPOTENT_WRITE_TOOLS.has(definition.name),
    openWorldHint: OPEN_WORLD_TOOLS.has(definition.name),
  };
}

export function publicToolDefinition(definition: ToolDefinition) {
  const outputSchema = definition.outputSchema
    ?? (TEXT_RESULT_TOOLS.has(definition.name) ? undefined : STRUCTURED_OBJECT_SCHEMA);
  return {
    name: definition.name,
    description: concise(definition.description, 120, true),
    inputSchema: compactSchema(definition.inputSchema) as Record<string, unknown>,
    ...(outputSchema ? { outputSchema } : {}),
    annotations: definition.annotations ?? toolAnnotations(definition),
  };
}

/** Shared routing and workflow guidance that should be added to the client prompt once. */
export function serverInstructions(definitions: readonly ToolDefinition[]): string {
  const names = new Set(definitions.map((definition) => definition.name));
  const has = (...toolNames: string[]) => toolNames.every((name) => names.has(name));
  const instructions = ['Use canonical DataModel paths returned by tools.'];

  if (has('get_connected_instances')) {
    instructions.push(
      "When more than one Studio process scope is connected, call get_connected_instances and pass either a top-level instance id or a multiplayer group's role-suffixed instance id as instance_id. A role-suffixed id selects that server or client as the default target; a conflicting single-peer target is rejected.",
    );
  }
  if (has('get_request_status', 'execute_luau', 'set_properties')) {
    instructions.push(
      'Supply a unique operation_id to any Studio write tool that accepts one when retry safety matters. After a timeout, query get_request_status with that ID before retrying; pass wait_ms to wait for a late result, up to the response budget per check. Ending that wait never cancels the operation. Identical arguments reuse a retained outcome; changed arguments are rejected. Recovery and deduplication are bounded to the current server session and five-minute retention window; result payloads may be evicted earlier. Unknown status does not mean unexecuted, and cancellation cannot roll back mutations. For script writes, expected_revision from the last read also refuses a repeated or stale write after that window.',
      'Request stages are queued, dispatched, executing (plugin handler entered), and response_delivery (handler returned or admission rejected). executionOutcome is separate from waiter state and delivery outcome; handler observations do not prove user Luau instructions ran. A waiter timeout is not an execution deadline or rollback. Neither missing progress nor connection loss proves completion.',
    );
  }
  if (has('search_objects', 'get_project_structure', 'grep_scripts', 'execute_luau')) {
    instructions.push(
      'Use search_objects, get_project_structure, or grep_scripts for standard discovery. Use execute_luau for custom traversal or bulk edits.',
    );
  }
  if (has('set_script_source', 'edit_script_lines', 'insert_script_lines', 'delete_script_lines')) {
    instructions.push(
      'Use set_script_source only for whole-script replacement. Use edit_script_lines, insert_script_lines, or delete_script_lines for focused changes. Put related replacements in one script into edit_script_lines edits so they apply together, and pass the revision from get_script_source as expected_revision.',
    );
  }
  if (has('solo_playtest', 'multiplayer_playtest', 'get_runtime_logs')) {
    instructions.push(
      'Start solo_playtest or multiplayer_playtest before targeting a live server or client. Read runtime output with get_runtime_logs.',
    );
  }
  if (has('eval_server_runtime', 'eval_client_runtime')) {
    instructions.push('Pass wait_until to eval_server_runtime or eval_client_runtime instead of sleeping until game state changes.');
  }
  if (has('get_request_status', 'solo_playtest')) {
    instructions.push(
      'A long call that returns state=pending with a requestId keeps running: collect its result with get_request_status, never by repeating the call.',
    );
  }
  if (has('search_assets', 'preview_asset', 'insert_asset')) {
    instructions.push('Search and preview untrusted Creator Store assets before inserting them.');
  }
  if (has('capture_screenshot', 'simulate_mouse_input')) {
    instructions.push('Capture a screenshot before sending mouse input so its pixel coordinates match the viewport.');
  }
  if (has('capture_video')) {
    instructions.push('Use capture_video, not repeated capture_screenshot calls, to review motion such as cutscenes, tweens, or animations where it can record; a capture_screenshot contact sheet (frames with grid) is a cheap short sample that works everywhere.');
  }
  if (has('selection', 'capture_screenshot')) {
    instructions.push(
      'Use selection action=view before capture_screenshot when the viewport must frame a specific instance.',
    );
  }
  if (has('get_roblox_docs')) {
    instructions.push('Use get_roblox_docs instead of guessing unfamiliar engine or Luau APIs.');
  }

  instructions.push('Read robloxstudio://tool-guides for detailed workflows and safety notes.');
  return instructions.join(' ');
}

export function createToolServer(options: McpRuntimeOptions): McpServer {
  const definitions = options.config.tools.filter(
    (definition) => !options.allowedTools || options.allowedTools.has(definition.name),
  );
  const codeMode = options.codeMode ?? codeModeEnabled();
  const server = new McpServer({
    name: options.config.name,
    version: options.config.version,
  }, {
    instructions: `${codeMode ? `${CODE_MODE_INSTRUCTIONS} ` : ''}${serverInstructions(definitions)}`,
  });
  registerResourceHandlers(server);
  if (codeMode) {
    registerCodeModeTools(server, definitions, options);
    return server;
  }

  for (const definition of definitions) {
    const publicDefinition = publicToolDefinition(definition);

    server.registerTool(
      definition.name,
      {
        description: publicDefinition.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(publicDefinition.inputSchema),
        ...(publicDefinition.outputSchema
          ? { outputSchema: fromJsonSchema<Record<string, unknown>>(publicDefinition.outputSchema as Record<string, unknown>) }
          : {}),
        annotations: publicDefinition.annotations,
      },
      async (args, context) => {
        try {
          const raw = await options.invoke(
            options.getTools(),
            definition.name,
            args as Record<string, unknown>,
            { signal: context.mcpReq.signal },
          );
          return withStructuredText(normalizeToolResult(raw, options.era));
        } catch (error) {
          return withStructuredText(normalizeToolResult({
            content: [{ type: 'text', text: JSON.stringify(publicToolErrorBody(definition.name, error)) }],
            isError: true,
          }, options.era));
        }
      },
    );
  }

  return server;
}

const CODE_MODE_TIMEOUT_MS = 5 * 60_000;

/**
 * Joins a result's text blocks the way Bifrost does: several blocks that are each
 * valid JSON become one JSON array; anything else is joined with newlines.
 */
function joinTextBlocks(texts: string[]): string {
  if (texts.length > 1 && texts.every((text) => {
    try { JSON.parse(text); return true; } catch { return false; }
  })) {
    return `[${texts.join(',')}]`;
  }
  return texts.join('\n');
}

function registerCodeModeTools(
  server: McpServer,
  definitions: readonly ToolDefinition[],
  options: McpRuntimeOptions,
): void {
  const catalog: CodeModeCatalog = {
    tools: definitions.map(publicToolDefinition),
    bindingLevel: options.codeModeBindingLevel ?? codeModeBindingLevel(),
    // The server instructions already reach the client in the MCP handshake
    // (CODE_MODE_INSTRUCTIONS + serverInstructions), so the stubs do not repeat them.
  };
  const names = catalog.tools.map((tool) => tool.name);
  const limits = options.codeModeLimits ?? codeModeLimits();
  const timeoutMs = options.codeModeTimeoutMs ?? CODE_MODE_TIMEOUT_MS;
  // Calls from code skip the SDK's per-tool argument check, so validate here.
  const inputSchemas = new Map(definitions.map((definition) =>
    [definition.name, fromJsonSchema<Record<string, unknown>>(definition.inputSchema as Record<string, unknown>)]));
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    'listToolFiles',
    {
      description: listToolFilesDescription(catalog),
      inputSchema: fromJsonSchema<Record<string, never>>({ type: 'object', properties: {}, required: [] }),
      annotations: readOnly,
    },
    async () => ({ content: [{ type: 'text', text: listToolFiles(catalog) }] }),
  );

  const usage = 'The def names are the exact names to call in executeToolCode as <server>.<tool>(param=value). '
    + 'Omit startLine and endLine to get the whole file, and once you have it do not read it again. '
    + 'If a signature is not enough to call a tool, use getToolDocs; otherwise go to executeToolCode.';
  server.registerTool(
    'readToolFile',
    {
      description: catalog.bindingLevel === 'server'
        ? `Code mode, step 2 of 4. Returns the Python signatures of every tool on one server, each with a short description, plus any usage rules the server publishes. Read a server's file before writing code for it. ${usage}`
        : `Code mode, step 2 of 4. Returns the Python signature of one tool with a short description, plus any usage rules its server publishes. Read a tool's file before writing code that calls it. ${usage}`,
      inputSchema: fromJsonSchema<{ fileName: string; startLine?: number; endLine?: number }>({
        type: 'object',
        properties: {
          fileName: {
            type: 'string',
            description: catalog.bindingLevel === 'server'
              ? 'Path exactly as listToolFiles lists it, e.g. servers/studio.pyi.'
              : 'Path exactly as listToolFiles lists it, e.g. servers/studio/get_script_source.pyi.',
          },
          startLine: { type: 'number', description: 'Optional 1-based first line to read. Omit to read the whole file.' },
          endLine: { type: 'number', description: 'Optional 1-based last line to read. Omit to read the whole file.' },
        },
        required: ['fileName'],
      }),
      annotations: readOnly,
    },
    async (args) => {
      const file = readToolFile(catalog, args.fileName, args.startLine, args.endLine);
      return { content: [{ type: 'text', text: file.text }], ...(file.isError ? { isError: true } : {}) };
    },
  );

  server.registerTool(
    'getToolDocs',
    {
      description: 'Code mode, optional step 3 of 4. Returns the full documentation of one tool: its whole description, '
        + 'every parameter with its type, whether it is required and what it means, and how to read its result. '
        + 'Use it only when the readToolFile signature is not enough to call the tool correctly. Next: executeToolCode.',
      inputSchema: fromJsonSchema<{ server: string; tool: string }>({
        type: 'object',
        properties: {
          server: { type: 'string', description: 'Server name as listToolFiles lists it, e.g. studio.' },
          tool: { type: 'string', description: 'Tool name as readToolFile shows it, e.g. get_script_source.' },
        },
        required: ['server', 'tool'],
      }),
      annotations: readOnly,
    },
    async (args) => {
      const docs = getToolDocs(catalog, args.server, args.tool);
      return { content: [{ type: 'text', text: docs.text }], ...(docs.isError ? { isError: true } : {}) };
    },
  );

  server.registerTool(
    'executeToolCode',
    {
      description: 'Code mode, step 4 of 4. Runs Starlark, a subset of Python, in a sandbox where each code mode server is a global object: '
        + 'r = studio.get_script_source(instancePath="game.ServerScriptService.Main"). Use only the tool and parameter names you read with readToolFile. '
        + 'Every call starts in a fresh scope; nothing carries over between calls. '
        + 'Return a value by assigning it to result; print() output is returned too. '
        + 'DIFFERENCES FROM PYTHON: '
        + '1. No try/except/raise. A failed tool call returns an error value: check hasattr(r, "error"), read r.error, and call fail(r.error) to stop the run. A timeout still ends the run. '
        + '2. No classes, imports, async/await, f-strings or the is operator. Use dicts and functions, "%s" % value formatting, and ==. '
        + '3. No direct network or file access; use MCP tools. '
        + '4. Call tools with keyword arguments, and read results with r["key"], not r.key. Strings work as in Python, including "\\n" and triple quotes. '
        + `5. A run may take up to ${Math.round(timeoutMs / 1000)} s in total and up to ${limits.max_tool_calls ?? 250} tool calls. A plain call runs alone; to run independent calls at once, write rs = gather([studio.get_script_source.defer(instancePath=p) for p in paths]): up to 16 run in parallel, results come back in order, failed ones as error values. sleep(seconds) waits, for example during a playtest. `
        + 'AVAILABLE BUILTINS: print, len, range, enumerate, zip, sorted, reversed, min, max, '
        + 'int, float, str, bool, list, dict, tuple, set, hasattr, getattr, type, chr, ord, any, all, hash, repr, fail, sleep, gather. '
        + 'MODULES: json (json.decode(s), json.encode(v)), math (math.floor, math.sqrt and the like). '
        + 'If the code fails, fix it and run again. Before rerunning code that already called tools, check what those calls changed so you do not repeat a write.',
      inputSchema: fromJsonSchema<{ code: string }>({
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'Starlark code to run. Example:\ninfo = studio.get_place_info()\nresult = info["placeId"]',
          },
        },
        required: ['code'],
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args, context) => {
      const media: CallToolResult['content'] = [];
      const call = async (name: string, input: Record<string, unknown>, runSignal: AbortSignal): Promise<ToolOutcome> => {
        const schema = inputSchemas.get(name);
        if (!schema) return { kind: 'error', text: `unknown tool ${name}` };
        const checked = await schema['~standard'].validate(input);
        if (checked.issues) {
          return { kind: 'error', text: `invalid arguments: ${checked.issues.map((issue) => issue.message).join('; ')}` };
        }
        let result: CallToolResult;
        try {
          // Tools that accept cancellation stop when the client cancels or the code run ends.
          const signal = AbortSignal.any([context.mcpReq.signal, runSignal]);
          const raw = await options.invoke(options.getTools(), name, checked.value, { signal });
          result = normalizeToolResult(raw, 'modern');
        } catch (error) {
          return { kind: 'error', text: JSON.stringify(publicToolErrorBody(name, error)) };
        }
        media.push(...result.content.filter((block) => block.type !== 'text'));
        const text = result.structuredContent
          ? JSON.stringify(result.structuredContent)
          : joinTextBlocks(result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])));
        return { kind: result.isError ? 'error' : 'ok', text };
      };

      const run = await runCode(args.code, call, names, { timeoutMs, limits });
      const response = formatExecutionResult(run);
      return {
        content: [{ type: 'text', text: response.text }, ...media],
        ...(response.isError ? { isError: true } : {}),
      };
    },
  );
}

export function createToolHttpHandler(options: Omit<McpRuntimeOptions, 'era'>): McpHttpHandler {
  return createMcpHandler(
    (context) => createToolServer({ ...options, era: context.era }),
    {
      responseMode: 'json',
      onerror: (error) => console.error('[mcp:http]', error),
    },
  );
}
