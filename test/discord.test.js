import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DiscordWebhook } from '../src/discord.js';

const alert = {
  channel: 'streamer1', command: '!raid', totalMessages: 9, uniqueUsers: 7,
  durationMs: 12500, detectedAt: Date.UTC(2026, 11, 8, 11),
};

function fixture(fetcher, wait = async () => {}) {
  const records = [];
  const logger = Object.fromEntries(['debug', 'warn', 'error'].map(level => [level, (...args) => records.push(args)]));
  const discord = new DiscordWebhook({
    webhook: new URL('https://discord.com/api/v10/webhooks/123/fakesecret?wait=true'),
    timezone: 'Europe/Paris', fetcher, wait, logger,
  });
  return { discord, records };
}

test('429 : même alerte, délai respecté et embed sans mentions', async () => {
  const requests = [];
  const waits = [];
  const { discord } = fixture(async (url, options) => {
    assert.equal(url.searchParams.get('wait'), 'true');
    assert.equal(options.method, 'POST');
    requests.push(options.body);
    if (requests.length === 1) {
      return Response.json({ retry_after: 2.5 }, { status: 429, headers: { 'Retry-After': '1' } });
    }
    return Response.json({ id: '1' });
  }, async time => { waits.push(time); });
  const start = Date.now();
  assert.equal(discord.enqueue(alert), true);
  await discord.close();
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.ok(waits[1] >= start + 2500);
  const { embeds, allowed_mentions: mentions } = JSON.parse(requests[1]);
  assert.deepEqual(mentions, { parse: [] });
  assert.equal(embeds[0].url, 'https://www.twitch.tv/streamer1');
  assert.deepEqual(embeds[0].fields.map(field => field.value), [
    '!raid', '9', '7', '12,5 s', '[Ouvrir le live sur Twitch](https://www.twitch.tv/streamer1)',
  ]);
  assert.match(embeds[0].footer.text, /12:00:00/);
  assert.equal(embeds[0].timestamp, '2026-12-08T11:00:00.000Z');
});

test('Discord affiche les commandes regroupées et le lien du live de leur chaîne', async () => {
  let embed;
  const { discord } = fixture(async (_url, options) => {
    [embed] = JSON.parse(options.body).embeds;
    return Response.json({ id: '1' });
  });
  discord.enqueue({
    ...alert,
    channel: 'streamer2',
    variants: [['!cat', 4], ['!car', 3]],
    variantCount: 2,
    totalMessages: 7,
  });
  await discord.close();
  assert.deepEqual(embed.fields[0], { name: 'Commandes correspondantes', value: '!cat × 4\n!car × 3' });
  assert.equal(embed.fields[1].value, '7');
  assert.equal(embed.fields[2].value, '7');
  assert.equal(embed.url, 'https://www.twitch.tv/streamer2');
  assert.equal(embed.fields.at(-1).value, '[Ouvrir le live sur Twitch](https://www.twitch.tv/streamer2)');
});

test('respecte le quota signalé dans une réponse Discord réussie', async () => {
  const waits = [];
  const { discord } = fixture(async () => Response.json({ id: '1' }, {
    headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '2.5' },
  }), async time => { waits.push(time); });
  const start = Date.now();
  discord.enqueue(alert);
  discord.enqueue({ ...alert, command: '!second' });
  await discord.close();
  assert.equal(waits.length, 2);
  assert.ok(waits[1] >= start + 2500);
});

test('5xx et résultat réseau incertain : aucun renvoi et logs sans secrets', async () => {
  let calls = 0;
  const { discord, records } = fixture(async () => {
    calls++;
    if (calls === 1) return new Response('fakesecret', { status: 502 });
    throw new Error('https://discord.com/api/webhooks/123/fakesecret');
  });
  discord.enqueue(alert);
  discord.enqueue({ ...alert, command: '!second' });
  await discord.close();
  assert.equal(calls, 2);
  assert.equal(records.length, 2);
  assert.ok(!JSON.stringify(records).includes('fakesecret'));
});

test('une erreur de connexion certaine est retentée', async () => {
  let calls = 0;
  const { discord } = fixture(async () => {
    if (++calls === 1) throw new Error('connection refused', { cause: { code: 'ECONNREFUSED' } });
    return Response.json({ id: '1' });
  });
  discord.enqueue(alert);
  await discord.close();
  assert.equal(calls, 2);
});

test('un webhook supprimé suspend la file Discord', async () => {
  let calls = 0;
  const { discord } = fixture(async () => {
    calls++;
    return new Response(null, { status: 404 });
  });
  discord.enqueue(alert);
  discord.enqueue({ ...alert, command: '!second' });
  await discord.close();
  assert.equal(calls, 1);
  assert.equal(discord.available, false);
});
