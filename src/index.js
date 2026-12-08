import { ConfigError, createLogger, readConfig } from './config.js';
import { Detector } from './detector.js';
import { DiscordWebhook } from './discord.js';
import { TwitchMonitor } from './eventsub.js';
import { startHealthServer } from './health.js';
import { TwitchHelix } from './helix.js';
import { ServiceError } from './http.js';
import { openTokenStore, TwitchOAuth } from './oauth.js';

async function main(config, logger) {
  process.env.TZ = config.timezone;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => {
    if (signal.aborted) return;
    logger.info('Arrêt demandé');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let health;
  let cleanup;
  let discord;
  try {
    const store = await openTokenStore(config);
    signal.throwIfAborted();
    const oauth = new TwitchOAuth({ config, store, signal, logger });
    const helix = new TwitchHelix({ oauth, clientId: config.clientId });
    const detector = new Detector(config);
    discord = new DiscordWebhook({ ...config, logger });
    const twitch = new TwitchMonitor({
      channels: config.channels, oauth, helix, logger,
      onChat(message) {
        const alert = detector.receive(message);
        if (alert && discord.enqueue(alert)) {
          logger.info('Seuil de détection atteint', {
            channel: alert.channel, messages: alert.totalMessages, users: alert.uniqueUsers,
          });
        }
      },
    });
    health = await startHealthServer(() => !signal.aborted && twitch.ready && discord.available);
    cleanup = setInterval(() => detector.cleanup(), 60000).unref();
    logger.info('Surveillance Twitch en cours de démarrage', { channels: config.channels.length });
    await twitch.run(signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    controller.abort();
    clearInterval(cleanup);
    health?.close();
    await discord?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

let logger = createLogger('info');
try {
  const config = readConfig();
  logger = createLogger(config.level);
  await main(config, logger);
} catch (error) {
  const known = error instanceof ConfigError || error instanceof ServiceError;
  logger.error(known ? error.message : 'Erreur interne au démarrage ou pendant la surveillance');
  process.exitCode = 1;
}
