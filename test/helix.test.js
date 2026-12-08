import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TwitchHelix } from '../src/helix.js';

const signal = new AbortController().signal;
const enabled = Response.json({ data: [{ id: 'my-subscription', status: 'enabled' }] }, { status: 202 });

test('Helix : un HTTP 401 renouvelle le jeton avant de rejouer la requête', async () => {
  const tokenChecks = [];
  const authorizations = [];
  const helix = new TwitchHelix({
    clientId: 'client',
    oauth: {
      async get(rejectedToken) {
        tokenChecks.push(rejectedToken);
        return { userId: '7', accessToken: rejectedToken ? 'fresh' : 'old' };
      },
    },
    fetcher: async (_url, options) => {
      authorizations.push(options.headers.Authorization);
      return authorizations.length === 1 ? new Response(null, { status: 401 }) : enabled.clone();
    },
  });
  assert.equal(await helix.subscribe('5', () => 'session', signal), 'my-subscription');
  assert.deepEqual(tokenChecks, [undefined, 'old']);
  assert.deepEqual(authorizations, ['Bearer old', 'Bearer fresh']);
});

test('Helix : un HTTP 429 bloque les prochains appels jusqu’à Retry-After', { timeout: 5000 }, async () => {
  const calls = [];
  const helix = new TwitchHelix({
    clientId: 'client',
    oauth: { get: async () => ({ userId: '7', accessToken: 'token' }) },
    fetcher: async () => {
      calls.push(Date.now());
      if (calls.length > 1) return enabled.clone();
      return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    },
  });
  await assert.rejects(helix.subscribe('5', () => 'session', signal), { status: 429, retryAfterMs: 1000 });
  await helix.subscribe('5', () => 'session', signal);
  assert.ok(calls[1] >= calls[0] + 1000);
});

test('Helix : un conflit récupère uniquement une souscription de sa propre session', async () => {
  const methods = [];
  const helix = new TwitchHelix({
    clientId: 'client',
    oauth: { get: async () => ({ userId: '7', accessToken: 'token' }) },
    fetcher: async (_url, options) => {
      methods.push(options.method);
      if (options.method === 'POST') return new Response(null, { status: 409 });
      return Response.json({ data: ['other', 'session'].map(session_id => ({
        id: `sub-${session_id}`,
        status: 'enabled',
        transport: { method: 'websocket', session_id },
        condition: { broadcaster_user_id: '5', user_id: '7' },
      })) });
    },
  });
  assert.equal(await helix.subscribe('5', () => 'session', signal), 'sub-session');
  await assert.rejects(helix.subscribe('5', () => 'missing', signal), { status: 409 });
  assert.deepEqual(methods, ['POST', 'GET', 'POST', 'GET']);
});
