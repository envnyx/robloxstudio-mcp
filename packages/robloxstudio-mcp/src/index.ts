import { RobloxStudioMCPServer, getAllTools, runClaudeCli } from '@chrrxs/robloxstudio-mcp-core';
import { createRequire } from 'module';
import { installBundledPlugin, installPlugin } from './install-plugin.js';

const flagValue = (flag: string): string | undefined => {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
};

const installBundledOnly = process.argv.includes('--install-bundled-plugin');
const installWithFallback = process.argv.includes('--install-plugin');

if (installBundledOnly || installWithFallback) {
  const install = installBundledOnly
    ? installBundledPlugin
    : installPlugin;
  await install({ sourcePath: flagValue('--plugin-path') }).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
} else {
  const autoInstallPlugin = process.argv.includes('--auto-install-plugin');

  const openCloudKey = flagValue('--open-cloud-key');
  const creatorId = flagValue('--creator-id');
  const creatorGroupId = flagValue('--creator-group-id');

  if (openCloudKey) process.env.ROBLOX_OPEN_CLOUD_API_KEY = openCloudKey;
  if (creatorId) process.env.ROBLOX_CREATOR_USER_ID = creatorId;
  if (creatorGroupId) process.env.ROBLOX_CREATOR_GROUP_ID = creatorGroupId;
  if (process.argv.includes('--code-mode')) process.env.ROBLOX_MCP_CODE_MODE = '1';

  const require = createRequire(import.meta.url);
  const { version: VERSION } = require('../package.json');

  const config = {
    name: 'robloxstudio-mcp',
    version: VERSION,
    tools: getAllTools(),
    installStudioPlugin: autoInstallPlugin
      ? () => installBundledPlugin({
        sourcePath: flagValue('--plugin-path'),
        log: (message: string) => console.error(`[install-plugin] ${message}`),
        warn: (message: string) => console.error(message),
      })
      : undefined,
  };

  if (process.argv[2] === 'claude') {
    // A Claude API session (Anthropic models, tool search and programmatic tool
    // calling) in this terminal instead of the stdio MCP server.
    process.exit(await runClaudeCli(process.argv.slice(3), config));
  }

  const server = new RobloxStudioMCPServer(config);

  server.run().catch((error) => {
    console.error('Server failed to start:', error);
    process.exit(1);
  });
}
