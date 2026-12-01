#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RocketChatClient } from './client.js';
import { loadConfig } from './config.js';
import { RoomResolver } from './rooms.js';
import { registerTools } from './tools.js';
import { VERSION } from './version.js';

const INSTRUCTIONS = `Rocket.Chat tools acting as the configured user.
- Rooms can be referenced as "#channel", "@username" (direct message), room ID, room title or a room link. Use list_rooms / find when unsure.
- Start with get_unread for "what did I miss", read_messages / read_thread to read, search_messages to search.
- send_message / send_file post visibly on behalf of the user: always show the exact text, file and destination and get explicit confirmation first.
- download_file saves message attachments locally (messageId from read_messages output) and returns the saved paths.
- If a tool answers "TWO-FACTOR CODE REQUIRED", ask the user for the code and repeat the same call with twoFactorCode. Never guess codes.`;

async function main(): Promise<void> {
  const loaded = loadConfig();
  const server = new McpServer({ name: 'rocketchat-mcp', version: VERSION }, { instructions: INSTRUCTIONS });

  if (loaded.ok) {
    const client = new RocketChatClient(loaded.config);
    registerTools(server, { config: loaded.config, client, rooms: new RoomResolver(client) });
  } else {
    // Keep the server alive so the client shows a readable error on tool calls instead of a dead process.
    console.error(`[rocketchat-mcp] configuration error: ${loaded.error}`);
    registerTools(server, { error: loaded.error });
  }

  await server.connect(new StdioServerTransport());
  console.error(
    `[rocketchat-mcp] v${VERSION} running on stdio${loaded.ok ? ` for ${loaded.config.url}${loaded.config.readOnly ? ' (read-only)' : ''}` : ''}`,
  );
}

main().catch((err) => {
  console.error('[rocketchat-mcp] fatal:', err);
  process.exit(1);
});
