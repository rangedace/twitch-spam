import { backoff, requestTwitch, retryAfterMs, ServiceError, twitchHttpError, waitUntil } from './http.js';

const api = 'https://api.twitch.tv/helix/';
export const chatSubscription = 'channel.chat.message';

export class TwitchHelix {
  #blockedUntil = 0;
  #limitStreak = 0;
  #joins = [];

  constructor({ oauth, clientId, fetcher = fetch }) {
    this.oauth = oauth;
    this.clientId = clientId;
    this.fetcher = fetcher;
  }

  async waitForJoin(signal) {
    const now = Date.now();
    while (this.#joins.length && this.#joins[0] + 10100 <= now) this.#joins.shift();
    const joinAvailableAt = this.#joins.length >= 20 ? this.#joins[0] + 10100 : 0;
    await waitUntil(Math.max(joinAvailableAt, this.#blockedUntil), signal);
  }

  async #request(path, signal, makeBody) {
    const operation = makeBody ? 'Inscription EventSub' : 'Lecture Helix';
    let identity = await this.oauth.get();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (makeBody) await this.waitForJoin(signal);
      else await waitUntil(this.#blockedUntil, signal);
      const body = makeBody && JSON.stringify(makeBody(identity.userId));
      if (makeBody) this.#joins.push(Date.now());
      const { response, data } = await requestTwitch(this.fetcher, new URL(path, api), {
        method: body ? 'POST' : 'GET',
        headers: {
          'Client-Id': this.clientId,
          Authorization: `Bearer ${identity.accessToken}`,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body,
      }, signal, operation, makeBody ? 7000 : 10000);
      const retryAfter = retryAfterMs(response.headers);
      if (response.status === 429) {
        const delay = Math.max(retryAfter, backoff(this.#limitStreak++));
        this.#blockedUntil = Date.now() + delay;
        throw twitchHttpError(operation, response, delay);
      }
      this.#limitStreak = 0;
      if (response.headers.get('ratelimit-remaining') === '0') {
        this.#blockedUntil = Date.now() + retryAfter;
      }
      if (response.status === 401 && attempt === 0) {
        identity = await this.oauth.get(identity.accessToken);
        continue;
      }
      if (!response.ok) throw twitchHttpError(operation, response);
      return data;
    }
  }

  async resolveChannels(logins, signal) {
    const channels = new Map();
    // Keep requests below typical URL limits even with long Twitch logins.
    for (let start = 0; start < logins.length; start += 40) {
      const params = new URLSearchParams(logins.slice(start, start + 40).map(login => ['login', login]));
      const { data } = await this.#request(`users?${params}`, signal) ?? {};
      if (!Array.isArray(data)) throw new ServiceError('Réponse Helix Users incomplète', { temporary: true });
      for (const { login, id } of data) {
        if (/^\d+$/.test(id)) channels.set(login, id);
      }
    }
    const missing = logins.filter(login => !channels.has(login));
    if (missing.length) {
      throw new ServiceError(`TWITCH_CHANNELS : chaînes Twitch introuvables (${missing.join(', ')})`);
    }
    return new Map(logins.map(login => [channels.get(login), login]));
  }

  async subscribe(broadcasterId, getSessionId, signal) {
    let requestedSession;
    try {
      const result = await this.#request('eventsub/subscriptions', signal, userId => {
        requestedSession = getSessionId();
        if (!requestedSession) throw new ServiceError('Session EventSub en cours de transfert', { temporary: true });
        return {
          type: chatSubscription,
          version: '1',
          condition: { broadcaster_user_id: broadcasterId, user_id: userId },
          transport: { method: 'websocket', session_id: requestedSession },
        };
      });
      if (result?.data?.[0]?.status === 'enabled' && typeof result.data[0].id === 'string') {
        return result.data[0].id;
      }
      throw new ServiceError('Confirmation d’inscription EventSub incomplète', { temporary: true });
    } catch (error) {
      if (error.status === 400 && requestedSession !== getSessionId()) {
        throw new ServiceError('Session EventSub transférée pendant l’inscription', { temporary: true });
      }
      if (error.status !== 409) throw error;
      return this.#findSubscription(broadcasterId, getSessionId, signal);
    }
  }

  async #findSubscription(broadcasterId, getSessionId, signal) {
    const { userId } = await this.oauth.get();
    const params = new URLSearchParams({ type: chatSubscription });
    let cursor;
    do {
      if (cursor) params.set('after', cursor);
      const result = await this.#request(`eventsub/subscriptions?${params}`, signal);
      const match = result?.data?.find(subscription => subscription.status === 'enabled'
        && subscription.transport?.method === 'websocket'
        && subscription.transport.session_id === getSessionId()
        && subscription.condition?.broadcaster_user_id === broadcasterId
        && subscription.condition.user_id === userId);
      if (typeof match?.id === 'string') return match.id;
      cursor = result?.pagination?.cursor;
    } while (cursor);
    throw new ServiceError('Inscription EventSub en conflit avec une autre session', { status: 409 });
  }
}
