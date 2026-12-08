import { RE2JS } from 're2js';

const loginPattern = /^[a-z0-9_]{1,25}$/;
const levels = ['debug', 'info', 'warn', 'error'];
const defaultIgnoredUsers = 'nightbot,streamelements,streamlabs';

export class ConfigError extends Error {}

export function readConfig(env = process.env) {
  const errors = [];
  function invalid(name, description) {
    errors.push(`${name} : ${description}`);
  }

  function credential(name) {
    const value = env[name] ?? '';
    if (!/^[\x21-\x7e]+$/.test(value) || value.startsWith('oauth:')) {
      invalid(name, 'valeur obligatoire, sans espaces ni préfixe oauth:');
    }
    return value;
  }

  function list(name, fallback, isValid, description) {
    const value = (env[name] ?? fallback).trim();
    if (!value) return new Set();
    const items = value.split(',').map(item => item.trim().toLowerCase());
    if (items.some(item => !isValid(item))) invalid(name, description);
    return new Set(items);
  }

  function integer(name, fallback, min, max) {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      invalid(name, `entier attendu entre ${min} et ${max}`);
    }
    return value;
  }

  const channels = [...list('TWITCH_CHANNELS', '', login => loginPattern.test(login),
    'saisir les identifiants Twitch séparés par des virgules')];
  if (channels.length < 1 || channels.length > 100) {
    invalid('TWITCH_CHANNELS', 'saisir de 1 à 100 chaînes distinctes');
  }

  let webhook;
  try {
    const value = env.DISCORD_WEBHOOK_URL ?? '';
    webhook = new URL(value);
    if (/\s|\p{C}/u.test(value) || webhook.protocol !== 'https:' || webhook.host !== 'discord.com'
      || webhook.username || webhook.password || webhook.hash
      || !/^\/api\/(?:v10\/)?webhooks\/\d+\/[\w-]+$/.test(webhook.pathname)) {
      throw new Error();
    }
    for (const [key, parameter] of webhook.searchParams) {
      const valid = (key === 'thread_id' && /^\d+$/.test(parameter))
        || (key === 'wait' && (parameter === 'true' || parameter === 'false'));
      if (!valid || webhook.searchParams.getAll(key).length !== 1) throw new Error();
    }
    webhook.pathname = webhook.pathname.replace(/^\/api\/(?!v10\/)/, '/api/v10/');
    webhook.searchParams.set('wait', 'true');
  } catch {
    invalid('DISCORD_WEBHOOK_URL', 'URL HTTPS du webhook discord.com attendue (API v10)');
  }

  const prefix = env.COMMAND_PREFIX ?? '!';
  if (!/^[^\s\p{C},]{1,16}$/u.test(prefix)) {
    invalid('COMMAND_PREFIX', '1 à 16 caractères, sans espaces, virgules ni caractères de contrôle');
  }
  const regexSource = env.COMMAND_REGEX?.trim();
  let commandRegex;
  if (regexSource) {
    try {
      commandRegex = RE2JS.compile(regexSource, RE2JS.CASE_INSENSITIVE);
    } catch {
      invalid('COMMAND_REGEX', 'expression régulière RE2 invalide ou non prise en charge');
    }
  }
  const normalizedPrefix = prefix.toLowerCase();
  const commandFilter = item => item.startsWith(normalizedPrefix)
    && item.length > normalizedPrefix.length && !/\s|\p{C}/u.test(item);
  const commandDescription = 'saisir des commandes complètes avec leur préfixe, séparées par des virgules';
  const unique = env.UNIQUE_USERS_ONLY ?? 'true';
  if (unique !== 'true' && unique !== 'false') {
    invalid('UNIQUE_USERS_ONLY', 'true ou false attendu');
  }
  const level = env.LOG_LEVEL ?? 'info';
  if (!levels.includes(level)) invalid('LOG_LEVEL', levels.join(', '));

  const timezone = env.TZ ?? 'Europe/Paris';
  try {
    if (!timezone || /^[+-]/.test(timezone)) throw new Error();
    new Intl.DateTimeFormat('fr-FR', { timeZone: timezone });
  } catch {
    invalid('TZ', 'nom de fuseau IANA attendu, par exemple Europe/Paris');
  }

  const config = {
    clientId: credential('TWITCH_CLIENT_ID'),
    clientSecret: credential('TWITCH_CLIENT_SECRET'),
    accessToken: credential('TWITCH_ACCESS_TOKEN'),
    refreshToken: credential('TWITCH_REFRESH_TOKEN'),
    channels,
    webhook,
    prefix,
    commandRegex,
    threshold: integer('DETECTION_THRESHOLD', 7, 1, 100000),
    windowMs: integer('DETECTION_WINDOW_SECONDS', 30, 1, 3600) * 1000,
    cooldownMs: integer('COOLDOWN_SECONDS', 300, 0, 604800) * 1000,
    uniqueUsersOnly: unique === 'true',
    allowlist: list('COMMAND_ALLOWLIST', '', commandFilter, commandDescription),
    blocklist: list('COMMAND_BLOCKLIST', '', commandFilter, commandDescription),
    ignoredUsers: list('IGNORED_USERS', defaultIgnoredUsers, login => loginPattern.test(login),
      'saisir les identifiants Twitch séparés par des virgules'),
    level,
    timezone,
  };
  if (errors.length) throw new ConfigError(errors.join('\n'));
  return config;
}

export function createLogger(level) {
  const minimum = levels.indexOf(level);
  return Object.fromEntries(levels.map((name, index) => [name, (message, details = {}) => {
    if (index >= minimum) {
      const line = JSON.stringify({ timestamp: new Date().toISOString(), level: name, message, ...details });
      (index >= 2 ? console.error : console.log)(line);
    }
  }]));
}
