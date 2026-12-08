const deduplicationMs = 10 * 60 * 1000;
const deduplicationCapacity = 100000;

class CommandWindow {
  messages = [];
  head = 0;
  users = new Map();
  cooldownUntil = 0;

  expire(cutoff) {
    while (this.head < this.messages.length && this.messages[this.head].time < cutoff) {
      const { userId } = this.messages[this.head++];
      const count = this.users.get(userId) - 1;
      if (count === 0) this.users.delete(userId);
      else this.users.set(userId, count);
    }
    if (this.head > 0 && (this.head === this.messages.length || (this.head >= 64 && this.head * 2 >= this.messages.length))) {
      this.messages = this.messages.slice(this.head);
      this.head = 0;
    }
  }

  add(time, userId) {
    this.messages.push({ time, userId });
    this.users.set(userId, (this.users.get(userId) ?? 0) + 1);
  }

  get count() {
    return this.messages.length - this.head;
  }
}

export class Detector {
  #windows = new Map();
  #seen = new Map();

  constructor(config, { clock = () => performance.now(), wallClock = Date.now } = {}) {
    this.config = config;
    this.clock = clock;
    this.wallClock = wallClock;
  }

  receive({ deliveryId, messageId, channelId, channel, userId, user, text }) {
    const config = this.config;
    if (!text.startsWith(config.prefix) || config.ignoredUsers.has(user.toLowerCase())) return;
    const word = text.split(/\s/u, 1)[0];
    if (word.length === config.prefix.length) return;
    const command = word.toLowerCase();
    if (config.blocklist.has(command)) return;
    if (config.allowlist.size && !config.allowlist.has(command)) return;

    const time = this.clock();
    const deliveryKey = deliveryId && `delivery:${deliveryId}`;
    const messageKey = messageId && `chat:${channelId}:${messageId}`;
    if ([deliveryKey, messageKey].some(key => key && (this.#seen.get(key) ?? 0) > time)) return;
    for (const key of [deliveryKey, messageKey]) {
      if (!key) continue;
      this.#seen.delete(key);
      this.#seen.set(key, time + deduplicationMs);
    }
    this.#expireSeen(time);

    const key = `${channelId}:${command}`;
    let window = this.#windows.get(key);
    if (!window) {
      window = new CommandWindow();
      this.#windows.set(key, window);
    }
    window.expire(time - config.windowMs);
    window.add(time, userId);
    const uniqueUsers = window.users.size;
    const totalMessages = window.count;
    const count = config.uniqueUsersOnly ? uniqueUsers : totalMessages;
    if (count < config.threshold || time < window.cooldownUntil) return;

    window.cooldownUntil = time + config.cooldownMs;
    return {
      channel,
      command,
      totalMessages,
      uniqueUsers,
      durationMs: Math.round(time - window.messages[window.head].time),
      detectedAt: this.wallClock(),
    };
  }

  cleanup() {
    const time = this.clock();
    for (const [key, window] of this.#windows) {
      window.expire(time - this.config.windowMs);
      if (window.count === 0 && window.cooldownUntil <= time) this.#windows.delete(key);
    }
    this.#expireSeen(time);
  }

  #expireSeen(time) {
    for (const [key, expiresAt] of this.#seen) {
      if (expiresAt > time && this.#seen.size <= deduplicationCapacity) break;
      this.#seen.delete(key);
    }
  }
}
