import { serveStdio } from '@modelcontextprotocol/server/stdio';
import http from 'http';
import { createHttpServer, listenWithFactory, TOOL_HANDLERS } from './http-server.js';
import type { HttpSecurityOptions, RobloxStudioHttpApp } from './http-server.js';
import { resolveAuthToken } from './auth.js';
import { RobloxStudioTools } from './tools/index.js';
import { BridgeService } from './bridge-service.js';
import { ProxyBridgeService } from './proxy-bridge-service.js';
import type { ToolDefinition } from './tools/definitions.js';
import { createToolServer } from './mcp-runtime.js';
import type { ToolInvocationContext } from './mcp-runtime.js';
import { BoundedStdioTransport } from './stdio-transport.js';

export interface ServerConfig {
  name: string;
  version: string;
  tools: ToolDefinition[];
  /**
   * Installs this edition's Studio plugin. Runs only when this process owns the
   * Studio port: the plugin connects to the port owner, which accepts only its
   * own plugin version, so a forwarding session must not replace it.
   */
  installStudioPlugin?: () => Promise<void>;
}

export class RobloxStudioMCPServer {
  private tools: RobloxStudioTools;
  private bridge: BridgeService;
  private allowedToolNames: Set<string>;
  private config: ServerConfig;
  private bridgeMode: 'primary' | 'proxy' = 'primary';
  private httpHandle: http.Server | undefined;
  private primaryApp: RobloxStudioHttpApp | undefined;
  private promotionInterval: ReturnType<typeof setInterval> | undefined;
  private activityInterval: ReturnType<typeof setInterval> | undefined;
  private cleanupInterval: ReturnType<typeof setInterval> | undefined;

  constructor(config: ServerConfig) {
    this.config = config;
    this.allowedToolNames = new Set(config.tools.map(t => t.name));

    this.bridge = new BridgeService();
    this.tools = new RobloxStudioTools(this.bridge);
  }

  /** The tools of the bridge that currently serves Studio (it changes on promotion from proxy). */
  getTools(): RobloxStudioTools {
    return this.tools;
  }

  /** Runs one Studio tool by name, the same way the MCP front ends do. */
  async invokeTool(name: string, args: Record<string, unknown>, context: ToolInvocationContext): Promise<unknown> {
    if (!this.allowedToolNames.has(name)) throw new Error(`Unknown tool: ${name}`);
    const handler = TOOL_HANDLERS[name];
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    return handler(this.tools, args, context);
  }

  /** Whether a Studio plugin is connected to this process (undefined in proxy mode). */
  isPluginConnected(): boolean | undefined {
    return this.bridgeMode === 'primary' && this.primaryApp ? this.primaryApp.isPluginConnected() : undefined;
  }

  /**
   * Starts the Studio side only: the HTTP/WebSocket bridge the plugin connects to
   * (or proxy mode when another session owns the port). run() adds the stdio MCP
   * front end; other front ends (the Claude API session) call this directly.
   */
  async startBridge(): Promise<void> {
    const basePort = process.env.ROBLOX_STUDIO_PORT ? parseInt(process.env.ROBLOX_STUDIO_PORT) : 58741;
    // Bind loopback-only by default. Exposing the bridge on other interfaces
    // (e.g. 0.0.0.0) is an explicit opt-in via ROBLOX_STUDIO_HOST.
    const host = process.env.ROBLOX_STUDIO_HOST?.trim() || '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      console.error(
        `WARNING: ROBLOX_STUDIO_HOST=${host} exposes the MCP bridge beyond this machine. ` +
        'Anyone who can reach the port and knows the auth token can control Roblox Studio.',
      );
    }

    const auth = resolveAuthToken();
    const security: HttpSecurityOptions = {
      authToken: auth.token,
      authTokenHint: auth.source === 'env'
        ? 'The token comes from ROBLOX_STUDIO_AUTH_TOKEN.'
        : auth.filePath
          ? `The token is in ${auth.filePath}.`
          : undefined,
      allowedOrigins: (process.env.ROBLOX_STUDIO_ALLOWED_ORIGINS || '')
        .split(',')
        .map((o) => o.trim())
        .filter((o) => o !== ''),
    };
    if (auth.source === 'disabled') {
      console.error('WARNING: ROBLOX_STUDIO_NO_AUTH is set - tool endpoints accept unauthenticated requests.');
    } else if (auth.filePath) {
      console.error(`Auth token loaded from ${auth.filePath} (HTTP clients must send X-MCP-Auth or Authorization: Bearer)`);
    }

    let boundPort = 0;

    // Try to bind as primary on basePort only — secondary sessions must NOT
    // claim a different "primary" port, because Studio connects its delivery
    // stream to basePort. A successful bind on basePort+1..+4 would create a
    // fake primary whose bridge queue has no Studio consumer, hanging tool
    // calls until they time out. The intended multi-session pattern is: first
    // session = primary, every subsequent session = proxy forwarding to
    // basePort. This matches the official Roblox Studio MCP
    // (Roblox/studio-rust-mcp-server, main.rs:43).
    try {
      const result = await listenWithFactory(
        () => createHttpServer(this.tools, this.bridge, this.allowedToolNames, this.config, security),
        host,
        basePort,
        1,
      );
      this.httpHandle = result.server;
      boundPort = result.port;
      this.primaryApp = result.app;
      console.error(`HTTP server listening on ${host}:${boundPort} for Studio plugin (primary mode)`);
      console.error(`Streamable HTTP MCP endpoint: http://localhost:${boundPort}/mcp`);
      await this.installStudioPlugin();
    } catch (error) {
      await this.primaryApp?.cleanup().catch(() => {});
      if (process.env.ROBLOX_STUDIO_REQUIRE_PRIMARY === '1') {
        console.error(
          `Port ${basePort} is unavailable and ROBLOX_STUDIO_REQUIRE_PRIMARY=1; refusing proxy mode`,
        );
        throw error;
      }
      // basePort taken — another MCP subprocess owns the plugin connection.
      // Fall back to proxy mode and forward all bridge calls through it.
      this.bridgeMode = 'proxy';
      this.primaryApp = undefined;
      const proxyBridge = new ProxyBridgeService(`http://localhost:${basePort}`, auth.token);
      await proxyBridge.waitForInitialRefresh();
      this.bridge = proxyBridge;
      this.tools = new RobloxStudioTools(this.bridge);
      console.error(`Port ${basePort} in use - entering proxy mode (forwarding to localhost:${basePort})`);
      const primaryVersion = proxyBridge.getPrimaryVersion();
      if (primaryVersion !== undefined && primaryVersion !== this.config.version) {
        console.error(
          `Port ${basePort} is owned by MCP server v${primaryVersion}; this v${this.config.version} session ` +
          'forwards to it and leaves its Studio plugin installed. Close the older session to use ' +
          `v${this.config.version}; this session takes the port and installs its plugin once it is free.`,
        );
      }

      // Periodically try to promote to primary if the port frees up.
      // Single-attempt bind for the same reason as the initial bind above —
      // only basePort receives the real Studio delivery stream, so promoting
      // to basePort+1 would create another fake primary.
      //
      // Build the candidate primary infrastructure on local vars first; only
      // swap this.bridge / this.tools AFTER the bind succeeds. The previous
      // version swapped synchronously before the await, leaving a brief window
      // each interval where tool calls would land on a regular BridgeService
      // with no downstream Studio consumer (queue with no consumer → 30s
      // timeout).
      const promotionIntervalMs = parseInt(process.env.ROBLOX_STUDIO_PROXY_PROMOTION_INTERVAL_MS || '5000');
      let promoting = false;
      this.promotionInterval = setInterval(async () => {
        if (promoting) return;
        promoting = true;
        let promoted = false;
        let candidateBridge: BridgeService | undefined;
        let candidateTools: RobloxStudioTools | undefined;
        try {
          const result = await listenWithFactory(
            () => {
              candidateBridge = new BridgeService();
              candidateTools = new RobloxStudioTools(candidateBridge);
              return createHttpServer(candidateTools, candidateBridge, this.allowedToolNames, this.config, security);
            },
            host,
            basePort,
            1,
          );
          // Bind succeeded — atomically swap to primary mode (synchronous from here).
          // Stop the proxy bridge's background refresh before dropping the reference
          // so its setInterval doesn't keep the object alive past the swap.
          const oldBridge = this.bridge;
          const oldTools = this.tools;
          this.bridge = candidateBridge!;
          this.tools = candidateTools!;
          if (oldBridge instanceof ProxyBridgeService) {
            oldBridge.stop();
          }
          this.httpHandle = result.server;
          boundPort = result.port;
          this.primaryApp = result.app;
          this.bridgeMode = 'primary';
          this.primaryApp.setMCPServerActive(true);
          console.error(`Promoted from proxy to primary on port ${boundPort}`);
          if (this.promotionInterval) clearInterval(this.promotionInterval);
          promoted = true;
          await oldTools.dispose();
        } catch {
          if (candidateTools && candidateTools !== this.tools) {
            await candidateTools.dispose().catch(() => {});
          }
          // basePort still taken — no candidate app was created, leave proxy bridge live.
        } finally {
          promoting = false;
        }
        if (promoted) await this.installStudioPlugin();
      }, promotionIntervalMs);
    }

  }

  /**
   * Marks a front end as active (the plugin shows this) and starts the periodic
   * connection status log and request cleanup. Call once, after startBridge().
   */
  markFrontEndActive(): void {
    if (this.primaryApp) {
      this.primaryApp.setMCPServerActive(true);
    }

    console.error(this.bridgeMode === 'primary'
      ? 'MCP server marked as active (primary mode)'
      : 'MCP server active in proxy mode - forwarding requests to primary');

    console.error('Waiting for Studio plugin to connect...');

    this.activityInterval = setInterval(() => {
      if (this.primaryApp) this.primaryApp.trackMCPActivity();

      if (this.bridgeMode === 'primary' && this.primaryApp) {
        const pluginConnected = this.primaryApp.isPluginConnected();
        const mcpActive = this.primaryApp.isMCPServerActive();

        if (pluginConnected && mcpActive) {
          // All good
        } else if (pluginConnected && !mcpActive) {
          console.error('Studio plugin connected, but MCP server inactive');
        } else if (!pluginConnected && mcpActive) {
          console.error('MCP server active, waiting for Studio plugin...');
        } else {
          console.error('Waiting for connections...');
        }
      }
    }, 5000);

    this.cleanupInterval = setInterval(() => {
      this.bridge.cleanupOldRequests();
      this.bridge.cleanupStalePeers();
    }, 5000);
  }

  /** Stops the bridge started by startBridge(); does not exit the process. */
  async stopBridge(): Promise<void> {
    if (this.activityInterval) clearInterval(this.activityInterval);
    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    if (this.promotionInterval) clearInterval(this.promotionInterval);
    this.primaryApp?.setMCPServerActive(false);
    this.bridge.clearAllPendingRequests();
    if (this.bridge instanceof ProxyBridgeService) {
      this.bridge.stop();
    }
    await this.primaryApp?.cleanup().catch(() => {});
    if (this.httpHandle) this.httpHandle.close();
    await this.tools.dispose();
  }

  async run() {
    await this.startBridge();

    // The v2 entry negotiates 2026-07-28 while retaining one factory-backed
    // compatibility path for 2025 clients.
    const stdioHandle = serveStdio(
      (context) => createToolServer({
        config: this.config,
        getTools: () => this.tools,
        allowedTools: this.allowedToolNames,
        era: context.era,
        invoke: async (tools, name, args, invocation) => {
          const handler = TOOL_HANDLERS[name];
          if (!handler) throw new Error(`Unknown tool: ${name}`);
          return handler(tools, args, invocation);
        },
      }),
      {
        transport: new BoundedStdioTransport(),
        onerror: (error) => console.error('[mcp:stdio]', error),
      },
    );
    console.error(`${this.config.name} v${this.config.version} running on stdio`);

    this.markFrontEndActive();

    const shutdown = async () => {
      console.error('Shutting down MCP server...');
      if (this.activityInterval) clearInterval(this.activityInterval);
      if (this.cleanupInterval) clearInterval(this.cleanupInterval);
      if (this.promotionInterval) clearInterval(this.promotionInterval);
      this.primaryApp?.setMCPServerActive(false);
      this.bridge.clearAllPendingRequests();
      if (this.bridge instanceof ProxyBridgeService) {
        this.bridge.stop();
      }
      await stdioHandle.close().catch(() => {});
      await this.primaryApp?.cleanup().catch(() => {});
      if (this.httpHandle) this.httpHandle.close();
      await this.tools.dispose();
      process.exit(0);
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGHUP', shutdown);

    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
  }

  /** Never throws: a failed install must not cost this process the port it owns. */
  private async installStudioPlugin(): Promise<void> {
    if (!this.config.installStudioPlugin) return;
    try {
      await this.config.installStudioPlugin();
    } catch (err) {
      console.error(`[install-plugin] Auto-install skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
