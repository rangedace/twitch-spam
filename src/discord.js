import { setTimeout as sleep } from 'node:timers/promises';
import { backoff, retryAfterMs, waitUntil } from './http.js';

const maxQueueSize = 256;
const maxAttempts = 5;
const connectionErrors = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

function escapeCommand(command, limit) {
  const clean = command.toWellFormed().replace(/[\p{C}]/gu, '');
  const shortened = clean.length > limit ? `${clean.slice(0, limit - 1).toWellFormed()}…` : clean;
  return shortened.replace(/[\\`*_~|\[\]<>]/g, '\\$&');
}

function commandField(alert) {
  if (!alert.variants) return { name: 'Commande', value: escapeCommand(alert.command, 512) };

  const lines = alert.variants.map(([command, count]) => `${escapeCommand(command, 80)} × ${count}`);
  const omitted = alert.variantCount - lines.length;
  if (omitted > 0) lines.push(`… et ${omitted} de plus`);
  return { name: 'Commandes correspondantes', value: lines.join('\n') };
}

export function discordPayload(alert, timezone) {
  const url = `https://www.twitch.tv/${encodeURIComponent(alert.channel)}`;
  const detectedAt = new Date(alert.detectedAt);
  const formattedDate = new Intl.DateTimeFormat('fr-FR', {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(detectedAt);
  const duration = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 3 }).format(alert.durationMs / 1000);
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `Commandes en série sur ${alert.channel}`,
      url,
      color: 0x9146ff,
      fields: [
        commandField(alert),
        { name: 'Messages', value: String(alert.totalMessages), inline: true },
        { name: 'Utilisateurs uniques', value: String(alert.uniqueUsers), inline: true },
        { name: 'Durée', value: `${duration} s`, inline: true },
        { name: 'Live', value: `[Ouvrir le live sur Twitch](${url})` },
      ],
      footer: { text: `Détecté le ${formattedDate}` },
      timestamp: detectedAt.toISOString(),
    }],
  };
}

export class DiscordWebhook {
  #queue = [];
  #drain;
  #controller = new AbortController();
  #blockedUntil = 0;
  #closing = false;
  #disabled = false;
  #overflow = false;

  constructor({ webhook, timezone, logger, fetcher = fetch, wait = waitUntil }) {
    this.webhook = webhook;
    this.timezone = timezone;
    this.logger = logger;
    this.fetcher = fetcher;
    this.wait = wait;
  }

  get available() {
    return !this.#disabled;
  }

  enqueue(alert) {
    if (this.#closing || this.#disabled) return false;
    if (this.#queue.length >= maxQueueSize) {
      if (!this.#overflow) this.logger.error('File Discord pleine, nouvelles alertes ignorées');
      this.#overflow = true;
      return false;
    }
    this.#queue.push(alert);
    this.#drain ??= this.#flush();
    return true;
  }

  async #flush() {
    const signal = this.#controller.signal;
    try {
      while (this.#queue.length && !this.#disabled && !signal.aborted) {
        await this.#send(this.#queue.shift(), signal);
        this.#overflow = false;
      }
    } catch {
      if (!signal.aborted) this.logger.error('Traitement de la file Discord interrompu');
    } finally {
      this.#queue.length = 0;
      this.#drain = undefined;
    }
  }

  async #send(alert, signal) {
    const body = JSON.stringify(discordPayload(alert, this.timezone));
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.wait(this.#blockedUntil, signal);
      let response;
      try {
        response = await this.fetcher(this.webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          redirect: 'manual',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        });
      } catch (error) {
        if (signal.aborted) return;
        if (connectionErrors.has(error?.cause?.code) && attempt + 1 < maxAttempts) {
          this.#blockedUntil = Date.now() + backoff(attempt);
          continue;
        }
        this.logger.error('Livraison Discord non confirmée', { channel: alert.channel });
        return;
      }

      const { status, headers } = response;
      if (status === 429) {
        const rateLimit = await response.json().catch(() => null);
        const retryAfter = typeof rateLimit?.retry_after === 'number' && Number.isFinite(rateLimit.retry_after)
          ? rateLimit.retry_after * 1000
          : 0;
        const delay = Math.max(retryAfterMs(headers), Math.ceil(retryAfter), backoff(attempt));
        this.#blockedUntil = Date.now() + delay;
        this.logger.warn('Limite Discord atteinte', { retryInMs: delay });
        continue;
      }

      if (headers.get('x-ratelimit-remaining') === '0') {
        this.#blockedUntil = Date.now() + retryAfterMs(headers);
      }
      await response.body?.cancel().catch(() => {});
      if (response.ok) {
        this.logger.debug('Livraison Discord confirmée', { channel: alert.channel });
        return;
      }
      if ([401, 403, 404].includes(status)) this.#disabled = true;
      this.logger.error(
        status >= 500 ? 'Livraison Discord non confirmée' : 'Discord a refusé le webhook',
        { status, channel: alert.channel },
      );
      return;
    }
    this.logger.error('Alerte Discord abandonnée après plusieurs réponses 429', { channel: alert.channel });
  }

  async close() {
    this.#closing = true;
    if (!this.#drain) return;
    const finished = await Promise.race([
      this.#drain.then(() => true),
      sleep(10000, false, { ref: false }),
    ]);
    if (!finished) {
      this.logger.warn('Délai de fermeture de la file Discord atteint', { pending: this.#queue.length });
      this.#controller.abort();
      await this.#drain;
    }
  }
}
