import {
  RateLimitError,
  TwoFactorInvalidError,
  TwoFactorRequiredError,
  type RocketChatClient,
  type TwoFactorInput,
} from './client.js';
import { toDate, type DateLike } from './format.js';

export interface Subscription {
  _id: string;
  rid: string;
  /** Room name; for direct messages - the other user's username. */
  name: string;
  /** Display name / title. */
  fname?: string;
  /** c = public channel, p = private group, d = direct message, l = omnichannel. */
  t: string;
  unread?: number;
  userMentions?: number;
  groupMentions?: number;
  alert?: boolean;
  open?: boolean;
  archived?: boolean;
  /** Favorite. */
  f?: boolean;
  /** Last seen. */
  ls?: DateLike;
  _updatedAt?: DateLike;
  /** Parent room id (set for discussions). */
  prid?: string;
  /** Ids of threads with unread replies. */
  tunread?: string[];
}

export interface ResolvedRoom {
  id: string;
  type: string;
  name: string;
  fname?: string;
  prid?: string;
}

interface RoomInfo {
  _id: string;
  t: string;
  name?: string;
  fname?: string;
  prid?: string;
}

const CACHE_TTL_MS = 30_000;

export function roomKind(type: string, prid?: string): string {
  if (prid) return 'discussion';
  switch (type) {
    case 'c':
      return 'channel';
    case 'p':
      return 'private';
    case 'd':
      return 'direct';
    case 'l':
      return 'omnichannel';
    default:
      return type;
  }
}

export function roomLabel(room: { type: string; name: string; fname?: string }): string {
  if (room.type === 'd') {
    return room.fname && room.fname !== room.name ? `@${room.name} (${room.fname})` : `@${room.name}`;
  }
  return room.fname && room.fname !== room.name ? `#${room.name} "${room.fname}"` : `#${room.name}`;
}

export function subToRoom(sub: Subscription): ResolvedRoom {
  return { id: sub.rid, type: sub.t, name: sub.name, fname: sub.fname, prid: sub.prid };
}

export function historyEndpoint(type: string): string {
  switch (type) {
    case 'c':
      return 'channels.history';
    case 'p':
      return 'groups.history';
    case 'd':
      return 'im.history';
    default:
      throw new Error(`Reading history of "${roomKind(type)}" rooms is not supported by this server.`);
  }
}

export function permalink(baseUrl: string, room: ResolvedRoom, messageId: string): string {
  const segment = room.type === 'c' ? 'channel' : room.type === 'p' ? 'group' : room.type === 'd' ? 'direct' : 'live';
  const name = room.type === 'd' ? room.id : room.name;
  return `${baseUrl}/${segment}/${encodeURIComponent(name)}?msg=${encodeURIComponent(messageId)}`;
}

/** "https://chat/x/channel/general?msg=1" -> "#general"; "/direct/<rid>" -> "<rid>". */
function parseRoomUrl(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const u = new URL(value);
    const m = /\/(channel|group|direct)\/([^/?#]+)/.exec(u.pathname);
    if (!m) return undefined;
    const segment = decodeURIComponent(m[2]);
    return m[1] === 'direct' ? segment : `#${segment}`;
  } catch {
    return undefined;
  }
}

function isFatal(err: unknown): boolean {
  return err instanceof TwoFactorRequiredError || err instanceof TwoFactorInvalidError || err instanceof RateLimitError;
}

export class RoomResolver {
  private cache: { at: number; subs: Subscription[] } | undefined;

  constructor(private readonly client: RocketChatClient) {}

  invalidate(): void {
    this.cache = undefined;
  }

  /** All rooms the user is subscribed to, most recently updated first. */
  async subscriptions(force = false, twoFactor?: TwoFactorInput): Promise<Subscription[]> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache.subs;
    const res = await this.client.get<{ update?: Subscription[] }>('subscriptions.get', undefined, twoFactor);
    const subs = [...(res.update ?? [])].sort(
      (a, b) => (toDate(b._updatedAt)?.getTime() ?? 0) - (toDate(a._updatedAt)?.getTime() ?? 0),
    );
    this.cache = { at: Date.now(), subs };
    return subs;
  }

  /** Human-readable label for a room id, using the subscription cache when possible. */
  async labelForRid(rid: string, twoFactor?: TwoFactorInput): Promise<string> {
    try {
      const sub = (await this.subscriptions(false, twoFactor)).find((s) => s.rid === rid);
      if (sub) return roomLabel(subToRoom(sub));
    } catch (err) {
      if (isFatal(err)) throw err;
    }
    return `room:${rid}`;
  }

  /**
   * Resolves "#channel", "@username", a room id, a room name/title or a room link.
   * With createDirect, "@username" opens (or reuses) a direct conversation via im.create.
   */
  async resolve(ref: string, opts: { createDirect?: boolean; twoFactor?: TwoFactorInput } = {}): Promise<ResolvedRoom> {
    const tf = opts.twoFactor;
    let value = ref.trim();
    value = parseRoomUrl(value) ?? value;
    if (!value || value === '#' || value === '@') throw new Error('Room reference is empty.');

    const subs = await this.subscriptions(false, tf);

    if (value.startsWith('@')) {
      const username = value.slice(1);
      const lower = username.toLowerCase();
      const sub = subs.find((s) => s.t === 'd' && s.name?.toLowerCase() === lower);
      if (sub) return subToRoom(sub);
      if (!opts.createDirect) {
        throw new Error(`No direct conversation with @${username} found. Use find to check the username.`);
      }
      const res = await this.client.post<{ room: { _id?: string; rid?: string } }>('im.create', { username }, tf);
      const id = res.room?.rid ?? res.room?._id;
      if (!id) throw new Error(`Could not open a direct conversation with @${username}.`);
      this.invalidate();
      return { id, type: 'd', name: username };
    }

    const explicitChannel = value.startsWith('#');
    const name = explicitChannel ? value.slice(1) : value;
    const lower = name.toLowerCase();
    const sub =
      subs.find((s) => s.rid === name) ??
      subs.find((s) => s.t !== 'd' && s.name?.toLowerCase() === lower) ??
      subs.find((s) => s.fname?.toLowerCase() === lower) ??
      (explicitChannel ? undefined : subs.find((s) => s.t === 'd' && s.name?.toLowerCase() === lower));
    if (sub) return subToRoom(sub);

    // Not subscribed: maybe a public channel the user can still read.
    const lookups = explicitChannel ? [{ roomName: name }] : [{ roomId: name }, { roomName: name }];
    for (const query of lookups) {
      try {
        const info = await this.client.get<{ room?: RoomInfo }>('rooms.info', query, tf);
        if (info.room?._id) {
          return {
            id: info.room._id,
            type: info.room.t,
            name: info.room.name ?? info.room._id,
            fname: info.room.fname,
            prid: info.room.prid,
          };
        }
      } catch (err) {
        if (isFatal(err)) throw err;
      }
    }

    throw new Error(
      `Room "${ref}" not found. Use list_rooms (your rooms) or find (other rooms/users). ` +
        'Accepted formats: #channel, @username, room ID, room title or a room link.',
    );
  }
}
