// `robloxstudio-mcp claude`: a terminal session with Claude (Anthropic models
// only) driving Roblox Studio through the Messages API, with tool search and
// programmatic tool calling. Runs the Studio bridge in this process instead of
// the stdio MCP front end, so it needs no MCP client.
import Anthropic from '@anthropic-ai/sdk';
import { createWriteStream } from 'fs';
import os from 'os';
import path from 'path';
import { createInterface } from 'node:readline/promises';
import { format } from 'util';
import { RobloxStudioMCPServer, type ServerConfig } from '../server.js';
import {
  CLAUDE_DEFAULT_EFFORT,
  CLAUDE_DEFAULT_MODEL,
  ClaudeStudioSession,
  type ClaudeEffort,
  type ClaudeTurnSummary,
} from './session.js';
import { CLAUDE_DEFAULT_ALWAYS_LOADED, type ClaudeCallMode, type ClaudeToolSearch } from './tools.js';

const EFFORTS: readonly ClaudeEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CALL_MODES: readonly ClaudeCallMode[] = ['auto', 'code', 'off'];
const SEARCH_MODES: readonly ClaudeToolSearch[] = ['bm25', 'regex', 'off'];

export const CLAUDE_CLI_USAGE = `Usage: robloxstudio-mcp claude [options] [prompt]

Talk to Claude (Anthropic API) with Roblox Studio tools, using tool search and
programmatic tool calling. With a prompt, runs that one turn and exits.

Options:
  --model <id>          Claude model (default ${CLAUDE_DEFAULT_MODEL})
  --effort <level>      low | medium | high | xhigh | max (default ${CLAUDE_DEFAULT_EFFORT})
  --calls <mode>        auto: tools callable directly or from code (default)
                        code: from code execution only; off: direct only
  --tool-search <mode>  bm25 (default) | regex | off (send every tool up front)
  --always-load <list>  comma-separated tools loaded without search
                        (default ${CLAUDE_DEFAULT_ALWAYS_LOADED.join(',')})
  --no-fallback         turn off server-side refusal fallbacks
  --verbose             show Studio bridge logs here instead of the log file

Credentials: run \`ant auth login\` once, or set ANTHROPIC_API_KEY. API usage is
billed to that Anthropic account (code execution as well), not to a Claude plan.
In the session: /clear starts over, /exit quits, Ctrl+C cancels a running turn.`;

export interface ClaudeCliOptions {
  model: string;
  effort: ClaudeEffort;
  callMode: ClaudeCallMode;
  toolSearch: ClaudeToolSearch;
  alwaysLoaded: string[];
  fallbacks: boolean;
  verbose: boolean;
  prompt?: string;
  help: boolean;
}

export function parseClaudeCliArgs(argv: readonly string[]): ClaudeCliOptions {
  const options: ClaudeCliOptions = {
    model: CLAUDE_DEFAULT_MODEL,
    effort: CLAUDE_DEFAULT_EFFORT,
    callMode: 'auto',
    toolSearch: 'bm25',
    alwaysLoaded: [...CLAUDE_DEFAULT_ALWAYS_LOADED],
    fallbacks: true,
    verbose: false,
    help: false,
  };
  const words: string[] = [];
  const value = (flag: string, index: number): string => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return next;
  };
  const oneOf = <T extends string>(flag: string, input: string, allowed: readonly T[]): T => {
    if (!(allowed as readonly string[]).includes(input)) throw new Error(`${flag} must be one of ${allowed.join(', ')}`);
    return input as T;
  };
  // Flags that only apply to the stdio MCP server are accepted and ignored here.
  const passThrough = new Set(['--auto-install-plugin', '--code-mode']);
  const passThroughWithValue = new Set(['--plugin-path', '--open-cloud-key', '--creator-id', '--creator-group-id']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--model': options.model = value(arg, i++); break;
      case '--effort': options.effort = oneOf(arg, value(arg, i++), EFFORTS); break;
      case '--calls': options.callMode = oneOf(arg, value(arg, i++), CALL_MODES); break;
      case '--tool-search': options.toolSearch = oneOf(arg, value(arg, i++), SEARCH_MODES); break;
      case '--always-load':
        options.alwaysLoaded = value(arg, i++).split(',').map((name) => name.trim()).filter(Boolean);
        break;
      case '--no-fallback': options.fallbacks = false; break;
      case '--verbose': options.verbose = true; break;
      case '-h':
      case '--help': options.help = true; break;
      default:
        if (passThrough.has(arg)) break;
        if (passThroughWithValue.has(arg)) { i++; break; }
        if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
        words.push(arg);
    }
  }
  if (words.length > 0) options.prompt = words.join(' ');
  return options;
}

function count(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function formatTurnSummary(summary: ClaudeTurnSummary): string {
  const calls = summary.directCalls + summary.programmaticCalls;
  return [
    `${summary.requests} request${summary.requests === 1 ? '' : 's'}`,
    `${count(summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens)} input (${count(summary.cacheReadTokens)} cached)`,
    `${count(summary.outputTokens)} output`,
    `${calls} Studio call${calls === 1 ? '' : 's'}${summary.programmaticCalls ? `, ${summary.programmaticCalls} from code` : ''}`,
    ...(summary.searches ? [`${summary.searches} tool search${summary.searches === 1 ? '' : 'es'}`] : []),
  ].join(' · ');
}

function describeError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) {
    return 'The Anthropic API rejected the credentials. Run `ant auth login`, or set ANTHROPIC_API_KEY.';
  }
  if (error instanceof Anthropic.PermissionDeniedError) return `Permission denied: ${error.message}`;
  if (error instanceof Anthropic.RateLimitError) return `Rate limited; try again shortly. ${error.message}`;
  if (error instanceof Anthropic.BadRequestError) return `The API rejected the request: ${error.message}`;
  if (error instanceof Anthropic.APIError) return `API error${error.status ? ` ${error.status}` : ''}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export async function runClaudeCli(argv: readonly string[], config: ServerConfig): Promise<number> {
  let options: ClaudeCliOptions;
  try {
    options = parseClaudeCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${CLAUDE_CLI_USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${CLAUDE_CLI_USAGE}\n`);
    return 0;
  }

  const tty = process.stderr.isTTY === true;
  const dim = (text: string) => (tty ? `\x1b[2m${text}\x1b[22m` : text);
  const status = (text: string) => process.stderr.write(`${dim(text)}\n`);

  // The bridge logs to console.error; keep the terminal for the conversation.
  const logPath = path.join(os.tmpdir(), 'robloxstudio-mcp-claude.log');
  if (!options.verbose) {
    const log = createWriteStream(logPath, { flags: 'a' });
    console.error = (...args: unknown[]) => { log.write(`${new Date().toISOString()} ${format(...args)}\n`); };
    console.warn = console.error;
  }

  const server = new RobloxStudioMCPServer(config);
  try {
    await server.startBridge();
  } catch (error) {
    process.stderr.write(`Could not start the Studio bridge: ${describeError(error)}\n`);
    return 1;
  }
  server.markFrontEndActive();

  const session = new ClaudeStudioSession({
    client: new Anthropic(),
    definitions: config.tools,
    invoke: (name, args, context) => server.invokeTool(name, args, context),
    model: options.model,
    effort: options.effort,
    callMode: options.callMode,
    toolSearch: options.toolSearch,
    alwaysLoaded: options.alwaysLoaded,
    fallbacks: options.fallbacks,
    events: {
      text: (delta) => process.stdout.write(delta),
      toolSearch: (query) => status(`  searching tools: ${query}`),
      script: (code) => status(`  running a script (${code.split('\n').length} lines)`),
      toolCall: ({ name, programmatic }) => status(`  → ${name}${programmatic ? ' (from code)' : ''}`),
      toolResult: ({ name, ok, ms }) => { if (!ok) status(`  ✗ ${name} failed after ${ms} ms`); },
      notice: (message) => process.stderr.write(`${message}\n`),
    },
  });

  const connected = server.isPluginConnected();
  status(`Claude ${options.model} · effort ${options.effort} · tool search ${options.toolSearch} · calls ${options.callMode}`
    + `${options.verbose ? '' : ` · bridge log ${logPath}`}`);
  if (connected === false) status('Waiting for the Studio plugin: open Roblox Studio with the MCP plugin enabled.');

  let controller: AbortController | undefined;
  const runTurn = async (text: string): Promise<boolean> => {
    controller = new AbortController();
    try {
      const summary = await session.send(text, controller.signal);
      process.stdout.write('\n');
      status(formatTurnSummary(summary));
      return summary.kept;
    } catch (error) {
      process.stderr.write(`\n${describeError(error)}\n`);
      return false;
    } finally {
      controller = undefined;
    }
  };
  const stop = async (code: number) => {
    await server.stopBridge().catch(() => {});
    return code;
  };

  if (options.prompt !== undefined) {
    process.on('SIGINT', () => controller?.abort());
    const ok = await runTurn(options.prompt);
    return stop(ok ? 0 : 1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => {
    if (controller) controller.abort();
    else rl.close();
  });
  status('Type a request. /clear starts over, /exit quits, Ctrl+C cancels a running turn.');
  rl.setPrompt('\nyou> ');
  rl.prompt();
  // The async iterator buffers lines typed (or piped) while a turn runs.
  for await (const raw of rl) {
    const line = raw.trim();
    if (line === '/exit' || line === '/quit') break;
    if (line === '/clear') {
      session.messages.length = 0;
      session.container = undefined;
      status('Conversation cleared.');
    } else if (line) {
      process.stdout.write('\n');
      await runTurn(line);
    }
    rl.prompt();
  }
  rl.close();
  return stop(0);
}
