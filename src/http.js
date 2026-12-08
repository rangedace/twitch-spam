import { setTimeout as sleep } from 'node:timers/promises';

export class ServiceError extends Error {
  constructor(message, { status, retryAfterMs = 0, temporary = false } = {}) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.temporary = temporary;
  }
}

export function backoff(attempt) {
  const maximum = Math.min(60000, 1000 * 2 ** Math.min(attempt, 6));
  return Math.round(maximum * (0.5 + Math.random() * 0.5));
}

export async function waitUntil(time, signal) {
  while (time > Date.now()) {
    await sleep(Math.min(time - Date.now(), 2_147_483_647), undefined, { signal });
  }
  signal.throwIfAborted();
}

export function retryAfterMs(headers, now = Date.now()) {
  const seconds = value => value !== null && value.trim() !== '' && Number.isFinite(Number(value))
    ? Math.max(0, Number(value) * 1000)
    : 0;
  const reset = seconds(headers.get('ratelimit-reset'));
  const retryAfter = headers.get('retry-after');
  const httpDate = retryAfter && /[a-z]/i.test(retryAfter) ? Date.parse(retryAfter) : NaN;
  return Math.ceil(Math.max(
    seconds(retryAfter),
    (httpDate || 0) - now,
    seconds(headers.get('x-ratelimit-reset-after')),
    (Number(headers.get('x-ratelimit-reset')) || 0) * 1000 - now,
    reset - now,
  ));
}

export async function requestTwitch(fetcher, url, options, signal, operation, timeout = 10000) {
  let response;
  let data;
  try {
    response = await fetcher(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (response.ok) data = await response.json();
    else await response.body?.cancel().catch(() => {});
  } catch {
    signal.throwIfAborted();
    throw new ServiceError(`${operation} : réponse Twitch indisponible ou illisible`, { temporary: true });
  }
  return { response, data };
}

export function twitchHttpError(operation, response, delay = retryAfterMs(response.headers)) {
  const { status } = response;
  return new ServiceError(`${operation} : Twitch HTTP ${status}`, {
    status,
    retryAfterMs: delay,
    temporary: status === 429 || status >= 500,
  });
}
