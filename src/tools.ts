import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  RateLimitError,
  RocketChatApiError,
  TwoFactorInvalidError,
  TwoFactorRequiredError,
  type RocketChatClient,
  type TwoFactorInput,
} from './client.js';
import type { Config } from './config.js';
import {
  defaultDownloadDir,
  fileRefsFromMessage,
  formatBytes,
  guessMimeType,
  saveResponse,
  type FileRef,
} from './files.js';
import { formatMessage, normalizeDateInput, toDate, toIso, type RcMessage } from './format.js';
import {
  historyEndpoint,
  permalink,
  roomKind,
  roomLabel,
  subToRoom,
  type ResolvedRoom,
  type RoomResolver,
  type Subscription,
} from './rooms.js';

export interface Services {
  config: Config;
  client: RocketChatClient;
  rooms: RoomResolver;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const twoFactorShape = {
  twoFactorCode: z
    .string()
    .optional()
    .describe(
      'Two-factor code. Provide ONLY after a previous call failed with "TWO-FACTOR CODE REQUIRED"; ask the user for it, never guess.',
    ),
  twoFactorMethod: z
    .enum(['totp', 'email'])
    .optional()
    .describe('2FA method named in the error message. Defaults to the method the server last asked for.'),
};

type TwoFactorArgs = { twoFactorCode?: string; twoFactorMethod?: 'totp' | 'email' };

function tfOf(args: TwoFactorArgs): TwoFactorInput | undefined {
  return args.twoFactorCode ? { code: args.twoFactorCode, method: args.twoFactorMethod } : undefined;
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function describeError(err: unknown): string {
  if (err instanceof TwoFactorRequiredError) {
    if (err.method === 'password') {
      return (
        'Rocket.Chat asks for password confirmation for this request (the account has no TOTP/email 2FA enabled). ' +
        'This MCP server never handles passwords. Ask the user to do this action in the Rocket.Chat UI or to enable 2FA in their profile.'
      );
    }
    const how =
      err.method === 'email'
        ? err.codeGenerated
          ? "A one-time code has just been sent to the user's email."
          : "The user needs the code from their email."
        : 'The user needs the current 6-digit code from their authenticator app.';
    return (
      `TWO-FACTOR CODE REQUIRED (method: ${err.method}). ${how} ` +
      `Ask the user for the code, then call this tool again with the same arguments plus twoFactorCode="<code>" and twoFactorMethod="${err.method}". Never guess the code.`
    );
  }
  if (err instanceof TwoFactorInvalidError) {
    return 'The two-factor code was rejected (invalid or expired). Ask the user for a fresh code and retry.';
  }
  if (err instanceof RateLimitError) {
    const wait = err.retryAfterMs !== undefined ? ` Retry in about ${Math.ceil(err.retryAfterMs / 1000)} s.` : '';
    return `Rocket.Chat rate limit reached.${wait} Use fewer calls (e.g. smaller maxRooms) or wait before retrying.`;
  }
  if (err instanceof RocketChatApiError) {
    if (err.status === 401) {
      return 'Authentication failed (HTTP 401). Check ROCKETCHAT_USER_ID and ROCKETCHAT_AUTH_TOKEN: the token may be revoked, regenerated or expired.';
    }
    if (err.status === 403) return `Access denied (HTTP 403): ${err.message}`;
    return `Rocket.Chat API error (HTTP ${err.status}${err.errorType ? `, ${err.errorType}` : ''}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function subLine(s: Subscription): string {
  const parts = [`${roomLabel(subToRoom(s))} [${roomKind(s.t, s.prid)}] id=${s.rid}`];
  if (s.unread) parts.push(`unread=${s.unread}`);
  if (s.userMentions) parts.push(`mentions=${s.userMentions}`);
  if (s.groupMentions) parts.push(`group_mentions=${s.groupMentions}`);
  if (s.tunread?.length) parts.push(`unread_threads=${s.tunread.length}`);
  if (s.f) parts.push('favorite');
  if (s.archived) parts.push('archived');
  return parts.join(' ');
}

function chronological(messages: RcMessage[]): RcMessage[] {
  return [...messages].sort((a, b) => (toDate(a.ts)?.getTime() ?? 0) - (toDate(b.ts)?.getTime() ?? 0));
}

interface HistoryResponse {
  messages?: RcMessage[];
}

/** Destination for sending: explicit room, or the room of the thread root message. */
async function resolveSendTarget(
  { client, rooms }: Services,
  room: string | undefined,
  threadId: string | undefined,
  tf: TwoFactorInput | undefined,
): Promise<ResolvedRoom> {
  if (room) return rooms.resolve(room, { createDirect: true, twoFactor: tf });
  if (threadId) {
    const { message } = await client.get<{ message: RcMessage }>('chat.getMessage', { msgId: threadId }, tf);
    return rooms.resolve(message.rid, { twoFactor: tf });
  }
  throw new Error('Provide "room" or "threadId".');
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer, services: Services | { error: string }): void {
  function tool<S extends z.ZodRawShape>(
    name: string,
    meta: { title: string; description: string; annotations: ToolAnnotations },
    shape: S,
    handler: (args: z.infer<z.ZodObject<S>>, s: Services) => Promise<string>,
  ): void {
    const callback = async (args: z.infer<z.ZodObject<S>>): Promise<CallToolResult> => {
      if ('error' in services) {
        return errorResult(
          `Rocket.Chat MCP is not configured: ${services.error}. ` +
            'Set ROCKETCHAT_URL, ROCKETCHAT_USER_ID and ROCKETCHAT_AUTH_TOKEN in the MCP server configuration.',
        );
      }
      try {
        return textResult(await handler(args, services));
      } catch (err) {
        return errorResult(describeError(err));
      }
    };
    // The SDK's generic typing of registerTool is very deep; the runtime contract is the same.
    (server.registerTool as any)(name, { ...meta, inputSchema: shape }, callback);
  }

  const readOnly = 'error' in services ? false : services.config.readOnly;

  // ----- whoami -------------------------------------------------------------
  tool(
    'whoami',
    {
      title: 'Check Rocket.Chat connection',
      description: 'Checks the connection and shows the authenticated Rocket.Chat user and server version.',
      annotations: READ_ONLY,
    },
    { ...twoFactorShape },
    async (args, { client, config }) => {
      const tf = tfOf(args);
      const me = await client.get<{ _id: string; username: string; name?: string; status?: string }>('me', undefined, tf);
      let version = '';
      try {
        const info = await client.get<{ version?: string; info?: { version?: string } }>('/api/info');
        version = info.version ?? info.info?.version ?? '';
      } catch {
        /* version is optional */
      }
      return [
        `Connected to ${config.url}${version ? ` (Rocket.Chat ${version})` : ''}`,
        `User: @${me.username}${me.name ? ` (${me.name})` : ''}, id=${me._id}${me.status ? `, status=${me.status}` : ''}`,
        config.readOnly ? 'Mode: read-only (sending is disabled).' : 'Mode: read & send.',
      ].join('\n');
    },
  );

  // ----- list_rooms ---------------------------------------------------------
  tool(
    'list_rooms',
    {
      title: 'List my Rocket.Chat rooms',
      description:
        'Lists rooms the user is a member of (channels, private groups, direct messages, discussions) with unread counters, most recently active first. ' +
        'Use it to find room names/IDs for other tools.',
      annotations: READ_ONLY,
    },
    {
      type: z.enum(['all', 'channels', 'private', 'direct', 'discussions']).default('all').describe('Filter by room type.'),
      unreadOnly: z.boolean().default(false).describe('Only rooms with unread messages or mentions.'),
      filter: z.string().optional().describe('Case-insensitive substring of the room name or title.'),
      limit: z.number().int().min(1).max(500).default(100),
      ...twoFactorShape,
    },
    async (args, { rooms }) => {
      const subs = await rooms.subscriptions(true, tfOf(args));
      const needle = args.filter?.trim().toLowerCase();
      const filtered = subs.filter((s) => {
        switch (args.type) {
          case 'channels':
            if (s.t !== 'c' || s.prid) return false;
            break;
          case 'private':
            if (s.t !== 'p' || s.prid) return false;
            break;
          case 'direct':
            if (s.t !== 'd') return false;
            break;
          case 'discussions':
            if (!s.prid) return false;
            break;
        }
        if (args.unreadOnly && !(s.unread || s.userMentions || s.tunread?.length)) return false;
        if (needle && !`${s.name} ${s.fname ?? ''}`.toLowerCase().includes(needle)) return false;
        return true;
      });
      if (filtered.length === 0) return 'No rooms match the given filters.';
      const shown = filtered.slice(0, args.limit);
      return [
        `${shown.length} of ${filtered.length} room(s), most recently active first:`,
        ...shown.map(subLine),
      ].join('\n');
    },
  );

  // ----- find ---------------------------------------------------------------
  tool(
    'find',
    {
      title: 'Find users or rooms',
      description:
        "Searches users and rooms on the server by name (Rocket.Chat spotlight). Returns users and rooms the user has NOT joined yet; use list_rooms for joined rooms.",
      annotations: READ_ONLY,
    },
    {
      query: z.string().min(1).describe('Name, username or room name fragment.'),
      type: z.enum(['users', 'rooms']).optional().describe('Restrict to users or rooms.'),
      ...twoFactorShape,
    },
    async (args, { client }) => {
      const res = await client.get<{
        users?: { _id: string; username: string; name?: string; status?: string }[];
        rooms?: { _id: string; name?: string; fname?: string; t: string }[];
      }>('spotlight', { query: args.query, type: args.type }, tfOf(args));
      const lines: string[] = [];
      if (args.type !== 'rooms') {
        lines.push(`Users (${res.users?.length ?? 0}):`);
        for (const u of res.users ?? []) {
          lines.push(`  @${u.username}${u.name ? ` (${u.name})` : ''}${u.status ? ` status=${u.status}` : ''} id=${u._id}`);
        }
      }
      if (args.type !== 'users') {
        lines.push(`Rooms not joined (${res.rooms?.length ?? 0}):`);
        for (const r of res.rooms ?? []) {
          lines.push(`  ${roomLabel({ type: r.t, name: r.name ?? r._id, fname: r.fname })} [${roomKind(r.t)}] id=${r._id}`);
        }
      }
      return lines.join('\n');
    },
  );

  // ----- read_messages ------------------------------------------------------
  tool(
    'read_messages',
    {
      title: 'Read room messages',
      description:
        'Reads the latest messages of a room (channel, private group or direct message), returned oldest first. ' +
        'Does not mark messages as read. Use latest/oldest (ISO 8601) or offset to page through history.',
      annotations: READ_ONLY,
    },
    {
      room: z.string().min(1).describe('Room: "#channel", "@username" (direct message), room ID, room title or room link.'),
      count: z.number().int().min(1).max(100).default(30).describe('How many messages to fetch (max 100).'),
      offset: z.number().int().min(0).optional().describe('Skip this many newest messages.'),
      oldest: z.string().optional().describe('Only messages after this time (ISO 8601).'),
      latest: z.string().optional().describe('Only messages before this time (ISO 8601). Use for paging back.'),
      includeSystemMessages: z.boolean().default(false).describe('Include "user joined", "topic changed" etc.'),
      ...twoFactorShape,
    },
    async (args, { client, rooms }) => {
      const tf = tfOf(args);
      const room = await rooms.resolve(args.room, { twoFactor: tf });
      const res = await client.get<HistoryResponse>(
        historyEndpoint(room.type),
        {
          roomId: room.id,
          count: args.count,
          offset: args.offset,
          oldest: normalizeDateInput(args.oldest, 'oldest'),
          latest: normalizeDateInput(args.latest, 'latest'),
        },
        tf,
      );
      const raw = chronological(res.messages ?? []);
      const messages = args.includeSystemMessages ? raw : raw.filter((m) => !m.t);
      const hidden = raw.length - messages.length;

      const lines = [
        `${roomLabel(room)} [${roomKind(room.type, room.prid)}] id=${room.id}: ${messages.length} message(s), oldest first` +
          (hidden ? ` (${hidden} system message(s) hidden)` : ''),
      ];
      if (messages.length === 0) lines.push('(no messages in this range)');
      lines.push(...messages.map((m) => formatMessage(m)));
      if (raw.length >= args.count && raw[0]) {
        lines.push(`More messages may exist. For older ones call read_messages with latest="${toIso(raw[0].ts)}".`);
      }
      return lines.join('\n');
    },
  );

  // ----- read_thread --------------------------------------------------------
  tool(
    'read_thread',
    {
      title: 'Read thread replies',
      description: 'Reads a thread: the root message and its replies (oldest first).',
      annotations: READ_ONLY,
    },
    {
      threadId: z.string().min(1).describe('ID of the thread root message (the "thread=" value, or the id of a message with "replies=").'),
      count: z.number().int().min(1).max(100).default(50),
      offset: z.number().int().min(0).default(0),
      ...twoFactorShape,
    },
    async (args, { client, rooms }) => {
      const tf = tfOf(args);
      const res = await client.get<{ messages?: RcMessage[]; total?: number }>(
        'chat.getThreadMessages',
        { tmid: args.threadId, count: args.count, offset: args.offset, sort: JSON.stringify({ ts: 1 }) },
        tf,
      );
      let root: RcMessage | undefined;
      try {
        root = (await client.get<{ message?: RcMessage }>('chat.getMessage', { msgId: args.threadId }, tf)).message;
      } catch {
        /* root message is optional */
      }

      const replies = chronological(res.messages ?? []);
      const total = res.total ?? replies.length;
      const lines: string[] = [];
      if (root) {
        lines.push(`Thread in ${await rooms.labelForRid(root.rid, tf)}. Root message:`);
        lines.push(formatMessage(root));
      } else {
        lines.push(`Thread ${args.threadId}:`);
      }
      lines.push(`Replies ${replies.length ? `${args.offset + 1}-${args.offset + replies.length}` : '0'} of ${total}:`);
      lines.push(...replies.map((m) => formatMessage(m)));
      if (args.offset + replies.length < total) {
        lines.push(`More replies exist: call read_thread with offset=${args.offset + replies.length}.`);
      }
      return lines.join('\n');
    },
  );

  // ----- get_message --------------------------------------------------------
  tool(
    'get_message',
    {
      title: 'Get a message by ID',
      description: 'Fetches a single message by its ID, with its room and a permalink.',
      annotations: READ_ONLY,
    },
    {
      messageId: z.string().min(1),
      ...twoFactorShape,
    },
    async (args, { client, rooms, config }) => {
      const tf = tfOf(args);
      const { message } = await client.get<{ message: RcMessage }>('chat.getMessage', { msgId: args.messageId }, tf);
      const subs = await rooms.subscriptions(false, tf).catch(() => [] as Subscription[]);
      const sub = subs.find((s) => s.rid === message.rid);
      const room: ResolvedRoom | undefined = sub ? subToRoom(sub) : undefined;
      return [
        formatMessage(message, { roomLabel: room ? roomLabel(room) : `room:${message.rid}` }),
        room ? `link: ${permalink(config.url, room, message._id)}` : `room id: ${message.rid}`,
      ].join('\n');
    },
  );

  // ----- get_unread ---------------------------------------------------------
  tool(
    'get_unread',
    {
      title: 'Unread messages overview',
      description:
        'Shows rooms with unread messages / mentions / unread threads (mentions and direct messages first) and, optionally, the unread messages themselves. ' +
        'Does NOT mark anything as read.',
      annotations: READ_ONLY,
    },
    {
      includeMessages: z.boolean().default(true).describe('Also fetch the unread messages of each room.'),
      maxRooms: z.number().int().min(1).max(50).default(10).describe('Max rooms to fetch messages for (each room = 1 API call).'),
      maxMessagesPerRoom: z.number().int().min(1).max(100).default(20),
      ...twoFactorShape,
    },
    async (args, { client, rooms }) => {
      const tf = tfOf(args);
      const subs = await rooms.subscriptions(true, tf);
      const unread = subs
        .filter((s) => (s.unread ?? 0) > 0 || (s.userMentions ?? 0) > 0 || (s.tunread?.length ?? 0) > 0)
        .sort(
          (a, b) =>
            (b.userMentions ?? 0) - (a.userMentions ?? 0) ||
            Number(b.t === 'd') - Number(a.t === 'd') ||
            (b.unread ?? 0) - (a.unread ?? 0),
        );
      if (unread.length === 0) return 'No unread messages.';

      const totalUnread = unread.reduce((n, s) => n + (s.unread ?? 0), 0);
      const lines = [`${unread.length} room(s) with unread activity, ${totalUnread} unread message(s) total:`];

      if (!args.includeMessages) {
        lines.push(...unread.map(subLine));
        return lines.join('\n');
      }

      let stopped: string | undefined;
      for (const [i, s] of unread.entries()) {
        if (i >= args.maxRooms) {
          lines.push('', `...and ${unread.length - args.maxRooms} more room(s):`);
          lines.push(...unread.slice(args.maxRooms).map(subLine));
          break;
        }
        lines.push('', `== ${subLine(s)}`);
        if (s.tunread?.length) {
          const ids = s.tunread.slice(0, 5).join(', ');
          lines.push(`   unread threads (use read_thread): ${ids}${s.tunread.length > 5 ? ', ...' : ''}`);
        }
        if (!s.unread || stopped) continue;
        try {
          const res = await client.get<HistoryResponse>(
            historyEndpoint(s.t),
            { roomId: s.rid, count: Math.min(s.unread, args.maxMessagesPerRoom), oldest: toIso(s.ls) },
            tf,
          );
          const messages = chronological(res.messages ?? []).filter((m) => !m.t);
          lines.push(...messages.map((m) => formatMessage(m)));
          if (s.unread > args.maxMessagesPerRoom) {
            lines.push(`   (showing last ${args.maxMessagesPerRoom} of ${s.unread}; use read_messages for more)`);
          }
        } catch (err) {
          if (err instanceof TwoFactorRequiredError || err instanceof TwoFactorInvalidError) throw err;
          if (err instanceof RateLimitError) {
            stopped = describeError(err);
            lines.push(`   (stopped fetching messages: ${stopped})`);
          } else {
            lines.push(`   (could not load messages: ${describeError(err)})`);
          }
        }
      }
      lines.push('', 'Note: messages were not marked as read.');
      return lines.join('\n');
    },
  );

  // ----- search_messages ----------------------------------------------------
  tool(
    'search_messages',
    {
      title: 'Search messages',
      description:
        'Searches messages in one room or across the user\'s rooms. Results are newest first. ' +
        'Supports Rocket.Chat search syntax: from:@username, mention:@username, has:url, has:star, is:pinned, ' +
        'before:dd/mm/yyyy, after:dd/mm/yyyy, on:dd/mm/yyyy, order:asc, or /regex/. ' +
        'Without "room" it tries the server-wide search and falls back to searching the most recently active rooms one by one.',
      annotations: READ_ONLY,
    },
    {
      query: z.string().min(1).describe('Search text and/or operators.'),
      room: z.string().optional().describe('Limit to one room: "#channel", "@username", room ID or title. Strongly recommended when known.'),
      count: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0).describe('Paging offset (single-room and server-wide search).'),
      maxRooms: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe('Fallback only: how many recently active rooms to scan (1 API call per room, subject to rate limits).'),
      ...twoFactorShape,
    },
    async (args, { client, rooms }) => {
      const tf = tfOf(args);
      const subs = await rooms.subscriptions(false, tf);
      const labelOf = (rid: string) => {
        const s = subs.find((x) => x.rid === rid);
        return s ? roomLabel(subToRoom(s)) : `room:${rid}`;
      };
      const render = (header: string, messages: RcMessage[], footer: string[] = []) =>
        [
          header,
          ...(messages.length ? messages.map((m) => formatMessage(m, { roomLabel: labelOf(m.rid) })) : ['(nothing found)']),
          ...footer,
        ].join('\n');

      // 1) Single room
      if (args.room) {
        const room = await rooms.resolve(args.room, { twoFactor: tf });
        const res = await client.get<{ messages?: RcMessage[] }>(
          'chat.search',
          { roomId: room.id, searchText: args.query, count: args.count, offset: args.offset },
          tf,
        );
        const messages = res.messages ?? [];
        const footer =
          messages.length >= args.count ? [`More results may exist: call again with offset=${args.offset + messages.length}.`] : [];
        return render(`Search "${args.query}" in ${roomLabel(room)}: ${messages.length} result(s)`, messages, footer);
      }

      // 2) Server-wide search (works when "Global Search" is enabled on the server)
      let globalNote = '';
      try {
        const result = await client.callMethod<{ message?: { docs?: RcMessage[] } } | false>(
          'messageSearch',
          [args.query, null, args.count, args.offset],
          tf,
        );
        const docs = (result && result.message?.docs) || [];
        if (docs.length > 0) {
          const footer =
            docs.length >= args.count ? [`More results may exist: call again with offset=${args.offset + docs.length}.`] : [];
          return render(`Search "${args.query}" across all your rooms: ${docs.length} result(s)`, docs, footer);
        }
        globalNote = 'server-wide search returned nothing (it may be disabled on the server)';
      } catch (err) {
        if (err instanceof TwoFactorRequiredError || err instanceof TwoFactorInvalidError) throw err;
        globalNote = `server-wide search unavailable: ${describeError(err)}`;
      }

      // 3) Fallback: scan recently active rooms one by one
      const candidates = subs.filter((s) => ['c', 'p', 'd'].includes(s.t)).slice(0, args.maxRooms);
      const found: RcMessage[] = [];
      let scanned = 0;
      let stopped = '';
      for (const s of candidates) {
        try {
          const res = await client.get<{ messages?: RcMessage[] }>(
            'chat.search',
            { roomId: s.rid, searchText: args.query, count: args.count },
            tf,
          );
          found.push(...(res.messages ?? []));
          scanned++;
        } catch (err) {
          if (err instanceof TwoFactorRequiredError || err instanceof TwoFactorInvalidError) throw err;
          if (err instanceof RateLimitError) {
            stopped = describeError(err);
            break;
          }
          scanned++;
        }
      }
      const messages = found
        .sort((a, b) => (toDate(b.ts)?.getTime() ?? 0) - (toDate(a.ts)?.getTime() ?? 0))
        .slice(0, args.count);
      const footer = [
        `Note: ${globalNote}; scanned ${scanned} of ${subs.length} room(s), most recently active first.`,
      ];
      if (stopped) footer.push(`Scan stopped early: ${stopped}`);
      if (scanned < subs.length) footer.push('To search elsewhere pass "room", or increase maxRooms.');
      return render(`Search "${args.query}": ${messages.length} result(s)`, messages, footer);
    },
  );

  // ----- download_file ------------------------------------------------------
  tool(
    'download_file',
    {
      title: 'Download message attachments',
      description:
        'Downloads files attached to a Rocket.Chat message (all of them, or one by fileUrl) to a local folder and returns the saved paths. ' +
        `Default folder: ROCKETCHAT_DOWNLOAD_DIR or ~/Downloads/rocketchat-mcp. Existing files are not overwritten unless overwrite=true.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      messageId: z.string().optional().describe('ID of the message with attachments (the "id=" value).'),
      fileUrl: z
        .string()
        .optional()
        .describe('A file link from read_messages output, e.g. "/file-upload/<id>/<name>" or a full URL on the Rocket.Chat server.'),
      destinationDir: z.string().optional().describe('Folder to save into (created if missing).'),
      fileName: z.string().optional().describe('Override the saved file name (only when downloading a single file).'),
      overwrite: z.boolean().default(false),
      ...twoFactorShape,
    },
    async (args, { client }) => {
      const tf = tfOf(args);
      let refs: FileRef[];
      if (args.fileUrl) {
        const last = args.fileUrl.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? 'file';
        refs = [{ name: decodeURIComponent(last), url: args.fileUrl }];
      } else if (args.messageId) {
        const { message } = await client.get<{ message: RcMessage }>('chat.getMessage', { msgId: args.messageId }, tf);
        refs = fileRefsFromMessage(message);
        if (refs.length === 0) throw new Error(`Message ${args.messageId} has no file attachments.`);
      } else {
        throw new Error('Provide "messageId" or "fileUrl".');
      }
      if (args.fileName && refs.length > 1) {
        throw new Error(`The message has ${refs.length} files; "fileName" can only be used for a single file (pass fileUrl).`);
      }

      const dir = path.resolve(args.destinationDir?.trim() || defaultDownloadDir());
      const lines: string[] = [];
      let failed = 0;
      for (const ref of refs) {
        try {
          const res = await client.fetchFile(ref.url);
          const saved = await saveResponse(res, dir, args.fileName ?? ref.name, args.overwrite);
          lines.push(`saved: ${saved.path} (${formatBytes(saved.bytes)})`);
        } catch (err) {
          failed++;
          lines.push(`failed: ${ref.name} - ${describeError(err)}`);
        }
      }
      if (failed === refs.length) throw new Error(lines.join('\n'));
      return [`Downloaded ${refs.length - failed} of ${refs.length} file(s) to ${dir}:`, ...lines].join('\n');
    },
  );

  // ----- send_message / send_file -------------------------------------------
  if (!readOnly) {
    tool(
      'send_file',
      {
        title: 'Send a file to Rocket.Chat',
        description:
          'Uploads a local file AS THE USER to a room, direct message or thread, optionally with a message text. ' +
          'Other people will see it immediately. Server-side limits (max size, allowed types) apply.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      {
        filePath: z.string().min(1).describe('Path to the local file (absolute path recommended).'),
        room: z
          .string()
          .optional()
          .describe('Destination: "#channel", "@username" (opens a direct message if needed), room ID or title. Optional when threadId is given.'),
        text: z.string().optional().describe('Message text sent together with the file.'),
        description: z.string().optional().describe('File description.'),
        threadId: z.string().optional().describe('Send into this thread (ID of the thread root message).'),
        fileName: z.string().optional().describe('Name to show in Rocket.Chat instead of the local file name.'),
        ...twoFactorShape,
      },
      async (args, s) => {
        const { client, config } = s;
        const tf = tfOf(args);
        const filePath = path.resolve(args.filePath);
        const info = await stat(filePath).catch(() => undefined);
        if (!info) throw new Error(`File not found: ${filePath}`);
        if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);

        const room = await resolveSendTarget(s, args.room, args.threadId, tf);
        const name = args.fileName?.trim() || path.basename(filePath);
        const form = new FormData();
        form.append('file', new Blob([await readFile(filePath)], { type: guessMimeType(name) }), name);

        const uploaded = await client.postForm<{ file?: { _id?: string } }>(
          `rooms.media/${encodeURIComponent(room.id)}`,
          form,
          tf,
        );
        const fileId = uploaded.file?._id;
        if (!fileId) throw new Error('Upload succeeded but the server returned no file id.');

        const confirm: Record<string, string> = {};
        if (args.text) confirm.msg = args.text;
        if (args.description) confirm.description = args.description;
        if (args.threadId) confirm.tmid = args.threadId;
        const res = await client.post<{ message?: RcMessage }>(
          `rooms.mediaConfirm/${encodeURIComponent(room.id)}/${encodeURIComponent(fileId)}`,
          confirm,
          tf,
        );
        const id = res.message?._id;
        return [
          `File "${name}" (${formatBytes(info.size)}) sent to ${roomLabel(room)}${args.threadId ? ` (thread ${args.threadId})` : ''}.`,
          id ? `message id=${id}` : '',
          id ? `link: ${permalink(config.url, room, id)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      },
    );

    tool(
      'send_message',
      {
        title: 'Send a Rocket.Chat message',
        description:
          'Sends a message AS THE USER to a room, direct message or thread. Other people will see it immediately and this tool cannot undo it. ' +
          'Before calling, show the user the exact text and destination and get explicit confirmation. ' +
          'Text supports Rocket.Chat markdown and @mentions.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      {
        room: z
          .string()
          .optional()
          .describe('Destination: "#channel", "@username" (opens a direct message if needed), room ID or title. Optional when threadId is given.'),
        text: z.string().min(1).describe('Message text.'),
        threadId: z.string().optional().describe('Reply in this thread (ID of the thread root message).'),
        alsoSendToRoom: z.boolean().default(false).describe('For thread replies: also show the reply in the main room.'),
        ...twoFactorShape,
      },
      async (args, s) => {
        const { client, config } = s;
        const tf = tfOf(args);
        if (!args.text.trim()) throw new Error('Message text is empty.');
        const room = await resolveSendTarget(s, args.room, args.threadId, tf);

        const message: Record<string, unknown> = { rid: room.id, msg: args.text };
        if (args.threadId) {
          message.tmid = args.threadId;
          if (args.alsoSendToRoom) message.tshow = true;
        }
        const res = await client.post<{ message: RcMessage }>('chat.sendMessage', { message }, tf);
        const id = res.message?._id;
        return [
          `Message sent to ${roomLabel(room)}${args.threadId ? ` (thread ${args.threadId})` : ''}.`,
          id ? `id=${id}` : '',
          id ? `link: ${permalink(config.url, room, id)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      },
    );
  }
}
