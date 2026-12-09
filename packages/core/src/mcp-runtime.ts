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
import { CODE_MODE_INSTRUCTIONS, CODE_MODE_MAX_PARALLEL_CALLS, codeModeEnabled, runCode, searchTools } from './code-mode.js';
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
  /** Expose search + execute instead of every tool; defaults to ROBLOX_MCP_CODE_MODE. */
  codeMode?: boolean;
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

function registerCodeModeTools(
  server: McpServer,
  definitions: readonly ToolDefinition[],
  options: McpRuntimeOptions,
): void {
  const catalog = definitions.map(publicToolDefinition);
  const names = new Set(catalog.map((tool) => tool.name));
  // Calls from code skip the SDK's per-tool argument check, so validate here.
  const inputSchemas = new Map(definitions.map((definition) =>
    [definition.name, fromJsonSchema<Record<string, unknown>>(definition.inputSchema as Record<string, unknown>)]));

  server.registerTool(
    'search',
    {
      description: 'Find Studio tools. Keywords return the best matching TypeScript signatures; exact tool names separated by spaces return exactly those signatures in one call. An empty query lists every tool.',
      inputSchema: fromJsonSchema<{ query: string; limit?: number }>({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords ("edit script") or exact tool names ("get_script_source edit_script_lines").' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max signatures; default 8.' },
        },
        required: ['query'],
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => ({ content: [{ type: 'text', text: searchTools(catalog, args.query, args.limit ?? 8) }] }),
  );

  server.registerTool(
    'execute',
    {
      description: 'Run JavaScript (an async function body, or an async arrow function) with studio.<tool>(input) in scope. Batch a whole step into one call: await dependent calls in sequence and run independent ones with Promise.all (up to 16 at once; Promise.allSettled tolerates failures). Return a value or console.log what you need; failed tool calls throw. await sleep(ms) waits. Runs in a sandbox with no Node, file or network access.',
      inputSchema: fromJsonSchema<{ code: string }>({
        type: 'object',
        properties: { code: { type: 'string', description: 'e.g. const r = await studio.get_place_info({}); return r.placeId;' } },
        required: ['code'],
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args, context) => {
      const media: CallToolResult['content'] = [];
      // Independent calls in one Promise.all run together, capped so a large batch
      // cannot exceed the plugin's active-request admission limit.
      let active = 0;
      const waiting: Array<() => void> = [];
      const acquire = () => (active < CODE_MODE_MAX_PARALLEL_CALLS
        ? (active++, Promise.resolve())
        : new Promise<void>((resolve) => { waiting.push(resolve); }));
      const release = () => {
        const next = waiting.shift();
        if (next) next();
        else active--;
      };
      const call = async (name: string, input: unknown, runSignal: AbortSignal) => {
        const checked = await inputSchemas.get(name)!['~standard'].validate(input);
        if (checked.issues) {
          throw new Error(`${name}: invalid input: ${checked.issues.map((issue) => issue.message).join('; ')}`);
        }
        await acquire();
        if (runSignal.aborted) {
          release();
          throw new Error(`${name}: not sent, the code already finished or timed out`);
        }
        let result: CallToolResult;
        try {
          // Stop the Studio call when the client cancels or the code run ends (timeout or finish).
          const signal = AbortSignal.any([context.mcpReq.signal, runSignal]);
          const raw = await options.invoke(options.getTools(), name, checked.value, { signal });
          result = normalizeToolResult(raw, 'modern');
          release();
        } catch (error) {
          release();
          throw new Error(`${name}: ${JSON.stringify(publicToolErrorBody(name, error))}`);
        }
        media.push(...result.content.filter((block) => block.type !== 'text'));
        const text = result.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n');
        if (result.isError) throw new Error(`${name}: ${result.structuredContent ? JSON.stringify(result.structuredContent) : text}`);
        return result.structuredContent ?? text;
      };

      const run = await runCode(args.code, call, names, CODE_MODE_TIMEOUT_MS);
      const lines = [...run.logs];
      if (run.error !== undefined) lines.push(`Error: ${run.error}`);
      else if (run.result !== undefined) {
        lines.push(typeof run.result === 'string' ? run.result : JSON.stringify(run.result) ?? String(run.result));
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') || '(no output)' }, ...media],
        ...(run.error !== undefined ? { isError: true } : {}),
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
