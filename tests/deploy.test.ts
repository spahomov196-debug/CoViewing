import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../src/server/app';
import { wsUrl } from '../src/client/config';

const STATIC_FIXTURE = fileURLToPath(new URL('./fixtures/static', import.meta.url));
const PAGES_ORIGIN = 'https://user.github.io';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/**
 * Запрос через node:http, а не глобальный fetch (undici): в Node 24 на Windows
 * keep-alive пул undici между файлами теста валит процесс libuv-ассертом при выходе.
 */
function httpRequest(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { Connection: 'close', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withApp(options: Parameters<typeof createApp>[0], run: (port: number) => Promise<void>): Promise<void> {
  const app = createApp(options);
  const { port } = await app.listen(0, '127.0.0.1');
  try {
    await run(port);
  } finally {
    await app.close();
  }
}

test('CORS: разрешённый origin получает Access-Control-Allow-Origin, чужой — нет', async () => {
  await withApp({ staticDir: STATIC_FIXTURE, corsOrigins: [PAGES_ORIGIN] }, async (port) => {
    const preflight = await httpRequest(port, 'OPTIONS', '/api/rooms', {
      Origin: PAGES_ORIGIN,
      'Access-Control-Request-Method': 'POST',
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], PAGES_ORIGIN);
    assert.match(String(preflight.headers['access-control-allow-methods']), /POST/);

    const created = await httpRequest(port, 'POST', '/api/rooms', { Origin: PAGES_ORIGIN, 'Content-Type': 'application/json' }, '{}');
    assert.equal(created.status, 201);
    assert.equal(created.headers['access-control-allow-origin'], PAGES_ORIGIN);
    const body = JSON.parse(created.body) as { roomId: string; hostToken: string };
    assert.equal(typeof body.hostToken, 'string');

    const evilPreflight = await httpRequest(port, 'OPTIONS', '/api/rooms', {
      Origin: 'https://evil.example',
      'Access-Control-Request-Method': 'POST',
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers['access-control-allow-origin'], undefined);

    const evilPost = await httpRequest(port, 'POST', '/api/rooms', { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, '{}');
    assert.equal(evilPost.headers['access-control-allow-origin'], undefined);
  });
});

test('CORS: без corsOrigins заголовки не выдаются, health работает как раньше', async () => {
  await withApp({ staticDir: STATIC_FIXTURE }, async (port) => {
    const health = await httpRequest(port, 'GET', '/api/health', { Origin: PAGES_ORIGIN });
    assert.equal(health.status, 200);
    assert.equal(health.headers['access-control-allow-origin'], undefined);
    const json = JSON.parse(health.body) as { ok: boolean };
    assert.equal(json.ok, true);
  });
});

/** Пытается открыть WS с заданным Origin; возвращает 'open' или HTTP-код отказа. */
function wsOutcome(port: number, origin: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: origin } });
    ws.once('open', () => {
      ws.close();
      resolve('open');
    });
    ws.once('unexpected-response', (_req, res) => resolve(`http_${res.statusCode}`));
    ws.once('error', () => resolve('error'));
  });
}

test('wsUrl: ?room=<id> добавляется к явному VITE_WS_URL или к своему origin', () => {
  // Без import.meta.env (node-тесты) VITE_WS_URL пуст → same-origin схема по протоколу страницы.
  assert.equal(wsUrl({ protocol: 'https:', host: 'spahomov196-debug.github.io' }, 'AbCdEf123456'), 'wss://spahomov196-debug.github.io/ws?room=AbCdEf123456');
  assert.equal(wsUrl({ protocol: 'http:', host: 'localhost:5173' }, 'AbCdEf123456'), 'ws://localhost:5173/ws?room=AbCdEf123456');
  assert.equal(wsUrl({ protocol: 'https:', host: 'x' }), 'wss://x/ws');
});

test('WS Origin: при заданном списке чужой сайт отклоняется, Pages-origin и same-origin проходят', async () => {
  await withApp({ staticDir: STATIC_FIXTURE, corsOrigins: [PAGES_ORIGIN] }, async (port) => {
    // Same-origin: Host совпадает с origin (как при монолитном хостинге).
    assert.equal(await wsOutcome(port, `http://127.0.0.1:${port}`), 'open');
    // Явно разрешённый origin фронтенда (GitHub Pages).
    assert.equal(await wsOutcome(port, PAGES_ORIGIN), 'open');
    // Чужой сайт получает отказ до upgrade.
    assert.equal(await wsOutcome(port, 'https://evil.example'), 'http_403');
  });
});
