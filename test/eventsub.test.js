import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { openSocket, TwitchMonitor } from '../src/eventsub.js';
import { TwitchHelix } from '../src/helix.js';
import { waitUntil } from '../src/http.js';

class FakeSocket extends EventEmitter {
  readyState = 1;

  close() {
    this.terminate();
  }

  terminate() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', 1006);
  }

  sendEvent(type, payload, metadata = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ metadata: { message_type: type, ...metadata }, payload })));
  }

  welcome(id) {
    this.sendEvent('session_welcome', { session: { id, keepalive_timeout_seconds: 10 } });
  }
}

function harness(t) {
  const controller = new AbortController();
  const events = new EventEmitter();
  const sockets = [];
  const requests = [];
  const received = [];
  const subscriptions = [];
  const logger = {
    info(message) {
      if (message === 'Souscription Twitch active') events.emit('subscribed');
    },
    warn() {},
  };
  const oauth = {
    nextCheck: Date.now() + 3600000,
    get: async () => ({ userId: '4', accessToken: 'access' }),
    invalidate() {},
  };
  const helix = new TwitchHelix({ oauth, clientId: 'client', fetcher: async (url, options) => {
    requests.push({ url, options });
    if (url.pathname === '/helix/users') return Response.json({ data: [{ login: 'streamer', id: '5' }] });
    const body = JSON.parse(options.body);
    subscriptions.push(body);
    return Response.json({ data: [{ id: `sub-${subscriptions.length}`, status: 'enabled' }] }, { status: 202 });
  } });
  const monitor = new TwitchMonitor({
    channels: ['streamer'], oauth, helix, logger, onChat: event => received.push(event),
    connect(url) {
      const socket = new FakeSocket();
      sockets.push({ socket, url });
      events.emit('connected', socket);
      return socket;
    },
    wait: (_time, signal) => waitUntil(0, signal),
  });
  const run = monitor.run(controller.signal);
  t.after(async () => {
    controller.abort();
    await run;
  });
  return { monitor, events, sockets, requests, subscriptions, received };
}

async function welcomeAndSubscribe(events, socket, id) {
  const subscribed = once(events, 'subscribed');
  socket.welcome(id);
  await subscribed;
}

test('coupure Twitch : nouveau WebSocket et nouvelles souscriptions', { timeout: 5000 }, async t => {
  const { monitor, events, requests, subscriptions } = harness(t);
  const [first] = await once(events, 'connected');
  assert.equal(monitor.ready, false);
  await welcomeAndSubscribe(events, first, 'session-1');
  assert.equal(monitor.ready, true);
  const secondSocket = once(events, 'connected');
  first.terminate();
  assert.equal(monitor.ready, false);
  const [second] = await secondSocket;
  await welcomeAndSubscribe(events, second, 'session-2');
  assert.equal(monitor.ready, true);
  assert.equal(requests.filter(request => request.url.pathname === '/helix/users').length, 1);
  assert.deepEqual(subscriptions, ['session-1', 'session-2'].map(session_id => ({
    type: 'channel.chat.message',
    version: '1',
    condition: { broadcaster_user_id: '5', user_id: '4' },
    transport: { method: 'websocket', session_id },
  })));
});

test('transfert Twitch : ancienne connexion conservée jusqu’au welcome, aucun réabonnement', { timeout: 5000 }, async t => {
  const { monitor, events, sockets, subscriptions, received } = harness(t);
  const [first] = await once(events, 'connected');
  await welcomeAndSubscribe(events, first, 'session-1');
  const transferUrl = 'wss://eventsub.wss.twitch.tv/ws?transfer=keep-this-query';
  const next = once(events, 'connected');
  first.sendEvent('session_reconnect', { session: { reconnect_url: transferUrl } });
  const [second] = await next;
  assert.equal(sockets.at(-1).url, transferUrl);
  assert.equal(first.readyState, 1);
  const chat = { event: {
    message_id: 'chat-id-1', broadcaster_user_id: '5', broadcaster_user_login: 'streamer',
    chatter_user_id: '7', chatter_user_login: 'sender', message: { text: '!raid' },
  } };
  first.sendEvent('notification', chat, { message_id: 'delivery-1', subscription_type: 'channel.chat.message' });
  assert.equal(received.length, 1);
  second.welcome('session-2');
  assert.equal(first.readyState, 3);
  assert.equal(monitor.ready, true);
  second.sendEvent('notification', chat, { message_id: 'delivery-2', subscription_type: 'channel.chat.message' });
  assert.equal(received.length, 2);
  assert.equal(received[1].messageId, 'chat-id-1');
  assert.equal(subscriptions.length, 1);
});

test('le transport ws reçoit une notification et répond au ping protocolaire', { timeout: 5000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const controller = new AbortController();
  const events = new EventEmitter();
  const monitor = new TwitchMonitor({
    channels: ['streamer'],
    oauth: { nextCheck: Date.now() + 3600000, get: async () => ({}) },
    helix: {
      resolveChannels: async () => new Map([['5', 'streamer']]),
      waitForJoin: async () => {},
      subscribe: async () => 'subscription',
    },
    logger: { info() {}, warn() {} },
    onChat: chat => events.emit('chat', chat),
    connect: () => openSocket(`ws://127.0.0.1:${server.address().port}`),
  });
  const connected = once(server, 'connection');
  const run = monitor.run(controller.signal);
  t.after(async () => {
    controller.abort();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    await run;
  });
  const [socket] = await connected;
  socket.send(JSON.stringify({
    metadata: { message_type: 'session_welcome' },
    payload: { session: { id: 'session', keepalive_timeout_seconds: 10 } },
  }));
  const pong = once(socket, 'pong');
  socket.ping('test');
  assert.equal(String((await pong)[0]), 'test');
  const notification = once(events, 'chat');
  socket.send(JSON.stringify({
    metadata: { message_type: 'notification', subscription_type: 'channel.chat.message', message_id: 'delivery' },
    payload: { event: {
      broadcaster_user_id: '5', broadcaster_user_login: 'streamer', chatter_user_id: '7',
      chatter_user_login: 'sender', message_id: 'message', message: { text: '!twitch' },
    } },
  }));
  assert.equal((await notification)[0].text, '!twitch');
  assert.equal(monitor.ready, true);
});
