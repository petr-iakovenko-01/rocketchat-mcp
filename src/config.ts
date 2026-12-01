export interface Config {
  /** Base URL of the Rocket.Chat server without trailing slash, e.g. https://chat.example.com */
  url: string;
  userId: string;
  authToken: string;
  /** When true, the send_message tool is not registered. */
  readOnly: boolean;
  timeoutMs: number;
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; error: string };

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  const rawUrl = env.ROCKETCHAT_URL?.trim();
  const userId = env.ROCKETCHAT_USER_ID?.trim();
  const authToken = env.ROCKETCHAT_AUTH_TOKEN?.trim();

  const missing: string[] = [];
  if (!rawUrl) missing.push('ROCKETCHAT_URL');
  if (!userId) missing.push('ROCKETCHAT_USER_ID');
  if (!authToken) missing.push('ROCKETCHAT_AUTH_TOKEN');
  if (missing.length > 0 || !rawUrl || !userId || !authToken) {
    return { ok: false, error: `missing environment variable(s): ${missing.join(', ')}` };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `ROCKETCHAT_URL is not a valid URL: "${rawUrl}"` };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: `ROCKETCHAT_URL must start with https:// or http:// (got "${rawUrl}")` };
  }
  parsed.search = '';
  parsed.hash = '';
  const url = parsed.toString().replace(/\/+$/, '');

  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    console.error('[rocketchat-mcp] WARNING: ROCKETCHAT_URL uses plain http://, the auth token is sent unencrypted.');
  }

  const timeoutRaw = Number(env.ROCKETCHAT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 30_000;

  return {
    ok: true,
    config: {
      url,
      userId,
      authToken,
      readOnly: TRUE_VALUES.has((env.ROCKETCHAT_READ_ONLY ?? '').trim().toLowerCase()),
      timeoutMs,
    },
  };
}
