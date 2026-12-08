import { healthHost, healthPort } from './health.js';

try {
  const response = await fetch(`http://${healthHost}:${healthPort}/health`, {
    signal: AbortSignal.timeout(2500),
  });
  await response.body?.cancel();
  process.exitCode = response.ok ? 0 : 1;
} catch {
  process.exitCode = 1;
}
