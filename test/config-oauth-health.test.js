import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, readConfig } from '../src/config.js';
import { startHealthServer } from '../src/health.js';
import { openTokenStore, TwitchOAuth } from '../src/oauth.js';

const env = {
  TWITCH_CLIENT_ID: 'client',
  TWITCH_CLIENT_SECRET: 'secret',
  TWITCH_ACCESS_TOKEN: 'expired',
  TWITCH_REFRESH_TOKEN: 'seed+with%encoding',
  TWITCH_CHANNELS: ' Channel_1,Channel_2,channel_1 ',
  DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/fakesecret',
};

test('configuration : valeurs explicites, filtres et valeurs par défaut', () => {
  const config = readConfig({ ...env, COMMAND_ALLOWLIST: '', IGNORED_USERS: '', COOLDOWN_SECONDS: '0' });
  assert.deepEqual(config.channels, ['channel_1', 'channel_2']);
  assert.equal(config.windowMs, 30000);
  assert.equal(config.cooldownMs, 0);
  assert.equal(config.uniqueUsersOnly, true);
  assert.equal(config.ignoredUsers.size, 0);
  assert.equal(config.allowlist.size, 0);
  assert.equal(config.commandRegex, undefined);
  assert.equal(config.webhook.pathname, '/api/v10/webhooks/123/fakesecret');
  assert.equal(config.webhook.searchParams.get('wait'), 'true');
});

test('configuration : compile les motifs de commande et refuse les expressions invalides', () => {
  const { commandRegex } = readConfig({ ...env, COMMAND_REGEX: '^!ca[tr]$' });
  assert.equal(commandRegex.test('!CAT'), true);
  assert.equal(commandRegex.test('!car'), true);
  assert.equal(commandRegex.test('!can'), false);
  assert.equal(readConfig({ ...env, COMMAND_REGEX: '' }).commandRegex, undefined);
  for (const pattern of ['^[', String.raw`^!(car)\1$`]) {
    assert.throws(() => readConfig({ ...env, COMMAND_REGEX: pattern }), /COMMAND_REGEX/);
  }
});

test('configuration : les erreurs sont agrégées sans révéler de secret', () => {
  assert.throws(() => readConfig({
    ...env, TWITCH_ACCESS_TOKEN: 'oauth:leaked', TWITCH_CHANNELS: 'channel,,channel2',
    DISCORD_WEBHOOK_URL: 'https://example.com/fakesecret', TZ: 'Fake/Zone', COMMAND_PREFIX: ' ',
    DETECTION_THRESHOLD: '0', DETECTION_WINDOW_SECONDS: '3.5', COOLDOWN_SECONDS: '-1',
    UNIQUE_USERS_ONLY: 'yes', LOG_LEVEL: 'all', COMMAND_BLOCKLIST: 'wrong', IGNORED_USERS: '@bot',
  }), error => {
    assert.ok(error instanceof ConfigError);
    for (const key of [
      'TWITCH_ACCESS_TOKEN', 'TWITCH_CHANNELS', 'DISCORD_WEBHOOK_URL', 'TZ', 'COMMAND_PREFIX',
      'DETECTION_THRESHOLD', 'DETECTION_WINDOW_SECONDS', 'COOLDOWN_SECONDS', 'UNIQUE_USERS_ONLY',
      'LOG_LEVEL', 'COMMAND_BLOCKLIST', 'IGNORED_USERS',
    ]) assert.match(error.message, new RegExp(key));
    assert.doesNotMatch(error.message, /fakesecret|leaked/);
    return true;
  });
});

test('OAuth : rotation unique en concurrence, sauvegarde et réutilisation au redémarrage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'twitch-monitor-oauth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = readConfig(env);
  const store = await openTokenStore(config, directory);
  const signal = new AbortController().signal;
  let refreshes = 0;
  const fetcher = async (url, options) => {
    if (url.endsWith('/token')) {
      refreshes++;
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      assert.equal(options.body.get('refresh_token'), 'seed+with%encoding');
      assert.match(options.body.toString(), /refresh_token=seed%2Bwith%25encoding/);
      return Response.json({ access_token: 'fresh', refresh_token: 'rotated' });
    }
    if (options.headers.Authorization === 'OAuth expired') return new Response(null, { status: 401 });
    assert.equal(options.headers.Authorization, 'OAuth fresh');
    return Response.json({ client_id: 'client', scopes: ['user:read:chat'], user_id: '7', expires_in: 10000 });
  };
  const oauth = new TwitchOAuth({ config, store, signal, logger: { info() {}, debug() {} }, fetcher });
  const identities = await Promise.all([oauth.get(), oauth.get(), oauth.get()]);
  assert.equal(refreshes, 1);
  assert.ok(identities.every(identity => identity.accessToken === 'fresh' && identity.userId === '7'));
  assert.ok(oauth.nextCheck <= Date.now() + 3600000);
  const persisted = await openTokenStore(config, directory);
  assert.deepEqual(persisted.tokens, { accessToken: 'fresh', refreshToken: 'rotated' });
  const reset = await openTokenStore({ ...config, refreshToken: 'new-seed' }, directory);
  assert.equal(reset.tokens.refreshToken, 'new-seed');
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(directory, 'oauth.json'))).mode & 0o777, 0o600);
  }
});

test('OAuth : scope utilisateur de lecture obligatoire', async () => {
  const config = readConfig(env);
  const oauth = new TwitchOAuth({
    config,
    store: { tokens: { accessToken: 'token', refreshToken: 'refresh' } },
    signal: new AbortController().signal,
    logger: { info() {} },
    fetcher: async () => Response.json({
      client_id: 'client', scopes: ['user:write:chat'], user_id: '7', expires_in: 5000,
    }),
  });
  await assert.rejects(oauth.get(), /user:read:chat/);
});

test('OAuth : un jeton renouvelé pour un autre compte est refusé après redémarrage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'twitch-monitor-owner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = readConfig(env);
  const store = await openTokenStore(config, directory);
  await store.save({ accessToken: 'wrong-account', refreshToken: 'rotated' }, '7');
  const reloaded = await openTokenStore(config, directory);
  const oauth = new TwitchOAuth({
    config, store: reloaded, signal: new AbortController().signal, logger: { info() {}, debug() {} },
    fetcher: async () => Response.json({
      client_id: 'client', scopes: ['user:read:chat'], user_id: '8', expires_in: 5000,
    }),
  });
  await assert.rejects(oauth.get(), /a changé le compte Twitch/);
});

test('la sonde de santé est locale et reflète la disponibilité du service', async t => {
  let ready = false;
  const server = await startHealthServer(() => ready, 0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  const url = `http://127.0.0.1:${server.address().port}`;
  const starting = await fetch(`${url}/health`);
  assert.equal(starting.status, 503);
  await starting.text();
  ready = true;
  const healthy = await fetch(`${url}/health`);
  assert.equal(healthy.status, 200);
  assert.equal(await healthy.text(), 'ok\n');
});
