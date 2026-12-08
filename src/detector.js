const deduplicationMs = 10 * 60 * 1000;
const deduplicationCapacity = 100000;
const displayedVariants = 5;

function removeOccurrence(counts, key) {
  const remaining = counts.get(key) - 1;
  if (remaining === 0) counts.delete(key);
  else counts.set(key, remaining);
}

class CommandWindow {
  messages = [];
  head = 0;
  users = new Map();
  cooldownUntil = 0;

  constructor(trackVariants) {
    this.variants = trackVariants ? new Map() : undefined;
  }

  expire(cutoff) {
    while (this.head < this.messages.length && this.messages[this.head].time < cutoff) {
      const { userId, variant } = this.messages[this.head++];
      removeOccurrence(this.users, userId);
      if (this.variants) removeOccurrence(this.variants, variant);
    }
    if (this.head > 0 && (this.head === this.messages.length || (this.head >= 64 && this.head * 2 >= this.messages.length))) {
      this.messages = this.messages.slice(this.head);
      this.head = 0;
    }
  }

  add(time, userId, variant) {
    this.messages.push({ time, userId, variant });
    this.users.set(userId, (this.users.get(userId) ?? 0) + 1);
    if (this.variants) this.variants.set(variant, (this.variants.get(variant) ?? 0) + 1);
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
    const regex = config.commandRegex;
    if (regex && !regex.test(command)) return;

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

    const key = regex ? channelId : `${channelId}:${command}`;
    let window = this.#windows.get(key);
    if (!window) {
      window = new CommandWindow(Boolean(regex));
      this.#windows.set(key, window);
    }
    window.expire(time - config.windowMs);
    window.add(time, userId, regex ? command : undefined);
    const uniqueUsers = window.users.size;
    const totalMessages = window.count;
    const count = config.uniqueUsersOnly ? uniqueUsers : totalMessages;
    if (count < config.threshold || time < window.cooldownUntil) return;

    window.cooldownUntil = time + config.cooldownMs;
    return {
      channel,
      command,
      ...(window.variants && {
        variants: window.variants.entries().take(displayedVariants).toArray(),
        variantCount: window.variants.size,
      }),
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
