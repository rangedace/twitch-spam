import WebSocket from 'ws';
import { chatSubscription } from './helix.js';
import { backoff, ServiceError, waitUntil } from './http.js';

const eventSubUrl = 'wss://eventsub.wss.twitch.tv/ws';
export const openSocket = url => new WebSocket(url, {
  handshakeTimeout: 8000, closeTimeout: 2000, maxPayload: 256 * 1024, perMessageDeflate: false,
});

function reconnectUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'wss:' && url.host === 'eventsub.wss.twitch.tv'
      && !url.username && !url.password && !url.hash) return value;
  } catch {
    // Twitch supplies the migration URL.
  }
}

class EventSubSession {
  #controller = new AbortController();
  #primary;
  #replacement;
  #migration;
  #enabled = new Map();
  #syncTask;
  #syncTimer;
  #authTimer;
  #authTask;
  #complete;
  #ended = false;

  constructor(options) {
    this.options = options;
  }

  get ready() {
    return Boolean(this.#primary?.id && this.#enabled.size === this.options.channels.size);
  }

  async run(signal) {
    const completed = new Promise(resolve => { this.#complete = resolve; });
    const stop = () => this.#finish();
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) stop();
      else {
        this.#primary = this.#connect(eventSubUrl);
        this.#scheduleAuthCheck();
      }
      const error = await completed;
      if (error) throw error;
    } finally {
      this.#finish();
      signal.removeEventListener('abort', stop);
      await Promise.allSettled([this.#syncTask, this.#authTask]);
    }
  }

  #connect(url) {
    const socket = this.options.connect(url);
    const peer = { socket };
    this.#armWatchdog(peer, 10000);
    socket.on('message', data => this.#message(peer, data));
    socket.on('close', code => this.#lost(peer, `fermeture WebSocket ${code}`));
    socket.on('error', () => this.#lost(peer, 'erreur réseau WebSocket'));
    return peer;
  }

  #armWatchdog(peer, delay) {
    clearTimeout(peer.watchdog);
    peer.expiresAt = Date.now() + delay;
    const watch = () => {
      const remaining = peer.expiresAt - Date.now();
      if (remaining > 0) peer.watchdog = setTimeout(watch, remaining);
      else this.#lost(peer, peer.id ? 'keepalive Twitch expiré' : 'délai de bienvenue EventSub dépassé');
    };
    peer.watchdog = setTimeout(watch, delay);
  }

  #disconnect(peer, graceful = false) {
    if (!peer) return;
    clearTimeout(peer.watchdog);
    if (graceful && peer.socket.readyState === WebSocket.OPEN) peer.socket.close(1000);
    else peer.socket.terminate();
  }

  #lost(peer, reason) {
    if (this.#ended) return;
    if (peer === this.#primary) this.#primary = undefined;
    else if (peer === this.#replacement) this.#replacement = undefined;
    else return;
    this.#disconnect(peer);
    if (!this.#migration) {
      this.#finish(new ServiceError(`Session Twitch interrompue (${reason})`, { temporary: true }));
    } else if (!this.#replacement && !this.#migration.retryTimer) {
      const { url, deadline } = this.#migration;
      const delay = backoff(this.#migration.attempt++);
      if (Date.now() + delay + 1000 >= deadline) return;
      this.#migration.retryTimer = setTimeout(() => {
        this.#migration.retryTimer = undefined;
        this.#replacement = this.#connect(url);
      }, delay);
    }
  }

  #clearMigration() {
    clearTimeout(this.#migration?.deadlineTimer);
    clearTimeout(this.#migration?.retryTimer);
    this.#migration = undefined;
  }

  #finish(error) {
    if (this.#ended) return;
    this.#ended = true;
    this.#controller.abort();
    clearTimeout(this.#syncTimer);
    clearTimeout(this.#authTimer);
    this.#clearMigration();
    this.#disconnect(this.#primary, true);
    this.#disconnect(this.#replacement, true);
    this.#primary = undefined;
    this.#replacement = undefined;
    this.#complete(error);
  }

  #message(peer, raw) {
    if (this.#ended || (peer !== this.#primary && peer !== this.#replacement)) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    const { metadata, payload } = message ?? {};
    if (metadata?.message_type === 'session_welcome' && !peer.id) {
      this.#welcome(peer, payload?.session);
      return;
    }
    if (peer !== this.#primary || !peer.id) return;
    switch (metadata?.message_type) {
      case 'session_keepalive':
        peer.expiresAt = Date.now() + peer.keepaliveMs;
        break;
      case 'notification':
        peer.expiresAt = Date.now() + peer.keepaliveMs;
        this.#notify(metadata, payload);
        break;
      case 'session_reconnect':
        this.#migrate(payload?.session?.reconnect_url);
        break;
      case 'revocation':
        this.#revoke(payload?.subscription);
        break;
    }
  }

  #welcome(peer, session) {
    const seconds = session?.keepalive_timeout_seconds;
    if (typeof session?.id !== 'string' || !session.id || !Number.isInteger(seconds)
      || seconds < 1 || seconds > 600) {
      this.#lost(peer, 'message de bienvenue invalide');
      return;
    }
    peer.id = session.id;
    peer.keepaliveMs = seconds * 1000 + 1000;
    this.#armWatchdog(peer, peer.keepaliveMs);
    if (peer === this.#replacement) {
      const previous = this.#primary;
      this.#primary = peer;
      this.#replacement = undefined;
      this.#clearMigration();
      this.#disconnect(previous, true);
      this.options.logger.info('Session Twitch transférée');
    }
    this.#scheduleSync();
  }

  #migrate(value) {
    if (this.#migration) return;
    const url = reconnectUrl(value);
    if (!url) {
      this.#finish(new ServiceError('URL de transfert EventSub invalide', { temporary: true }));
      return;
    }
    const deadline = Date.now() + 28000;
    const deadlineTimer = setTimeout(() => {
      this.#finish(new ServiceError('Transfert de session Twitch expiré', { temporary: true }));
    }, 28000);
    this.#migration = { url, deadline, deadlineTimer, attempt: 0 };
    this.#replacement = this.#connect(url);
  }

  #notify(metadata, payload) {
    if (metadata.subscription_type !== chatSubscription) return;
    const event = payload?.event;
    const channelId = event?.broadcaster_user_id;
    const configuredLogin = this.options.channels.get(channelId);
    if (!configuredLogin || typeof event.chatter_user_id !== 'string'
      || typeof event.chatter_user_login !== 'string' || typeof event.message?.text !== 'string') return;
    const channel = /^[a-z0-9_]{1,25}$/.test(event.broadcaster_user_login)
      ? event.broadcaster_user_login : configuredLogin;
    this.options.onChat({
      deliveryId: metadata.message_id,
      messageId: event.message_id,
      channelId,
      channel,
      userId: event.chatter_user_id,
      user: event.chatter_user_login,
      text: event.message.text,
    });
  }

  #revoke(subscription) {
    const id = subscription?.condition?.broadcaster_user_id;
    const channel = this.options.channels.get(id);
    const enabled = this.#enabled.get(id);
    if (!channel || (enabled && enabled !== subscription.id)) return;
    if (subscription.status === 'authorization_revoked') {
      this.options.oauth.invalidate();
      this.#finish(new ServiceError('Autorisation EventSub révoquée, validation OAuth nécessaire', { temporary: true }));
      return;
    }
    this.#enabled.delete(id);
    this.options.paused.set(id, { until: Date.now() + 300000, attempt: 0 });
    this.options.logger.warn('Souscription EventSub révoquée, nouvel essai prévu', { channel });
    this.#scheduleSync();
  }

  #scheduleAuthCheck() {
    if (this.#ended) return;
    this.#authTimer = setTimeout(() => {
      this.#authTask = this.options.oauth.get()
        .then(() => this.#scheduleAuthCheck())
        .catch(error => this.#finish(error));
    }, Math.max(0, this.options.oauth.nextCheck - Date.now()));
  }

  #scheduleSync() {
    if (this.#ended || this.#syncTask || !this.#primary?.id) return;
    clearTimeout(this.#syncTimer);
    const now = Date.now();
    const { channels, paused } = this.options;
    let next = Infinity;
    for (const id of channels.keys()) {
      if (!this.#enabled.has(id)) next = Math.min(next, paused.get(id)?.until ?? now);
    }
    if (next === Infinity) return;
    if (next > now) {
      if (this.#enabled.size === 0 && !this.#migration) {
        this.#finish(new ServiceError('Les souscriptions Twitch sont temporairement indisponibles', { temporary: true }));
      } else {
        this.#syncTimer = setTimeout(() => this.#scheduleSync(), Math.min(next - now, 2_147_483_647));
      }
      return;
    }
    this.#syncTask = this.#subscribePending().catch(error => this.#finish(error)).finally(() => {
      this.#syncTask = undefined;
      this.#scheduleSync();
    });
  }

  async #subscribePending() {
    const { channels, paused, helix, logger } = this.options;
    const signal = this.#controller.signal;
    for (const [id, channel] of channels) {
      if (signal.aborted || !this.#primary?.id) return;
      const pause = paused.get(id);
      if (this.#enabled.has(id) || pause?.until > Date.now()) continue;
      try {
        const subscription = await helix.subscribe(id, () => this.#primary?.id, signal);
        if (signal.aborted) return;
        if (pause !== paused.get(id)) continue;
        paused.delete(id);
        this.#enabled.set(id, subscription);
        logger.info('Souscription Twitch active', { channel });
      } catch (error) {
        if (signal.aborted) return;
        if (![403, 409].includes(error.status) && !error.temporary) throw error;
        if (pause !== paused.get(id)) continue;
        const attempt = pause?.attempt ?? 0;
        const delay = Math.max(error.retryAfterMs ?? 0, {
          403: 300000, 409: 60000,
        }[error.status] ?? backoff(attempt));
        paused.set(id, { until: Date.now() + delay, attempt: attempt + 1 });
        logger.warn('Souscription Twitch différée', { channel, status: error.status, retryInMs: delay });
        if (error.status === 429) return;
      }
    }
  }
}

export class TwitchMonitor {
  #session;

  constructor({ channels, oauth, helix, onChat, logger, connect = openSocket, wait = waitUntil }) {
    this.logins = channels;
    this.options = { oauth, helix, onChat, logger, connect };
    this.wait = wait;
  }

  get ready() {
    return this.#session?.ready ?? false;
  }

  async run(signal) {
    const { helix, oauth, logger } = this.options;
    const paused = new Map();
    let channels;
    let failure = 0;
    while (!signal.aborted) {
      let connectedAt;
      try {
        channels ??= await helix.resolveChannels(this.logins, signal);
        const earliest = Math.min(...[...channels.keys()].map(id => paused.get(id)?.until ?? 0));
        await this.wait(earliest, signal);
        await oauth.get();
        await helix.waitForJoin(signal);
        connectedAt = Date.now();
        this.#session = new EventSubSession({ ...this.options, channels, paused });
        await this.#session.run(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (!error.temporary) throw error;
        if (connectedAt && Date.now() - connectedAt >= 60000) failure = 0;
        const delay = Math.max(error.retryAfterMs ?? 0, backoff(failure++));
        logger.warn(error instanceof ServiceError ? error.message : 'Session Twitch interrompue', { retryInMs: delay });
        await this.wait(Date.now() + delay, signal);
      } finally {
        this.#session = undefined;
      }
    }
  }
}
