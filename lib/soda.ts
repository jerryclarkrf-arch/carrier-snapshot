/**
 * Resilient client for the DOT Data Hub (Socrata / SODA).
 *
 * `data.transportation.gov` is being retired (every response carries
 * `Deprecation`/`Sunset: 2026-12-22`); `datahub.transportation.gov` is the
 * authoritative host for the same dataset ids — see `lib/dot-api.ts`.
 *
 * The FMCSA "Company Census File" is rate-limited at the source: it returns
 * HTTP 429 for hours (with or without an app token, from any IP), and the feed
 * occasionally hangs. Every route that reads it needs the same timeout + retry
 * behaviour, so it lives here instead of being re-implemented per route.
 */

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_ATTEMPTS = 3;
const BASE_DELAY_MS = 300;
const MAX_DELAY_MS = 2500;

export interface SodaErrorInit {
  status?: number;
  retryable?: boolean;
  requestId?: string | null;
  body?: unknown;
  cooldownMs?: number;
}

export class SodaError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly requestId: string | null;
  readonly body: unknown;
  /** Milliseconds left before the resource may be queried again (0 otherwise). */
  readonly cooldownMs: number;

  constructor(message: string, init: SodaErrorInit = {}) {
    super(message);
    this.name = 'SodaError';
    this.status = init.status ?? 0;
    this.retryable = init.retryable ?? false;
    this.requestId = init.requestId ?? null;
    this.body = init.body ?? null;
    this.cooldownMs = init.cooldownMs ?? 0;
  }
}

export function asSodaError(e: unknown): SodaError {
  if (e instanceof SodaError) return e;
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
    return new SodaError('The FMCSA data service did not respond in time.', {
      status: 504,
      retryable: true,
    });
  }
  if (e instanceof Error) {
    return new SodaError(e.message, { status: 0, retryable: true });
  }
  return new SodaError(String(e), { status: 0, retryable: true });
}

/**
 * Cooldown gate for datasets that are known to be throttled.
 *
 * The FMCSA census is a *federated* dataset: Socrata proxies every query to
 * FMCSA's own server, which rate-limits for long stretches (hours, not
 * seconds). Once a resource has throttled a request there is nothing to gain
 * from asking again immediately — it only adds latency and load — so remember
 * the failure per resource and fail fast until the window expires.
 */
const DEFAULT_COOLDOWN_MS = 60_000;

interface CooldownEntry {
  until: number;
  status: number;
  message: string;
}

const cooldowns = new Map<string, CooldownEntry>();

const keyOf = (url: URL) => `${url.origin}${url.pathname}`;

function readCooldown(key: string): CooldownEntry | null {
  const entry = cooldowns.get(key);
  if (!entry) return null;
  if (entry.until <= Date.now()) {
    cooldowns.delete(key);
    return null;
  }
  return entry;
}

function startCooldown(key: string, error: SodaError, ms: number) {
  cooldowns.set(key, { until: Date.now() + ms, status: error.status, message: error.message });
}

export interface SodaCooldown {
  secondsLeft: number;
  status: number;
  message: string;
}

/** Remaining cooldown for a resource URL, or null when it is not cooling down. */
export function sodaCooldown(resource: string): SodaCooldown | null {
  let key: string;
  try {
    key = keyOf(new URL(resource));
  } catch {
    return null;
  }
  const entry = readCooldown(key);
  if (!entry) return null;
  return {
    secondsLeft: Math.max(1, Math.ceil((entry.until - Date.now()) / 1000)),
    status: entry.status,
    message: entry.message,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const backoff = (attempt: number) =>
  Math.min(BASE_DELAY_MS * 4 ** (attempt - 1), MAX_DELAY_MS) + Math.random() * 150;

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export interface SodaOptions {
  timeoutMs?: number;
  attempts?: number;
  /** How long a retryable failure blocks the resource for later calls. */
  cooldownMs?: number;
  /** Bypass the cooldown gate (diagnostics only). */
  ignoreCooldown?: boolean;
  /** Cancel in-flight requests when the caller has already answered elsewhere. */
  signal?: AbortSignal;
}

/** AbortSignal.any, without depending on a newer TS lib. */
function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return controller.signal;
  }
  const abort = () => controller.abort();
  a.addEventListener('abort', abort, { once: true });
  b.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

/**
 * GET a SODA resource and parse it as JSON, retrying throttled (429), gateway
 * (5xx), network and timeout failures with exponential backoff + jitter.
 *
 * Retryable failures also start a per-resource cooldown, so concurrent and
 * follow-up requests fail in milliseconds instead of queueing behind a feed
 * that DOT has already started throttling.
 */
export async function sodaJson<T>(
  resource: string,
  params: Record<string, string> = {},
  opts: SodaOptions = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const attempts = Math.max(1, opts.attempts ?? DEFAULT_ATTEMPTS);
  const cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  const url = new URL(resource);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const key = keyOf(url);
  if (!opts.ignoreCooldown) {
    const cooling = readCooldown(key);
    if (cooling) {
      throw new SodaError(cooling.message, {
        status: cooling.status || 429,
        retryable: true,
        cooldownMs: Math.max(0, cooling.until - Date.now()),
      });
    }
  }

  const token = process.env.DOT_APP_TOKEN;
  const headers: Record<string, string> = { Accept: 'application/json' };
  // An empty X-App-Token header is treated as anonymous by Socrata, which puts
  // the request in the (much smaller) shared per-IP bucket. Only send it when set.
  if (token) headers['X-App-Token'] = token;

  let lastError: SodaError | null = null;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? combineSignals(timeoutSignal, opts.signal) : timeoutSignal;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (opts.signal?.aborted) {
      throw new SodaError('Request cancelled - the caller answered elsewhere.', {
        status: 0,
        retryable: false,
      });
    }
    try {
      const res = await fetch(url, {
        headers,
        cache: 'no-store',
        signal,
      });

      const requestId = res.headers.get('x-socrata-requestid');
      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text.slice(0, 500);
        }
      }

      if (res.ok) {
        // The resource answered, so any earlier cooling-down state is stale.
        cooldowns.delete(key);
        return body as T;
      }

      const throttled = res.status === 429;
      const retryable = throttled || res.status >= 500;
      lastError = new SodaError(
        throttled
          ? 'The FMCSA census feed is rate-limiting requests (HTTP 429).'
          : `FMCSA census request failed (HTTP ${res.status}).`,
        { status: res.status, retryable, requestId, body }
      );

      if (!retryable || attempt === attempts) throw lastError;

      const hinted = retryAfterMs(res);
      await sleep(hinted === null ? backoff(attempt) : Math.min(hinted, MAX_DELAY_MS));
    } catch (e) {
      // A caller-side cancellation is not a feed failure: no cooldown, no retry.
      if (opts.signal?.aborted) {
        throw new SodaError('Request cancelled - the caller answered elsewhere.', {
          status: 0,
          retryable: false,
        });
      }
      const err = asSodaError(e);
      lastError = err;
      if (!err.retryable || attempt === attempts) {
        // Throttling and timeouts are sustained on a federated dataset, so stop
        // sending follow-up requests to it for a while. Diagnostics that opt out
        // of the gate must not create one either.
        if (err.retryable && !opts.ignoreCooldown) startCooldown(key, err, cooldownMs);
        throw err;
      }
      await sleep(backoff(attempt));
    }
  }

  throw lastError ?? new SodaError('FMCSA census request failed.');
}
