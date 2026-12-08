import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { requestTwitch, ServiceError, twitchHttpError } from './http.js';

const validationInterval = 60 * 60 * 1000;
const tokenPattern = /^[\x21-\x7e]+$/;
const validTokens = tokens => typeof tokens?.accessToken === 'string' && tokenPattern.test(tokens.accessToken)
  && typeof tokens?.refreshToken === 'string' && tokenPattern.test(tokens.refreshToken);

export async function openTokenStore(config, directory = resolve('data')) {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([config.clientId, config.accessToken, config.refreshToken])).digest('hex');
  const path = resolve(directory, 'oauth.json');
  let tokens = { accessToken: config.accessToken, refreshToken: config.refreshToken };
  let userId;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.R_OK | constants.W_OK);
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (typeof saved?.fingerprint !== 'string' || !validTokens(saved)) throw new Error();
      if (saved.fingerprint === fingerprint) {
        tokens = { accessToken: saved.accessToken, refreshToken: saved.refreshToken };
        if (typeof saved.userId === 'string' && /^\d+$/.test(saved.userId)) userId = saved.userId;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  } catch {
    throw new ServiceError('Stockage OAuth illisible ou non accessible en écriture (data/oauth.json)');
  }
  return {
    tokens,
    userId,
    async save(updated, ownerId) {
      const temporaryPath = resolve(directory, `oauth-${randomUUID()}.tmp`);
      try {
        const handle = await open(temporaryPath, 'wx', 0o600);
        try {
          await handle.writeFile(JSON.stringify({ fingerprint, ...updated, userId: ownerId }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporaryPath, path);
        if (process.platform !== 'win32') {
          const folder = await open(directory, 'r');
          try {
            await folder.sync();
          } finally {
            await folder.close();
          }
        }
      } catch {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw new ServiceError('Écriture de data/oauth.json impossible', { temporary: true });
      }
    },
  };
}

export class TwitchOAuth {
  #tokens;
  #identity;
  #expectedUserId;
  #inFlight;
  #dirty = false;
  #nextCheck = 0;
  #retryAt = 0;

  constructor({ config, store, signal, logger, fetcher = fetch }) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.store = store;
    this.#tokens = store.tokens;
    this.#expectedUserId = store.userId;
    this.signal = signal;
    this.logger = logger;
    this.fetcher = fetcher;
  }

  get nextCheck() {
    return this.#nextCheck;
  }

  invalidate() {
    this.#nextCheck = 0;
  }

  async get(rejectedToken) {
    this.signal.throwIfAborted();
    if (this.#inFlight) {
      await this.#inFlight;
      return this.get(rejectedToken);
    }
    const now = Date.now();
    const refresh = rejectedToken === this.#tokens.accessToken;
    if (this.#identity && !refresh && this.#nextCheck > now) return this.#identity;
    if (this.#retryAt > now) {
      throw new ServiceError('OAuth Twitch temporairement limité', {
        temporary: true, retryAfterMs: this.#retryAt - now,
      });
    }
    this.#inFlight = this.#check(refresh);
    try {
      return await this.#inFlight;
    } catch (error) {
      this.#nextCheck = 0;
      if (error.retryAfterMs) this.#retryAt = Date.now() + error.retryAfterMs;
      throw error;
    } finally {
      this.#inFlight = undefined;
    }
  }

  async #validate() {
    return requestTwitch(this.fetcher, 'https://id.twitch.tv/oauth2/validate', {
      headers: { Authorization: `OAuth ${this.#tokens.accessToken}` },
    }, this.signal, 'Validation OAuth');
  }

  async #persist() {
    await this.store.save(this.#tokens, this.#expectedUserId);
    this.#dirty = false;
    this.logger.info('Jetons OAuth renouvelés et sauvegardés');
  }

  async #check(refresh) {
    if (this.#dirty) await this.#persist();
    let result = refresh ? null : await this.#validate();
    if (!result || result.response.status === 401) {
      await this.#refresh();
      result = await this.#validate();
    }
    const { response, data } = result;
    if (!response.ok) throw twitchHttpError('Validation OAuth', response);
    if (data?.client_id !== this.clientId) {
      throw new ServiceError('Le jeton Twitch ne correspond pas à TWITCH_CLIENT_ID');
    }
    if (typeof data.user_id !== 'string' || !/^\d+$/.test(data.user_id)
      || !Array.isArray(data.scopes) || !data.scopes.includes('user:read:chat')) {
      throw new ServiceError('Un jeton utilisateur Twitch doté du scope user:read:chat est obligatoire');
    }
    if (this.#expectedUserId && data.user_id !== this.#expectedUserId) {
      throw new ServiceError('Le renouvellement OAuth a changé le compte Twitch');
    }
    if (!Number.isSafeInteger(data.expires_in) || data.expires_in < 0) {
      throw new ServiceError('Durée de validité OAuth Twitch manquante', { temporary: true });
    }
    const tokenLifetime = data.expires_in ? data.expires_in * 1000 : validationInterval;
    this.#nextCheck = Date.now() + Math.min(validationInterval, Math.max(1000, tokenLifetime));
    this.#expectedUserId = data.user_id;
    this.#identity = { userId: data.user_id, accessToken: this.#tokens.accessToken };
    this.logger.debug('Jeton utilisateur Twitch validé');
    return this.#identity;
  }

  async #refresh() {
    const { response, data } = await requestTwitch(this.fetcher, 'https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.#tokens.refreshToken,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    }, this.signal, 'Renouvellement OAuth');
    if ([400, 401, 403].includes(response.status)) {
      throw new ServiceError(`Renouvellement OAuth refusé (HTTP ${response.status}). Vérifier le client et réautoriser Twitch si nécessaire`);
    }
    if (!response.ok) throw twitchHttpError('Renouvellement OAuth', response);
    const tokens = { accessToken: data?.access_token, refreshToken: data?.refresh_token };
    if (!validTokens(tokens)) {
      throw new ServiceError('Réponse de renouvellement OAuth Twitch incomplète', { temporary: true });
    }
    this.#tokens = tokens;
    this.#dirty = true;
    await this.#persist();
  }
}
