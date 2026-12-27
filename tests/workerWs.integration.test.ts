/**
 * Интеграция против настоящего воркера (wrangler dev локально или задеплоенный URL):
 *   WORKER_BASE=https://coviewing.<sub>.workers.dev node --import tsx --test tests/workerWs.integration.test.ts
 * Без WORKER_BASE тест пропускается (не входит в npm test).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { ClientMessage, ServerMessage } from '../src/shared/protocol';

const BASE = process.env.WORKER_BASE;
const PAGES_ORIGIN = 'https://spahomov196-debug.github.io';
const VIDEO_URL = 'https://rutube.ru/video/0c0c6fc1eee8c2c40019f94b492124ee/';

type Client = {
  ws: WebSocket;
  messages: ServerMessage[];
  send(message: ClientMessage): void;
  waitFor<T extends ServerMessage['type']>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
  close(): Promise<void>;
};

async function connect(roomId: string, origin?: string): Promise<Client> {
  const url = `${BASE!.replace(/^http/, 'ws')}/ws?room=${roomId}`;
  const ws = origin ? new WebSocket(url, { headers: { Origin: origin } }) : new WebSocket(url);
  const messages: ServerMessage[] = [];
  const seen = new Map<string, number>();
  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()) as ServerMessage);
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (e) => reject(e));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return {
    ws,
    messages,
    send(message) {
      ws.send(JSON.stringify(message));
    },
    waitFor(type, predicate = () => true, timeoutMs = 4000) {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          const start = seen.get(type) ?? 0;
          for (let i = start; i < messages.length; i += 1) {
            const m = messages[i]!;
            if (m.type === type && predicate(m as Extract<ServerMessage, { type: typeof type }>)) {
              seen.set(type, i + 1);
              resolve(m as Extract<ServerMessage, { type: typeof type }>);
              return;
            }
          }
          if (Date.now() - started > timeoutMs) {
            reject(new Error(`ожидание ${type} истекло; получено: ${messages.map((m) => m.type).join(', ')}`));
            return;
          }
          setTimeout(tick, 15);
        };
        tick();
      });
    },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}


test('Worker: health и создание комнаты (CORS для GitHub Pages)', { skip: !BASE }, async () => {
  const health = await fetch(`${BASE}/api/health`, { headers: { Origin: PAGES_ORIGIN } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
  const hj = (await health.json()) as { ok: boolean; backend: string };
  assert.equal(hj.ok, true);
  assert.equal(hj.backend, 'cloudflare-durable-objects');

  const preflight = await fetch(`${BASE}/api/rooms`, {
    method: 'OPTIONS',
    headers: { Origin: PAGES_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), PAGES_ORIGIN);

  const created = await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { Origin: PAGES_ORIGIN, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
  const data = (await created.json()) as { roomId: string; hostToken: string; inviteUrl: string };
  assert.match(data.roomId, /^[A-Za-z0-9_-]{12}$/);
  assert.ok(data.hostToken.length >= 43);
  assert.equal(data.inviteUrl, `/room/${data.roomId}`);

  const evil = await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  await evil.json();
});

test('Worker: GET /api/rutube/search — живой поиск через Rutube с CORS для Pages и валидацией', { skip: !BASE }, async () => {
  // Короткий запрос отсекается до похода в сеть.
  const short = await fetch(`${BASE}/api/rutube/search?query=${encodeURIComponent('ма')}`, { headers: { Origin: PAGES_ORIGIN } });
  assert.equal(short.status, 400);
  assert.equal(short.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
  assert.match(((await short.json()) as { error: string }).error, /3 символа/);

  const page = await fetch(`${BASE}/api/rutube/search?query=${encodeURIComponent('кот')}&page=1&pageSize=6`, { headers: { Origin: PAGES_ORIGIN } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
  const body = (await page.json()) as { items: Array<{ videoId: string; title: string; author: string; thumbnailUrl: string | null; durationSec: number | null }>; page: number; hasNext: boolean };
  assert.ok(body.items.length >= 1 && body.items.length <= 6, `items=${body.items.length}`);
  for (const item of body.items) {
    assert.match(item.videoId, /^[0-9a-f]{32}$/);
    assert.ok(item.title.length > 0 && item.author.length > 0, 'у каждой карточки есть название и канал');
    if (item.thumbnailUrl !== null) assert.match(item.thumbnailUrl, /^https:\/\/[^/]+\.rtbcdn\.ru\//);
  }
  assert.equal(body.page, 1);
  assert.equal(typeof body.hasNext, 'boolean');
});

test('Worker WS: play/pause/seek хоста синхронизируются гостю; гостю not_host; sync:request', { skip: !BASE }, async () => {
  const created = (await (await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()) as { roomId: string; hostToken: string };
  const { roomId, hostToken } = created;

  // Браузерный Origin GitHub Pages разрешён, чужой — отклоняется.
  const evil = new WebSocket(`${BASE!.replace(/^http/, 'ws')}/ws?room=${roomId}`, { headers: { Origin: 'https://evil.example' } });
  const evilResult = await new Promise<string>((resolve) => {
    evil.once('open', () => resolve('open'));
    evil.once('unexpected-response', (_req, res) => resolve(`http_${res.statusCode}`));
    evil.once('error', () => resolve('error'));
  });
  assert.equal(evilResult, 'http_403');

  const host = await connect(roomId, PAGES_ORIGIN);
  const guest = await connect(roomId, PAGES_ORIGIN);

  host.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
  const hostJoined = await host.waitFor('room:joined');
  assert.equal(hostJoined.role, 'host');
  assert.equal(JSON.stringify(hostJoined).includes(hostToken), false);

  guest.send({ type: 'room:join', roomId, participantId: 'guest-participant-1', nickname: 'Борис' });
  const guestJoined = await guest.waitFor('room:joined');
  assert.equal(guestJoined.role, 'guest');
  const presence = await host.waitFor('room:presence', (m) => m.participants.length === 2);
  assert.equal(presence.participants.find((p) => p.id === 'guest-participant-1')?.online, true);

  host.send({ type: 'source:set', url: VIDEO_URL });
  const src = await guest.waitFor('room:playback', (m) => m.sourceChanged);
  assert.deepEqual(src.source, { provider: 'rutube', videoId: '0c0c6fc1eee8c2c40019f94b492124ee' });
  assert.equal(src.revision, 1);
  assert.equal(src.force, true);

  host.send({ type: 'playback:intent', action: 'play', position: 0 });
  const play = await guest.waitFor('room:playback', (m) => m.playback.playing === true);
  assert.equal(play.revision, 2);
  assert.ok(play.playback.position >= 0 && play.playback.position < 1, `position=${play.playback.position}`);

  const beforeSeekRevision = play.revision;
  host.send({ type: 'playback:intent', action: 'seek', position: 42.5 });
  const seek = await guest.waitFor('room:playback', (m) => m.revision > beforeSeekRevision);
  assert.equal(seek.playback.position, 42.5);
  assert.equal(seek.playback.playing, true);

  host.send({ type: 'playback:intent', action: 'pause', position: 45 });
  const pause = await guest.waitFor('room:playback', (m) => m.revision > seek.revision);
  assert.equal(pause.playback.playing, false);
  assert.equal(pause.playback.position, 45);

  // Гость не может управлять.
  guest.send({ type: 'playback:intent', action: 'play', position: 0 });
  assert.equal((await guest.waitFor('room:error')).code, 'not_host');

  // Гость запрашивает синхронизацию — получает актуальный snapshot на 45 с паузой.
  guest.send({ type: 'sync:request' });
  const snapshot = await guest.waitFor('room:snapshot');
  assert.equal(snapshot.snapshot.playback.position, 45);
  assert.equal(snapshot.snapshot.playback.playing, false);
  assert.equal(snapshot.snapshot.revision, pause.revision);

  // Хост принудительно синхронизирует на 50 с play.
  host.send({ type: 'sync:force', position: 50, playing: true });
  const forced = await guest.waitFor('room:playback', (m) => m.force && m.playback.position === 50);
  assert.equal(forced.playback.playing, true);

  // Поздний гость получает то же состояние.
  const late = await connect(roomId, PAGES_ORIGIN);
  late.send({ type: 'room:join', roomId, participantId: 'guest-participant-2', nickname: 'Вера' });
  const lateJoined = await late.waitFor('room:joined');
  assert.equal(lateJoined.snapshot.playback.playing, true);
  assert.equal(lateJoined.snapshot.source?.videoId, '0c0c6fc1eee8c2c40019f94b492124ee');

  // ping/pong.
  host.send({ type: 'ping', t0: 12345 });
  const pong = await host.waitFor('pong');
  assert.equal(pong.t0, 12345);
  assert.ok(pong.serverNow > 1_700_000_000_000);

  await late.close();
  await guest.close();
  await host.close();

  // Через новое соединение: комната жива, состояние сохранилось в Durable Object.
  const hostAgain = await connect(roomId, PAGES_ORIGIN);
  hostAgain.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
  const again = await hostAgain.waitFor('room:joined');
  assert.equal(again.role, 'host');
  assert.equal(again.snapshot.playback.playing, true);
  assert.ok(again.snapshot.playback.position >= 50);
  await hostAgain.close();
});

test('Worker WS: несуществующая комната и мусорный room id', { skip: !BASE }, async () => {
  const ws = await connect('ZZZZZZZZZZZZ', PAGES_ORIGIN);
  ws.send({ type: 'room:join', roomId: 'ZZZZZZZZZZZZ', participantId: 'guest-participant-9', nickname: 'Гость' });
  assert.equal((await ws.waitFor('room:error')).code, 'room_not_found');
  await ws.close();

  const bad = await fetch(`${BASE}/ws?room=bad`);
  assert.equal(bad.status, 400);
  await bad.text();
});
