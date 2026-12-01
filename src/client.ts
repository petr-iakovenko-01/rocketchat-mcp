import type { Config } from './config.js';
import { VERSION } from './version.js';

/** Two-factor data supplied by the user (code from authenticator app or email). */
export interface TwoFactorInput {
  code?: string;
  method?: string;
}

type QueryValue = string | number | boolean | undefined | null;
export type Query = Record<string, QueryValue>;

export class RocketChatApiError extends Error {
  readonly status: number;
  readonly errorType?: string;
  readonly details?: unknown;

  constructor(message: string, status: number, errorType?: string, details?: unknown) {
    super(message);
    this.name = 'RocketChatApiError';
    this.status = status;
    this.errorType = errorType;
    this.details = details;
  }
}

/** Server answered `totp-required`: the request must be repeated with x-2fa-code / x-2fa-method. */
export class TwoFactorRequiredError extends RocketChatApiError {
  readonly method: string;
  readonly codeGenerated: boolean;
  readonly availableMethods: string[];

  constructor(status: number, details: unknown) {
    const d = (details ?? {}) as { method?: string; codeGenerated?: boolean; availableMethods?: string[] };
    super('Two-factor authentication code required', status, 'totp-required', details);
    this.name = 'TwoFactorRequiredError';
    this.method = d.method ?? 'totp';
    this.codeGenerated = Boolean(d.codeGenerated);
    this.availableMethods = Array.isArray(d.availableMethods) ? d.availableMethods : [];
  }
}

export class TwoFactorInvalidError extends RocketChatApiError {
  constructor(status: number, details: unknown) {
    super('Two-factor authentication code is invalid or expired', status, 'totp-invalid', details);
    this.name = 'TwoFactorInvalidError';
  }
}

export class RateLimitError extends RocketChatApiError {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message, 429, 'error-too-many-requests');
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Wait at most this long for a rate-limit window to reset before giving up. */
const MAX_RATE_LIMIT_WAIT_MS = 15_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RocketChatClient {
  /** Method requested by the server in the last `totp-required` answer (totp / email). */
  private lastTwoFactorMethod: string | undefined;

  constructor(private readonly config: Config) {}

  get baseUrl(): string {
    return this.config.url;
  }

  get<T>(endpoint: string, query?: Query, twoFactor?: TwoFactorInput): Promise<T> {
    return this.request<T>('GET', endpoint, { query, twoFactor });
  }

  post<T>(endpoint: string, body: unknown, twoFactor?: TwoFactorInput): Promise<T> {
    return this.request<T>('POST', endpoint, { body, twoFactor });
  }

  /** multipart/form-data POST (file uploads). Uses a longer timeout. */
  postForm<T>(endpoint: string, form: FormData, twoFactor?: TwoFactorInput): Promise<T> {
    return this.request<T>('POST', endpoint, { body: form, twoFactor, timeoutMs: this.config.timeoutMs * 20 });
  }

  /**
   * Downloads a file hosted on the Rocket.Chat server (e.g. "/file-upload/<id>/<name>").
   * Auth is sent only to the configured server origin.
   */
  async fetchFile(pathOrUrl: string): Promise<Response> {
    const url = this.resolveServerUrl(pathOrUrl);
    const headers: Record<string, string> = {
      'X-User-Id': this.config.userId,
      'X-Auth-Token': this.config.authToken,
      // The file-upload route historically authenticates via these cookies.
      Cookie: `rc_uid=${this.config.userId}; rc_token=${this.config.authToken}`,
      'User-Agent': `rocketchat-mcp/${VERSION}`,
    };
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(this.config.timeoutMs * 20) });
    } catch (err) {
      throw networkError(err, url, this.config.timeoutMs * 20);
    }
    if (res.status === 429) {
      throw new RateLimitError('Too many requests', retryAfterMs(res, undefined));
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      const reason = res.status === 403 || res.status === 401 ? 'no access to this file' : res.statusText;
      throw new RocketChatApiError(`Download of ${url.pathname} failed: HTTP ${res.status} (${reason})`, res.status);
    }
    return res;
  }

  /** Absolute URL for a server path, honoring a sub-path in ROCKETCHAT_URL. Rejects foreign origins. */
  resolveServerUrl(pathOrUrl: string): URL {
    const base = new URL(this.config.url);
    if (/^https?:\/\//i.test(pathOrUrl)) {
      const url = new URL(pathOrUrl);
      if (url.origin !== base.origin) {
        throw new Error(`Only files hosted on ${base.origin} can be downloaded (got ${url.origin}).`);
      }
      return url;
    }
    const basePath = base.pathname.replace(/\/+$/, '');
    const rel = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    const prefix = basePath && !rel.startsWith(`${basePath}/`) ? basePath : '';
    return new URL(base.origin + prefix + rel);
  }

  /** Calls a server (DDP) method through the REST bridge `POST /api/v1/method.call/:method`. */
  async callMethod<T>(method: string, params: unknown[], twoFactor?: TwoFactorInput): Promise<T> {
    const payload = { msg: 'method', id: String(Date.now()), method, params };
    const res = await this.post<{ message?: string }>(
      `method.call/${encodeURIComponent(method)}`,
      { message: JSON.stringify(payload) },
      twoFactor,
    );

    let parsed: { result?: T; error?: { error?: string; message?: string; reason?: string; details?: unknown } };
    try {
      parsed = JSON.parse(res.message ?? '');
    } catch {
      throw new RocketChatApiError(`Unexpected response from method.call/${method}`, 500);
    }

    if (parsed.error) {
      const e = parsed.error;
      if (e.error === 'totp-required') {
        this.rememberTwoFactorMethod(e.details);
        throw new TwoFactorRequiredError(400, e.details);
      }
      if (e.error === 'totp-invalid') throw new TwoFactorInvalidError(400, e.details);
      throw new RocketChatApiError(e.reason ?? e.message ?? String(e.error), 400, e.error ? String(e.error) : undefined, e.details);
    }
    return parsed.result as T;
  }

  private buildUrl(endpoint: string, query?: Query): URL {
    const path = endpoint.startsWith('/') ? endpoint : `/api/v1/${endpoint}`;
    const url = new URL(this.config.url + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    return url;
  }

  private rememberTwoFactorMethod(details: unknown): void {
    const method = (details as { method?: unknown } | undefined)?.method;
    if (typeof method === 'string') this.lastTwoFactorMethod = method;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    opts: { query?: Query; body?: unknown; twoFactor?: TwoFactorInput; timeoutMs?: number },
  ): Promise<T> {
    const url = this.buildUrl(endpoint, opts.query);
    const timeoutMs = opts.timeoutMs ?? this.config.timeoutMs;
    const isForm = opts.body instanceof FormData;
    const headers: Record<string, string> = {
      'X-User-Id': this.config.userId,
      'X-Auth-Token': this.config.authToken,
      Accept: 'application/json',
      'User-Agent': `rocketchat-mcp/${VERSION}`,
    };
    // For FormData fetch sets multipart Content-Type with boundary itself.
    if (opts.body !== undefined && !isForm) headers['Content-Type'] = 'application/json';

    const code = opts.twoFactor?.code?.replace(/\s+/g, '');
    if (code) {
      headers['x-2fa-code'] = code;
      headers['x-2fa-method'] = opts.twoFactor?.method ?? this.lastTwoFactorMethod ?? 'totp';
    }

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : isForm ? (opts.body as FormData) : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw networkError(err, url, timeoutMs);
      }

      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = undefined;
      }
      const errorType: string | undefined = typeof data?.errorType === 'string' ? data.errorType : undefined;

      if (res.status === 429 || errorType === 'error-too-many-requests') {
        const wait = retryAfterMs(res, data);
        if (attempt === 0 && wait !== undefined && wait <= MAX_RATE_LIMIT_WAIT_MS) {
          await sleep(wait + 250);
          continue;
        }
        throw new RateLimitError(String(data?.error ?? 'Too many requests'), wait);
      }

      if (errorType === 'totp-required') {
        this.rememberTwoFactorMethod(data?.details);
        throw new TwoFactorRequiredError(res.status, data?.details);
      }
      if (errorType === 'totp-invalid') {
        throw new TwoFactorInvalidError(res.status, data?.details);
      }

      if (!res.ok || data?.success === false || data?.status === 'error') {
        const message = data?.error ?? data?.message ?? (text.slice(0, 300) || res.statusText || 'Request failed');
        throw new RocketChatApiError(String(message), res.status, errorType, data?.details);
      }

      if (data === undefined) {
        throw new RocketChatApiError(
          `Non-JSON response from ${url.pathname} (HTTP ${res.status}). Check that ROCKETCHAT_URL points to the Rocket.Chat server.`,
          res.status,
        );
      }
      return data as T;
    }
  }
}

function retryAfterMs(res: Response, data: any): number | undefined {
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (res.headers.has('x-ratelimit-reset') && Number.isFinite(reset)) {
    // Rocket.Chat sends an epoch timestamp in ms; be tolerant to seconds as well.
    const ms = reset > 1e12 ? reset - Date.now() : reset > 1e9 ? reset * 1000 - Date.now() : reset * 1000;
    return Math.max(0, ms);
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  if (res.headers.has('retry-after') && Number.isFinite(retryAfter)) return retryAfter * 1000;
  const match = /(\d+)\s*seconds?/i.exec(String(data?.error ?? ''));
  return match ? Number(match[1]) * 1000 : undefined;
}

function networkError(err: unknown, url: URL, timeoutMs: number): Error {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new Error(`Request to ${url.origin}${url.pathname} timed out after ${timeoutMs} ms.`);
  }
  const code = e?.cause?.code ?? '';
  const detail = e?.cause?.message ?? e?.message ?? String(err);
  let hint = '';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code + detail)) {
    hint = ' The server certificate is not trusted: set NODE_EXTRA_CA_CERTS to your corporate CA bundle (PEM).';
  } else if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ECONNRESET/i.test(code + detail)) {
    hint = ' Check ROCKETCHAT_URL and network/VPN access.';
  }
  return new Error(`Cannot reach Rocket.Chat at ${url.origin}: ${detail}${code ? ` (${code})` : ''}.${hint}`);
}
