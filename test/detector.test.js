import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Detector } from '../src/detector.js';

function fixture(overrides = {}) {
  let time = 0;
  let serial = 0;
  const detector = new Detector({
    prefix: '!', ignoredUsers: new Set(['nightbot']),
    allowlist: new Set(), blocklist: new Set(),
    threshold: 7, uniqueUsersOnly: true, windowMs: 30000, cooldownMs: 300000,
    ...overrides,
  }, { clock: () => time, wallClock: () => Date.UTC(2026, 11, 8) + time });
  return {
    at(value) { time = value; },
    say(userId, text = '!raid', channelId = '20', extras = {}) {
      return detector.receive({
        deliveryId: String(++serial), messageId: String(serial), userId, user: `user${userId}`,
        text, channelId, channel: `streamer${channelId}`, ...extras,
      });
    },
    cleanup() { detector.cleanup(); },
  };
}

test('sept utilisateurs différents déclenchent une alerte en 30 secondes', () => {
  const f = fixture();
  for (let user = 1; user <= 6; user++) {
    f.at(user * 4000);
    assert.equal(f.say(String(user)), undefined);
  }
  f.at(30000);
  assert.deepEqual(f.say('7'), {
    channel: 'streamer20', command: '!raid', totalMessages: 7, uniqueUsers: 7,
    durationMs: 26000, detectedAt: Date.UTC(2026, 11, 8) + 30000,
  });
});

test('sept messages du même utilisateur respectent le mode de comptage', () => {
  const unique = fixture();
  const total = fixture({ uniqueUsersOnly: false });
  for (let message = 0; message < 6; message++) {
    assert.equal(unique.say('1'), undefined);
    assert.equal(total.say('1'), undefined);
  }
  assert.equal(unique.say('1'), undefined);
  assert.equal(total.say('1').uniqueUsers, 1);
});

test('les commandes et les chaînes ont des compteurs et cooldowns indépendants', () => {
  const f = fixture({ threshold: 2 });
  assert.equal(f.say('1'), undefined);
  assert.equal(f.say('1', '!song'), undefined);
  assert.equal(f.say('1', '!raid', '10'), undefined);
  assert.equal(f.say('2').totalMessages, 2);
  assert.equal(f.say('2', '!song').command, '!song');
  assert.equal(f.say('2', '!raid', '10').channel, 'streamer10');
  assert.equal(f.say('3'), undefined);
});

test('la fenêtre expire les messages anciens et conserve sa borne à 30 secondes', () => {
  const f = fixture({ threshold: 2 });
  f.say('1');
  f.at(30001);
  f.cleanup();
  assert.equal(f.say('2'), undefined);
  f.at(60001);
  assert.equal(f.say('3').durationMs, 30000);
});

test('le cooldown survit à la purge de la fenêtre et expire exactement à son terme', () => {
  const f = fixture({ threshold: 1 });
  assert.ok(f.say('1'));
  f.at(299999);
  f.cleanup();
  assert.equal(f.say('2'), undefined);
  f.at(300000);
  assert.equal(f.say('3').totalMessages, 2);
});

test('normalisation, mot initial et filtres de commandes et de pseudos', () => {
  const f = fixture({
    threshold: 2,
    allowlist: new Set(['!raid', '!forbidden']),
    blocklist: new Set(['!forbidden']),
  });
  for (const text of ['!forbidden', '!outside', ' !raid', '! raid', 'hello !raid']) {
    assert.equal(f.say('1', text), undefined);
    assert.equal(f.say('2', text), undefined);
  }
  assert.equal(f.say('3', '!raid', '20', { user: 'NightBot' }), undefined);
  assert.equal(f.say('1', '!RaId détail'), undefined);
  assert.equal(f.say('2', '!RAID\tparamètre').command, '!raid');
  assert.equal(fixture({ threshold: 1, prefix: 'CMD' }).say('1', 'CMDhelp').command, 'cmdhelp');
});

test('les doublons Twitch ne comptent pas et Shared Chat reste indépendant par chaîne', () => {
  const f = fixture({ threshold: 2, uniqueUsersOnly: false });
  const ids = { deliveryId: 'original', messageId: 'shared' };
  assert.equal(f.say('1', '!raid', '20', ids), undefined);
  assert.equal(f.say('1', '!raid', '20', ids), undefined);
  assert.equal(f.say('1', '!raid', '20', { ...ids, deliveryId: 'duplicate' }), undefined);
  assert.equal(f.say('1', '!raid', '30', { ...ids, deliveryId: 'other-channel' }), undefined);
  assert.equal(f.say('1').totalMessages, 2);
  assert.equal(f.say('1', '!raid', '30').totalMessages, 2);
});
