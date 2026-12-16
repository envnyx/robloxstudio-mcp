// Code Mode: expose the whole Studio tool catalog through four meta-tools
// instead of one MCP tool per Studio operation, following Bifrost's Code Mode
// (https://docs.getbifrost.ai/mcp/code-mode):
//
//   listToolFiles  -> the virtual .pyi files (servers/studio.pyi)
//   readToolFile   -> compact Python signatures of the Studio tools
//   getToolDocs    -> full documentation of one tool, with its result shape
//   executeToolCode-> Starlark (a Python subset) where studio.<tool>(param=value)
//                     calls a tool synchronously
//
// The script runs in Bifrost's Starlark sandbox (canonical/starlark, built from
// packages/core/codemode-starlark into WebAssembly), a fresh instance per call.
// The model sees only print() output and the `result` variable. The text formats
// below are ported from Bifrost core/mcp/codemode/starlark (Apache License 2.0,
// commit efd25b6); see packages/core/codemode-starlark/LICENSE-bifrost.txt.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import './vendor/wasm_exec.js';
import { CODE_MODE_RESULT_SCHEMAS } from './code-mode-results.js';

type JsonSchema = Record<string, unknown>;

export interface CodeModeTool {
  name: string;
  description: string;
  inputSchema: object;
}

/** The one code mode server: every Studio tool is studio.<tool>(...) in a script. */
export const CODE_MODE_SERVER = 'studio';
/** One line about the server, shown in the listToolFiles catalogue (Bifrost's server description). */
export const CODE_MODE_SERVER_DESCRIPTION = 'Roblox Studio: instances, scripts, playtests, runtime Luau, input, screenshots, assets and the Creator Store';

export const CODE_MODE_TOOL_NAMES = ['listToolFiles', 'readToolFile', 'getToolDocs', 'executeToolCode'] as const;

export const CODE_MODE_INSTRUCTIONS = `Code mode: Studio tools are not listed individually. They are the "${CODE_MODE_SERVER}" server, reached through code: listToolFiles -> readToolFile("servers/${CODE_MODE_SERVER}.pyi") for the Python signatures -> getToolDocs(server="${CODE_MODE_SERVER}", tool=...) when a signature is not enough (it also shows the result shape) -> executeToolCode with Starlark (a Python subset) that calls ${CODE_MODE_SERVER}.<tool>(param=value) synchronously. Do a whole step in one executeToolCode: chain calls, loop, filter, and assign only what you need to result or print() it. Run independent calls together with rs = gather([${CODE_MODE_SERVER}.<tool>.defer(param=value), ...]) (up to 16 at once, results in order). A failed call returns an error value (hasattr(r, "error")); sleep(seconds) waits, for example during a playtest. Tool names below are ${CODE_MODE_SERVER} methods.`;

export function codeModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.ROBLOX_MCP_CODE_MODE ?? '');
}

export type CodeModeBindingLevel = 'server' | 'tool';

/** Bifrost's code_mode_binding_level: one .pyi per server (default) or per tool. */
export function codeModeBindingLevel(env: NodeJS.ProcessEnv = process.env): CodeModeBindingLevel {
  return /^tool$/i.test(env.ROBLOX_MCP_CODE_MODE_BINDING_LEVEL?.trim() ?? '') ? 'tool' : 'server';
}

/** Per-execution budgets, Bifrost's code_mode_limits. A missing field uses its default. */
export interface CodeModeLimits {
  max_source_bytes?: number;
  max_steps?: number;
  max_memory_bytes?: number;
  max_log_bytes?: number;
  max_tool_calls?: number;
  max_value_bytes?: number;
  max_nesting_depth?: number;
}

export const CODE_MODE_DEFAULT_LIMITS: Required<CodeModeLimits> = {
  max_source_bytes: 64 << 10,
  max_steps: 1_000_000,
  max_memory_bytes: 64 << 20,
  max_log_bytes: 64 << 10,
  max_tool_calls: 250,
  max_value_bytes: 1 << 20,
  max_nesting_depth: 64,
};

/** Reads ROBLOX_MCP_CODE_MODE_LIMITS, a JSON object with code_mode_limits keys. */
export function codeModeLimits(env: NodeJS.ProcessEnv = process.env): CodeModeLimits {
  const raw = env.ROBLOX_MCP_CODE_MODE_LIMITS?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
    const limits: CodeModeLimits = {};
    for (const key of Object.keys(CODE_MODE_DEFAULT_LIMITS) as Array<keyof CodeModeLimits>) {
      const value = (parsed as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`);
      limits[key] = value;
    }
    return limits;
  } catch (error) {
    console.error(`[code-mode] ignoring ROBLOX_MCP_CODE_MODE_LIMITS: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

// ---------------------------------------------------------------------------
// JSON Schema -> Python types (Bifrost utils.go: jsonSchemaToPython and friends)
// ---------------------------------------------------------------------------

const isSchema = (value: unknown): value is JsonSchema => !!value && typeof value === 'object' && !Array.isArray(value);

function appendUnique(list: string[], ...values: string[]): string[] {
  for (const value of values) if (!list.includes(value)) list.push(value);
  return list;
}

/** A JSON value as a Python literal Literal[...] can hold, or undefined. */
function pythonLiteral(value: unknown): string | undefined {
  if (value === null) return 'None';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function literalValues(schema: JsonSchema): string[] | undefined {
  let values: string[] | undefined;
  if ('enum' in schema) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) return undefined;
    values = [];
    for (const entry of schema.enum) {
      const literal = pythonLiteral(entry);
      if (literal === undefined) return undefined;
      appendUnique(values, literal);
    }
  }
  if (!('const' in schema)) return values;
  const literal = pythonLiteral(schema.const);
  if (literal === undefined || (values && !values.includes(literal))) return undefined;
  return [literal];
}

function schemaList(value: unknown): { members: JsonSchema[]; acceptsAnything: boolean; matchesNothing: boolean } {
  const result = { members: [] as JsonSchema[], acceptsAnything: false, matchesNothing: false };
  if (!Array.isArray(value)) return result;
  for (const item of value) {
    if (typeof item === 'boolean') {
      result.acceptsAnything ||= item;
      result.matchesNothing ||= !item;
      continue;
    }
    if (!isSchema(item)) continue;
    if (Object.keys(item).length === 1 && isSchema(item.not) && Object.keys(item.not).length === 0) {
      result.matchesNothing = true;
      continue;
    }
    result.members.push(item);
  }
  return result;
}

function unionToPython(schema: JsonSchema): string | undefined {
  const keyword = ['anyOf', 'oneOf'].find((key) => key in schema);
  if (!keyword) return undefined;
  const { members, acceptsAnything } = schemaList(schema[keyword]);
  if (acceptsAnything) return 'Any';
  if (members.length === 0) return undefined;
  let literals: string[] | undefined = [];
  for (const member of members) {
    const values = literalValues(member);
    if (!values) { literals = undefined; break; }
    appendUnique(literals, ...values);
  }
  if (literals) return `Literal[${literals.join(', ')}]`;
  const types: string[] = [];
  for (const member of members) {
    const rendered = schemaToPython(member);
    if (rendered === 'Any') return 'Any';
    appendUnique(types, rendered);
  }
  return types.join(' | ');
}

function allOfToPython(schema: JsonSchema): string | undefined {
  if (!('allOf' in schema)) return undefined;
  const { members, matchesNothing } = schemaList(schema.allOf);
  if (matchesNothing) return 'Any';
  if (members.length === 0) return undefined;
  let literals: string[] = [];
  let fixed = false;
  let types: string[] = [];
  const own = typeToPython(schema);
  if (own !== 'Any') types.push(own);
  for (const member of members) {
    const values = literalValues(member);
    if (values) {
      if (!fixed) { literals = values; fixed = true; } else literals = literals.filter((value) => values.includes(value));
      continue;
    }
    const rendered = schemaToPython(member);
    if (rendered !== 'Any') appendUnique(types, rendered);
  }
  if (types.includes('int')) types = types.filter((type) => type !== 'float');
  if (fixed) return literals.length > 0 ? `Literal[${literals.join(', ')}]` : 'Any';
  if (types.length === 1) return types[0];
  if (types.length > 1) return 'Any';
  return undefined;
}

function pythonTypeName(typeName: unknown, schema: JsonSchema): string | undefined {
  switch (typeName) {
    case 'string': return 'str';
    case 'number': return 'float';
    case 'integer': return 'int';
    case 'boolean': return 'bool';
    case 'array': return `list[${isSchema(schema.items) ? schemaToPython(schema.items) : 'Any'}]`;
    case 'object': return 'dict';
    case 'null': return 'None';
  }
  return undefined;
}

function typeToPython(schema: JsonSchema): string {
  if (typeof schema.type === 'string') return pythonTypeName(schema.type, schema) ?? 'Any';
  if (Array.isArray(schema.type)) {
    const names: string[] = [];
    for (const type of schema.type) {
      const name = pythonTypeName(type, schema);
      if (!name) return 'Any';
      appendUnique(names, name);
    }
    if (names.length > 0) return names.join(' | ');
  }
  return 'Any';
}

/** Renders a JSON Schema as a Python type: str, int, list[str], Literal["a", "b"], dict, str | None ... */
export function schemaToPython(schema: unknown): string {
  if (typeof schema === 'boolean') return 'Any';
  if (!isSchema(schema)) return 'Any';
  const values = literalValues(schema);
  if (values) return `Literal[${values.join(', ')}]`;
  return unionToPython(schema) ?? allOfToPython(schema) ?? typeToPython(schema);
}

interface ParameterInfo { name: string; type: string; required: boolean; description?: string }

function parameters(inputSchema: unknown): ParameterInfo[] {
  if (!isSchema(inputSchema) || !isSchema(inputSchema.properties)) return [];
  const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  const result: ParameterInfo[] = [];
  for (const [name, property] of Object.entries(inputSchema.properties)) {
    if (property === false || (property !== true && !isSchema(property))) continue;
    result.push({
      name,
      type: schemaToPython(property),
      required: required.has(name),
      description: isSchema(property) && typeof property.description === 'string' && property.description ? property.description : undefined,
    });
  }
  return result;
}

/** Python parameters: required first, then optional with "= None", alphabetical within each group. */
export function formatPythonParams(inputSchema: unknown): string {
  const params = parameters(inputSchema);
  const byName = (a: ParameterInfo, b: ParameterInfo) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return [
    ...params.filter((param) => param.required).sort(byName).map((param) => `${param.name}: ${param.type}`),
    ...params.filter((param) => !param.required).sort(byName).map((param) => `${param.name}: ${param.type} = None`),
  ].join(', ');
}

// ---------------------------------------------------------------------------
// The virtual file system and the three discovery tools
// ---------------------------------------------------------------------------

export interface CodeModeCatalog {
  tools: readonly CodeModeTool[];
  bindingLevel: CodeModeBindingLevel;
  /** Usage rules the server publishes; shown as a comment block in every stub. */
  instructions?: string;
}

export interface CodeModeText { text: string; isError?: boolean }

const MAX_INSTRUCTIONS_BYTES = 4096;

/** Bifrost's InstructionsCommentBlock: server instructions as # comment lines. */
function instructionsComment(instructions: string | undefined): string {
  if (!instructions) return '';
  let text = instructions.replace(/\r\n?/g, '\n');
  let omitted = 0;
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_INSTRUCTIONS_BYTES) {
    text = Buffer.from(text).subarray(0, MAX_INSTRUCTIONS_BYTES).toString('utf8').replace(/�+$/, '');
    omitted = bytes - Buffer.byteLength(text);
  }
  const lines = ['# ---- server instructions ----'];
  for (const line of text.split('\n')) lines.push(line ? `# ${line}` : '#');
  if (omitted > 0) lines.push(`# [truncated: ${omitted} bytes omitted]`);
  lines.push('# ---- end server instructions ----');
  return `${lines.join('\n')}\n`;
}

export function listToolFilesDescription(catalog: CodeModeCatalog): string {
  const trigger = 'Those tools are not in your tool list, so call this first whenever a request may need Roblox Studio, '
    + 'and before telling the user something is unavailable. ';
  const description = catalog.bindingLevel === 'server'
    ? `Code mode, step 1 of 4. Lists the connected MCP servers whose tools are reachable only through code mode. ${trigger}`
      + 'Returns one file per server: servers/<server>.pyi. Next: readToolFile on the server you need.'
    : `Code mode, step 1 of 4. Lists the tools of the connected MCP servers that are reachable only through code mode. ${trigger}`
      + 'Returns one file per tool: servers/<server>/<tool>.pyi, where <tool> is the exact name to call. Next: readToolFile on the tool you need.';
  return `${description}\n\nServers available through code mode:\n- ${CODE_MODE_SERVER}: ${CODE_MODE_SERVER_DESCRIPTION}`;
}

export function listToolFiles(catalog: CodeModeCatalog): string {
  const header = ['# Workflow: listToolFiles -> readToolFile -> (optional) getToolDocs -> executeToolCode'];
  const tree = ['servers/'];
  if (catalog.bindingLevel === 'server') {
    header.push('# Read the server .pyi file before executeToolCode to confirm exact tool names and parameters.');
    tree.push(`  ${CODE_MODE_SERVER}.pyi`);
  } else {
    header.push(
      '# Filenames below use the exact canonical tool identifiers available in executeToolCode.',
      '# Still call readToolFile before executeToolCode to confirm parameters and return shape.',
    );
    tree.push(`  ${CODE_MODE_SERVER}/`);
    for (const name of catalog.tools.map((tool) => tool.name).sort()) tree.push(`    ${name}.pyi`);
  }
  if (catalog.instructions) {
    header.push(`# Servers with their own usage instructions: ${CODE_MODE_SERVER}. Read their .pyi before calling their tools.`);
  }
  return [...header, '', ...tree].join('\n');
}

/**
 * Resolves the spellings a model uses for a file: servers/studio.pyi, studio.pyi,
 * studio, servers/studio/<tool>.pyi, studio/<tool>, studio.<tool>, with or
 * without a leading ./ or /. Returns undefined for a path that names no server.
 */
export function parseToolFilePath(fileName: string): { server: string; tool?: string } | undefined {
  let base = fileName.trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\(\)$/, '');
  if (base.includes('..')) return undefined;
  base = base.replace(/^servers\//i, '').replace(/\.pyi?$/i, '');
  const parts = base.split('/');
  if (parts.length === 2 && parts[0] && parts[1]) return { server: parts[0], tool: parts[1] };
  if (parts.length !== 1 || !parts[0]) return undefined;
  const dot = base.indexOf('.');
  if (dot > 0 && dot < base.length - 1) return { server: base.slice(0, dot), tool: base.slice(dot + 1) };
  return { server: base };
}

function findTool(tools: readonly CodeModeTool[], requested: string): CodeModeTool | undefined {
  let name = requested.trim().replace(/\(\)$/, '').replace(/\.pyi?$/i, '');
  name = name.slice(name.lastIndexOf('/') + 1);
  if (name.toLowerCase().startsWith(`${CODE_MODE_SERVER}.`)) name = name.slice(CODE_MODE_SERVER.length + 1);
  const wanted = name.toLowerCase().replace(/-/g, '_');
  return tools.find((tool) => tool.name.toLowerCase() === wanted);
}

function shortDescription(description: string): string {
  const sentence = description.indexOf('. ');
  if (sentence > 0 && sentence < 80) return description.slice(0, sentence + 1);
  if (description.length > 80) return `${description.slice(0, 77)}...`;
  return description;
}

/** Bifrost's generateCompactSignatures: one def line per tool. */
export function compactSignatures(tools: readonly CodeModeTool[], toolLevel: boolean, instructions?: string): string {
  const lines = [
    toolLevel && tools.length === 1 ? `# ${CODE_MODE_SERVER}.${tools[0].name} tool` : `# ${CODE_MODE_SERVER} server tools`,
    `# Usage: ${CODE_MODE_SERVER}.tool_name(param=value)`,
    '# The def names below are the exact callable names to use in executeToolCode.',
    '# Read this file before executeToolCode to confirm parameters and return shape.',
    '# Results: the decoded JSON when the server sends JSON (a dict or list, or a number, bool or None), otherwise a str.',
    '# json.decode(s) parses a str that holds JSON; plain text raises.',
    '# A call that fails returns an error value: check hasattr(r, "error"); r.error holds the message, and fail(r.error) stops the run.',
    `# Parallel: rs = gather([${CODE_MODE_SERVER}.tool_a.defer(param=value), ...]) runs up to 16 calls at once; results come back in order.`,
    `# For detailed docs, including the result shape where known: use getToolDocs(server="${CODE_MODE_SERVER}", tool="tool_name")`,
    '# Note: Descriptions may be truncated. Use getToolDocs for full details.',
  ];
  let text = `${lines.join('\n')}\n`;
  const comment = instructionsComment(instructions);
  if (comment) text += `#\n${comment}`;
  text += '\n';
  for (const tool of tools) {
    const params = formatPythonParams(tool.inputSchema);
    const description = tool.description ? shortDescription(tool.description) : '';
    text += description ? `def ${tool.name}(${params}) -> dict:  # ${description}\n` : `def ${tool.name}(${params}) -> dict\n`;
  }
  return text;
}

export function readToolFile(catalog: CodeModeCatalog, fileName: string, startLine?: number, endLine?: number): CodeModeText {
  const parsed = parseToolFilePath(fileName);
  const pattern = catalog.bindingLevel === 'server' ? 'servers/<server>.pyi' : 'servers/<server>/<tool>.pyi';
  if (!parsed || parsed.server.toLowerCase() !== CODE_MODE_SERVER) {
    return {
      text: `No server found matching '${parsed?.server ?? fileName}'. Available servers: ${CODE_MODE_SERVER}\nUse ${pattern} as listed by listToolFiles.\n`,
      isError: true,
    };
  }
  let tools: readonly CodeModeTool[] = catalog.tools;
  if (parsed.tool) {
    const tool = findTool(catalog.tools, parsed.tool);
    if (!tool) {
      const available = catalog.tools.map((entry) => `  - servers/${CODE_MODE_SERVER}/${entry.name}.pyi`).join('\n');
      return { text: `Tool '${parsed.tool}' not found in server '${CODE_MODE_SERVER}'. Available tools in this server are:\n${available}\n`, isError: true };
    }
    tools = [tool];
  }
  let content = compactSignatures(tools, parsed.tool !== undefined, catalog.instructions);
  content = `# Total lines: ${content.split('\n').length + 1} (this is the complete file, no need to paginate)\n${content}`;
  if (startLine === undefined && endLine === undefined) return { text: content };
  const lines = content.split('\n');
  const total = lines.length;
  const clamp = (value: number) => Math.min(Math.max(Math.trunc(value), 1), total);
  const start = clamp(startLine ?? 1);
  const end = Math.max(clamp(endLine ?? total), start);
  return { text: lines.slice(start - 1, end).join('\n') };
}

/** The result schema as indented lines of a Python-style shape, with field comments. */
function resultShapeLines(schema: unknown, indent: string, depth = 0): string[] {
  if (!isSchema(schema) || depth > 6) return [`${indent}${schemaToPython(schema)}`];
  const union = (schema.anyOf ?? schema.oneOf) as unknown;
  if (Array.isArray(union) && !literalValues(schema)) {
    const members = union.filter(isSchema);
    if (members.some((member) => literalValues(member) === undefined)) {
      return [`${indent}One of:`, ...members.flatMap((member, index) => {
        const lines = resultShapeLines(member, `${indent}  `, depth + 1);
        lines[0] = `${indent}${index + 1}. ${lines[0].trimStart()}`;
        return lines;
      })];
    }
  }
  if (schema.type === 'object' && isSchema(schema.properties) && Object.keys(schema.properties).length > 0) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const lines = [`${indent}dict with keys:`];
    for (const [key, child] of Object.entries(schema.properties)) {
      const description = isSchema(child) && typeof child.description === 'string' ? child.description : '';
      const optional = required.has(key) ? '' : ', optional';
      const nested = isSchema(child) && (
        (child.type === 'object' && isSchema(child.properties))
        || (child.type === 'array' && isSchema(child.items) && child.items.type === 'object' && isSchema(child.items.properties))
      );
      if (nested && child.type === 'array') {
        lines.push(`${indent}  ${JSON.stringify(key)} (list${optional})${description ? `: ${description}` : ''}, each item:`);
        lines.push(...resultShapeLines(child.items, `${indent}    `, depth + 1));
      } else if (nested) {
        lines.push(`${indent}  ${JSON.stringify(key)} (dict${optional})${description ? `: ${description}` : ''}:`);
        lines.push(...resultShapeLines(child, `${indent}    `, depth + 1).slice(1));
      } else {
        lines.push(`${indent}  ${JSON.stringify(key)} (${schemaToPython(child)}${optional})${description ? `: ${description}` : ''}`);
      }
    }
    return lines;
  }
  return [`${indent}${schemaToPython(schema)}`];
}

function exampleParams(inputSchema: unknown): string {
  const params = parameters(inputSchema);
  const first = params.find((param) => param.required) ?? params[0];
  return first ? `${first.name}="..."` : '';
}

/** Bifrost's generateTypeDefinitions for one tool, with this server's known result shapes. */
export function toolDocumentation(tool: CodeModeTool, instructions?: string): string {
  const rule = '# ============================================================================';
  const lines = [
    rule,
    `# Documentation for ${CODE_MODE_SERVER}.${tool.name} tool`,
    rule,
    '#',
    '# This file contains Python documentation for a specific tool on this MCP server.',
    '#',
    '# USAGE INSTRUCTIONS:',
    `# Call tools using: result = ${CODE_MODE_SERVER}.tool_name(param=value)`,
    '# No async/await needed - calls are synchronous.',
    `# Run independent calls at once: rs = gather([${CODE_MODE_SERVER}.tool_name.defer(param=value), ...])`,
    '# (up to 16 in parallel; results in the same order, failed ones as error values).',
    '#',
    '# CRITICAL - HANDLING RESPONSES:',
    '# A tool returns the decoded JSON when the server sends JSON: a dict or list,',
    '# or a number, bool or None. Any other text arrives as a str.',
    '# 1. Check the shape, not the whole value: print(type(r)), and print(sorted(r.keys())) for a dict.',
    '#    Printing a whole response puts all of it into your context.',
    '# 2. dict: r["key"] or r.get("key", default), never r.key. list: r[0].',
    '# 3. str holding JSON, often a field: data = json.decode(r["body"]); plain text raises.',
    '#',
    '# FAILED CALLS:',
    '# A call that fails returns an error value, not a result: hasattr(r, "error") is True and',
    '# r.error holds the message. Call fail(r.error) to stop the run, or skip it and carry on.',
    '#',
    '# Common errors: key "x" not in dict, dict has no .x field or method, string index',
    '# Fix: check type(r) first, then index the shape you actually got',
  ];
  let text = `${lines.join('\n')}\n`;
  const comment = instructionsComment(instructions);
  if (comment) text += `#\n${comment}`;
  text += `${rule}\n\n`;

  const params = parameters(tool.inputSchema).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  text += `def ${tool.name}(${formatPythonParams(tool.inputSchema)}) -> dict:\n    """\n`;
  if (tool.description) text += `    ${tool.description}\n\n`;
  if (params.length > 0) {
    text += '    Args:\n';
    for (const param of params) {
      text += `        ${param.name} (${param.type}): ${param.description ?? `${param.name} parameter`} (${param.required ? 'required' : 'optional'})\n`;
    }
    text += '\n';
  }
  text += '    Returns:\n';
  const resultSchema = CODE_MODE_RESULT_SCHEMAS[tool.name];
  if (resultSchema) {
    text += `${resultShapeLines(resultSchema, '        ').join('\n')}\n`;
  } else {
    text += '        The decoded JSON (usually a dict or list; a number, bool or None for a\n'
      + '        bare value), or a str when the server\'s text is not JSON.\n'
      + '        Check type(result) before indexing it.\n';
  }
  text += '\n    Example:\n';
  text += `        result = ${CODE_MODE_SERVER}.${tool.name}(${exampleParams(tool.inputSchema)})\n`;
  text += '        print(type(result))  # check the shape before indexing it\n';
  text += '        value = result.get("key") if type(result) == "dict" else result\n';
  text += '    """\n    ...\n\n';
  return text;
}

export function getToolDocs(catalog: CodeModeCatalog, server: string, tool: string): CodeModeText {
  const parsedServer = parseToolFilePath(server)?.server ?? server.trim();
  if (parsedServer.toLowerCase() !== CODE_MODE_SERVER) {
    return { text: `Server '${parsedServer}' not found. Available servers are:\n  - ${CODE_MODE_SERVER}\n`, isError: true };
  }
  const found = findTool(catalog.tools, tool);
  if (!found) {
    const available = catalog.tools.map((entry) => `  - ${entry.name}`).join('\n');
    return { text: `Tool '${tool}' not found in server '${CODE_MODE_SERVER}'. Available tools are:\n${available}\n`, isError: true };
  }
  return { text: toolDocumentation(found, catalog.instructions) };
}

// ---------------------------------------------------------------------------
// executeToolCode: the Starlark sandbox
// ---------------------------------------------------------------------------

/** What one nested tool call hands back to the script. */
export type ToolOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'error'; text: string };

export type ToolCall = (tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolOutcome>;

export interface ExecutionResult {
  result?: unknown;
  hasResult: boolean;
  logs: string[];
  errors?: { kind: string; message: string; hints: string[] };
  serverKeys: string[];
  failedToolCalls?: number;
}

export interface RunCodeOptions {
  /** Wall-clock budget for the whole run, tool calls and sleeps included. */
  timeoutMs: number;
  limits?: CodeModeLimits;
}

// Core's lib setting has no DOM types, so describe the WebAssembly calls used here.
type WasmModule = { readonly __wasmModule: unique symbol };
type WasmInstance = { readonly __wasmInstance: unique symbol };
const wasm = (globalThis as unknown as {
  WebAssembly: {
    compile(bytes: Uint8Array): Promise<WasmModule>;
    instantiate(module: WasmModule, imports: object): Promise<WasmInstance>;
  };
}).WebAssembly;

interface GoRuntime {
  argv: string[];
  importObject: object;
  exit: (code: number) => void;
  run(instance: WasmInstance): Promise<void>;
}

type HostOutcome = { kind: 'ok' | 'error' | 'fatal'; text: string };

interface SandboxHost {
  request: string;
  callTool(server: string, tool: string, argsJSON: string): Promise<HostOutcome>;
  sleep(milliseconds: number): Promise<HostOutcome>;
  done(resultJSON: string): void;
  cancel?: (reason: string) => void;
}

const WASM_NAME = 'codemode-starlark.wasm.gz';

// Go's loader prints a crashed instance's output with console.log, which would
// corrupt a stdio MCP transport; send it to stderr instead.
const goFs = (globalThis as { fs?: { writeSync?: (fd: number, buf: Uint8Array) => number } }).fs;
if (goFs && typeof goFs.writeSync === 'function' && !('readFileSync' in goFs)) {
  goFs.writeSync = (_fd, buf) => {
    process.stderr.write(buf);
    return buf.length;
  };
}

function resolveWasmPath(): string {
  const entrypoint = process.argv[1];
  let entrypointDir: string | undefined;
  if (entrypoint) {
    try {
      entrypointDir = path.dirname(realpathSync(entrypoint));
    } catch {
      entrypointDir = path.dirname(path.resolve(entrypoint));
    }
  }
  const candidates = [
    ...(entrypointDir ? [path.join(entrypointDir, 'assets', WASM_NAME), path.join(entrypointDir, '..', 'assets', WASM_NAME)] : []),
    path.join(process.cwd(), 'assets', WASM_NAME),
    path.join(process.cwd(), 'packages', 'core', 'assets', WASM_NAME),
    path.join(process.cwd(), 'packages', 'robloxstudio-mcp', 'dist', 'assets', WASM_NAME),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`Code mode sandbox not found. Expected ${WASM_NAME} in one of: ${candidates.join(', ')}`);
  return found;
}

let wasmModule: Promise<WasmModule> | undefined;

function sandboxModule(): Promise<WasmModule> {
  wasmModule ??= Promise.resolve()
    .then(() => wasm.compile(gunzipSync(readFileSync(resolveWasmPath()))))
    .catch((error: unknown) => {
      wasmModule = undefined;
      throw error;
    });
  return wasmModule;
}

function failure(message: string): ExecutionResult {
  return { hasResult: false, logs: [], serverKeys: [CODE_MODE_SERVER], errors: { kind: 'runtime', message, hints: [] } };
}

/**
 * Runs model-written Starlark with studio.<tool>(param=value) bound to `call`.
 *
 * Each run gets its own WebAssembly instance of Bifrost's sandbox. A script
 * reaches nothing but the bound tools, sleep, print and the json and math
 * modules: no Node APIs, files, network or environment. Step, memory, log,
 * tool-call and value-size limits are enforced inside the sandbox; the
 * wall-clock timeout here stops a run that is waiting on a tool or a sleep,
 * and aborts `signal` so calls still in flight can stop.
 */
export async function runCode(code: string, call: ToolCall, toolNames: Iterable<string>, options: RunCodeOptions): Promise<ExecutionResult> {
  let module: WasmModule;
  try {
    module = await sandboxModule();
  } catch (error) {
    return failure(`the code mode sandbox could not load: ${error instanceof Error ? error.message : String(error)}`);
  }

  const abort = new AbortController();
  const waiting = new Set<(outcome: HostOutcome) => void>();
  let stopReason: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let finish: (text: string) => void = () => {};
  const finished = new Promise<string>((resolve) => { finish = resolve; });

  // Every host promise settles: with the tool's answer, or as fatal once the run stops.
  const track = (work: (signal: AbortSignal) => Promise<HostOutcome>): Promise<HostOutcome> => {
    if (stopReason) return Promise.resolve({ kind: 'fatal', text: stopReason });
    return new Promise<HostOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: HostOutcome) => {
        if (settled) return;
        settled = true;
        waiting.delete(settle);
        resolve(outcome);
      };
      waiting.add(settle);
      work(abort.signal).then(settle, (error: unknown) => settle({ kind: 'error', text: error instanceof Error ? error.message : String(error) }));
    });
  };

  const stop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
    host.cancel?.(reason);
    abort.abort(new Error(reason));
    for (const settle of [...waiting]) settle({ kind: 'fatal', text: reason });
  };

  const key = `__codeModeHost_${randomUUID().replace(/-/g, '')}`;
  const host: SandboxHost = {
    request: JSON.stringify({ code, limits: options.limits ?? {}, bindings: { [CODE_MODE_SERVER]: [...toolNames] } }),
    callTool: (server, tool, argsJSON) => track(async (signal) => {
      if (server !== CODE_MODE_SERVER) return { kind: 'error', text: `unknown server ${server}` };
      let args: unknown;
      try {
        args = JSON.parse(argsJSON);
      } catch {
        return { kind: 'error', text: 'arguments are not valid JSON' };
      }
      return call(tool, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>, signal);
    }),
    sleep: (milliseconds) => track((signal) => new Promise<HostOutcome>((resolve) => {
      const wait = Math.max(0, Math.min(Number(milliseconds) || 0, 2 ** 31 - 1));
      const sleepTimer = setTimeout(() => resolve({ kind: 'ok', text: '' }), wait);
      signal.addEventListener('abort', () => clearTimeout(sleepTimer), { once: true });
    })),
    done: (text) => finish(text),
  };

  const GoClass = (globalThis as unknown as { Go: new () => GoRuntime }).Go;
  const go = new GoClass();
  let exitCode = 0;
  go.exit = (codeValue) => { exitCode = codeValue; };
  go.argv = ['codemode-starlark', key];
  (globalThis as Record<string, unknown>)[key] = host;
  try {
    const instance = await wasm.instantiate(module, go.importObject);
    // The time limit covers the script, not loading the sandbox.
    timer = setTimeout(() => stop(`Code timed out after ${options.timeoutMs} ms.`), options.timeoutMs);
    const exited = go.run(instance).then(() => undefined, (error: unknown) => error);
    const outcome = await Promise.race([finished, exited.then((error) => ({ exited: error }))]);
    if (typeof outcome !== 'string') {
      const detail = outcome.exited instanceof Error ? `: ${outcome.exited.message}` : exitCode ? ` (exit code ${exitCode})` : '';
      return failure(`the code mode sandbox stopped unexpectedly${detail}`);
    }
    const parsed = JSON.parse(outcome) as ExecutionResult;
    return { ...parsed, logs: parsed.logs ?? [], serverKeys: parsed.serverKeys ?? [CODE_MODE_SERVER] };
  } catch (error) {
    return failure(`the code mode sandbox stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    delete (globalThis as Record<string, unknown>)[key];
    if (!stopReason) {
      stopReason = 'Code mode run ended.';
      abort.abort(new Error(stopReason));
      for (const settle of [...waiting]) settle({ kind: 'fatal', text: stopReason });
    }
  }
}

/** Compact JSON with sorted keys (Bifrost indents it; compact saves tokens). */
export function compactJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map((name) => [name, sort((item as Record<string, unknown>)[name])]));
    }
    return item;
  };
  return JSON.stringify(sort(value)) ?? 'null';
}

function completionLine(failedCalls: number): string {
  if (failedCalls === 0) return 'Execution completed successfully.';
  if (failedCalls === 1) return 'Execution completed, but 1 nested tool call failed.';
  return `Execution completed, but ${failedCalls} nested tool calls failed.`;
}

/** Bifrost's executeToolCode response text. */
export function formatExecutionResult(result: ExecutionResult): CodeModeText {
  const serverKeys = result.serverKeys.join(', ');
  if (result.errors) {
    const logs = result.logs.length > 0 ? `\n\nPrint output:\n${result.logs.join('\n')}\n` : '';
    return {
      text: `Execution ${result.errors.kind} error:\n\n${result.errors.message}\n\nHints:\n${result.errors.hints.join('\n')}${logs}\n\nEnvironment:\n  Available server keys: ${serverKeys}`,
      isError: true,
    };
  }
  if (result.logs.length === 0 && !result.hasResult) {
    const hints = [
      'Add print() statements throughout your code to debug and see what\'s happening at each step',
      'Assign the final value to \'result\' variable if you want to return it: result = computed_value',
      'Check that your tool calls are actually executing and returning data',
    ];
    return {
      text: `Execution completed but produced no data:\n\nThe code executed without errors but returned no output (no print output and no result variable).\n\nHints:\n${hints.join('\n')}\n\nEnvironment:\n  Available server keys: ${serverKeys}`,
      isError: true,
    };
  }
  const done = completionLine(result.failedToolCalls ?? 0);
  let text = result.logs.length > 0 ? `Print output:\n${result.logs.join('\n')}\n\n${done}` : done;
  if (result.hasResult) text += `\nReturn value: ${compactJson(result.result)}`;
  return { text };
}
