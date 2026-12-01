export type DateLike = string | number | Date | { $date: number | string };

export interface RcUser {
  _id?: string;
  username?: string;
  name?: string;
}

export interface RcFile {
  _id: string;
  name?: string;
  type?: string;
  size?: number;
}

export interface RcAttachment {
  type?: string;
  title?: string;
  title_link?: string;
  title_link_download?: boolean;
  text?: string;
  description?: string;
  author_name?: string;
  message_link?: string;
  image_url?: string;
  attachments?: RcAttachment[];
}

export interface RcMessage {
  _id: string;
  rid: string;
  msg?: string;
  ts?: DateLike;
  u?: RcUser;
  /** System message type (user joined, topic changed, ...). Absent for normal messages. */
  t?: string;
  tmid?: string;
  tcount?: number;
  editedAt?: DateLike;
  pinned?: boolean;
  drid?: string;
  attachments?: RcAttachment[];
  file?: RcFile;
  files?: RcFile[];
  reactions?: Record<string, { usernames?: string[] }>;
}

export function toDate(value: DateLike | undefined | null): Date | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) return value;
  const raw = typeof value === 'object' ? value.$date : value;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export function toIso(value: DateLike | undefined | null): string | undefined {
  return toDate(value)?.toISOString();
}

/** Local time as "YYYY-MM-DD HH:mm:ss". */
export function formatTime(value: DateLike | undefined | null): string {
  const d = toDate(value);
  return d ? d.toLocaleString('sv-SE', { hour12: false }) : '????-??-?? ??:??:??';
}

/** Parses user-supplied date/time into ISO 8601 (accepts anything Date can parse). */
export function normalizeDateInput(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const d = new Date(value.trim());
  if (Number.isNaN(d.getTime())) throw new Error(`"${field}" is not a valid date/time: "${value}". Use ISO 8601, e.g. 2026-12-01T09:00:00Z.`);
  return d.toISOString();
}

function indent(text: string, pad = '    '): string {
  return text.replace(/\r?\n/g, `\n${pad}`);
}

function userLabel(u: RcUser | undefined): string {
  if (!u) return '@?';
  const username = u.username ?? u._id ?? '?';
  return u.name && u.name !== username ? `@${username} (${u.name})` : `@${username}`;
}

function formatAttachment(a: RcAttachment, depth = 0): string[] {
  const pad = '    ' + '  '.repeat(depth);
  const lines: string[] = [];
  if (a.message_link || (a.author_name && a.text)) {
    lines.push(`${pad}> quote${a.author_name ? ` @${a.author_name}` : ''}: ${indent(a.text ?? '', `${pad}> `)}`);
  } else if (a.title || a.title_link) {
    const desc = a.description ? ` - ${a.description}` : '';
    lines.push(`${pad}[file] ${a.title ?? ''}${a.title_link ? ` (${a.title_link})` : ''}${desc}`);
  } else if (a.text || a.description) {
    lines.push(`${pad}[attachment] ${indent(a.text ?? a.description ?? '', pad)}`);
  } else if (a.image_url) {
    lines.push(`${pad}[image] ${a.image_url}`);
  }
  for (const nested of a.attachments ?? []) lines.push(...formatAttachment(nested, depth + 1));
  return lines;
}

/**
 * Compact, LLM-friendly representation of a message:
 *   [2026-12-01 10:22:33] (in #general) @ivan (Ivan Petrov): text
 *       id=abc thread=xyz replies=3 edited
 */
export function formatMessage(m: RcMessage, opts: { roomLabel?: string } = {}): string {
  const prefix = `[${formatTime(m.ts)}]${opts.roomLabel ? ` (in ${opts.roomLabel})` : ''}`;
  const who = userLabel(m.u);
  const lines: string[] = [];

  if (m.t) {
    lines.push(`${prefix} * ${who} [system:${m.t}]${m.msg ? ` ${indent(m.msg)}` : ''}`);
  } else {
    lines.push(`${prefix} ${who}: ${indent(m.msg ?? '')}`);
  }

  for (const a of m.attachments ?? []) lines.push(...formatAttachment(a));

  const meta = [`id=${m._id}`];
  if (m.tmid) meta.push(`thread=${m.tmid}`);
  if (m.tcount) meta.push(`replies=${m.tcount}`);
  if (m.drid) meta.push(`discussion=${m.drid}`);
  if (m.editedAt) meta.push('edited');
  if (m.pinned) meta.push('pinned');
  const reactions = Object.entries(m.reactions ?? {})
    .map(([emoji, r]) => `${emoji}x${r.usernames?.length ?? 0}`)
    .join(' ');
  if (reactions) meta.push(`reactions: ${reactions}`);
  lines.push(`    ${meta.join(' ')}`);

  return lines.join('\n');
}
