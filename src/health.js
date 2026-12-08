import { createServer } from 'node:http';
import { once } from 'node:events';

export const healthHost = '127.0.0.1';
export const healthPort = 8080;

export async function startHealthServer(isReady, port = healthPort) {
  const server = createServer((request, response) => {
    const status = request.method === 'GET' && request.url === '/health'
      ? (isReady() ? 200 : 503)
      : 404;
    response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(status === 200 ? 'ok\n' : 'unavailable\n');
  });
  server.listen(port, healthHost);
  await once(server, 'listening');
  return server;
}
