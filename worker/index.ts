/**
 * Cloudflare Worker: HTTP API комнат и маршрутизация WebSocket в Durable Object.
 *
 *   POST /api/rooms         → создать комнату { roomId, hostToken, inviteUrl }
 *   GET  /api/health        → { ok, protocol, backend }
 *   GET  /api/rutube/search?query=…&page=…&pageSize=… → поиск видео Rutube (прокси без CORS)
 *   GET  /ws?room=<id>      → WebSocket-соединение с DO комнаты <id>
 *
 * Один DO = одна комната. Протокол сообщений тот же, что у Node-сервера (src/shared/protocol.ts).
 */
import { PROTOCOL_VERSION, ROOM_ID_PATTERN } from '../src/shared/protocol';
import { proxyRutubeSearch } from '../src/shared/rutubeSearchProxy';
import type { WorkerEnv } from './env';
import { randomRoomId } from './ids';
import { RoomDO } from './room-do';

export { RoomDO };

function allowedOrigins(env: WorkerEnv): string[] {
  return (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter((value) => value.length > 0 && value !== '*');
}

/**
 * Браузерные cross-origin запросы разрешаем только для перечисленных origin'ов;
 * same-origin (страница и API на одном домене) и запросы без Origin (curl, тесты) пропускаем.
 */
function isOriginAllowed(request: Request, url: URL, env: WorkerEnv): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  const list = allowedOrigins(env);
  if (list.includes(origin)) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

function corsHeaders(request: Request, env: WorkerEnv): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) return { Vary: 'Origin' };
  const list = allowedOrigins(env);
  if (list.includes(origin)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return { Vary: 'Origin' };
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const cors = corsHeaders(request, env);

    if (method === 'OPTIONS') {
      if (request.headers.get('Origin') && cors['Access-Control-Allow-Origin'] === undefined) {
        return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600',
        },
      });
    }

    if (url.pathname === '/api/health' && method === 'GET') {
      return json({ ok: true, protocol: PROTOCOL_VERSION, backend: 'cloudflare-durable-objects' }, 200, cors);
    }

    if (url.pathname === '/api/rutube/search' && method === 'GET') {
      // Прокси к публичному поиску Rutube: браузерный fetch к rutube.ru блокируется CORS.
      const result = await proxyRutubeSearch(url.searchParams, fetch);
      if (!result.ok) return json({ error: result.error }, result.status, { ...cors, 'Cache-Control': 'no-store' });
      return json(result.body, 200, { ...cors, 'Cache-Control': `public, max-age=${result.cacheSeconds}, s-maxage=${result.cacheSeconds}` });
    }

    if (url.pathname === '/api/rooms' && method === 'POST') {
      const roomId = randomRoomId();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const created = await stub.fetch(`https://room.internal/__create?id=${roomId}`, { method: 'POST' });
      if (!created.ok) return json({ error: 'Не удалось создать комнату' }, 503, cors);
      const data = (await created.json()) as { roomId: string; hostToken: string };
      return json({ roomId: data.roomId, hostToken: data.hostToken, inviteUrl: `/room/${data.roomId}` }, 201, cors);
    }

    if (url.pathname === '/ws' && method === 'GET') {
      const roomId = url.searchParams.get('room') ?? '';
      if (!ROOM_ID_PATTERN.test(roomId)) {
        return json({ error: 'Укажите ?room=<id комнаты>' }, 400, cors);
      }
      if ((request.headers.get('Upgrade') ?? '').toLowerCase() !== 'websocket') {
        return json({ error: 'Upgrade Required' }, 426, cors);
      }
      if (!isOriginAllowed(request, url, env)) {
        return new Response('Forbidden origin', { status: 403, headers: { Vary: 'Origin' } });
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      // DO видит исходный URL (/ws?room=...) и Upgrade-заголовки; тело не нужно.
      return stub.fetch(request);
    }

    return json({ error: 'not_found' }, 404, cors);
  },
} satisfies { fetch(request: Request, env: WorkerEnv): Promise<Response> };
