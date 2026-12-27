import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../src/server/app';
import type { ServerMessage } from '../src/shared/protocol';

const STATIC_FIXTURE = fileURLToPath(new URL('./fixtures/static', import.meta.url));

const VIDEO_ID = '0c0c6fc1eee8c2c40019f94b492124ee';
const VIDEO_URL = `https://rutube.ru/video/${VIDEO_ID}/`;

type Client = {
  ws: WebSocket;
  messages: ServerMessage[];
  send(message: unknown): void;
  sendRaw(text: string): void;
  waitFor<T extends ServerMessage['type']>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
  clear(): void;
  close(): Promise<void>;
};

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: ServerMessage[] = [];
    const waiters: Array<{ type: string; predicate: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.type === message.type && waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        messages,
        send(message) {
          ws.send(JSON.stringify(message));
        },
        sendRaw(text) {
          ws.send(text);
        },
        waitFor(type, predicate = () => true, timeoutMs = 3000) {
          const check = (m: ServerMessage): boolean => m.type === type && (predicate as (x: ServerMessage) => boolean)(m);
          const existing = messages.find(check);
          if (existing) return Promise.resolve(existing as Extract<ServerMessage, { type: typeof type }>);
          return new Promise((resolveWait, rejectWait) => {
            const timer = setTimeout(() => {
              rejectWait(new Error(`ожидание ${type} истекло; получено: ${messages.map((m) => m.type).join(', ')}`));
            }, timeoutMs);
            waiters.push({
              type,
              predicate: check,
              resolve: (m) => {
                clearTimeout(timer);
                resolveWait(m as Extract<ServerMessage, { type: typeof type }>);
              },
            });
          });
        },
        clear() {
          messages.length = 0;
        },
        close() {
          return new Promise((resolveClose) => {
            if (ws.readyState === WebSocket.CLOSED) return resolveClose();
            ws.once('close', () => resolveClose());
            ws.close();
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function createRoom(baseUrl: string): Promise<{ roomId: string; hostToken: string; inviteUrl: string }> {
  const response = await fetch(`${baseUrl}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 201);
  return (await response.json()) as { roomId: string; hostToken: string; inviteUrl: string };
}

test('HTTP: health, создание комнаты, SPA-fallback и 404 для API', async () => {
  const app = createApp({ staticDir: STATIC_FIXTURE });
  const { port } = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok: boolean; rooms: number; protocol: number };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.rooms, 0);

    const created = await createRoom(base);
    assert.match(created.roomId, /^[A-Za-z0-9_-]{12}$/);
    assert.ok(created.hostToken.length >= 40);
    assert.equal(created.inviteUrl, `/room/${created.roomId}`);
    assert.equal(app.store.size, 1);

    const health2 = (await (await fetch(`${base}/api/health`)).json()) as { rooms: number };
    assert.equal(health2.rooms, 1);

    const missing = await fetch(`${base}/api/nope`);
    assert.equal(missing.status, 404);
    const badMethod = await fetch(`${base}/api/rooms`, { method: 'GET' });
    assert.equal(badMethod.status, 404);

    // Прямой заход по ссылке-приглашению отдаёт SPA (index.html), а не 404.
    const invite = await fetch(`${base}/room/${created.roomId}`, { headers: { Accept: 'text/html' } });
    assert.equal(invite.status, 200);
    assert.match(invite.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await invite.text(), /<div id="app">/);

    // Выход за пределы каталога статики не отдаёт файлы сервера.
    const traversal = await fetch(`${base}/..%2f..%2fpackage.json`, { headers: { Accept: 'text/html' } });
    assert.equal(traversal.status, 200);
    const body = await traversal.text();
    assert.ok(!body.includes('"coviewing"'), 'package.json не должен утекать через path traversal');
    assert.match(body, /<div id="app">/);

    // Несуществующий ассет — 404, а не index.html.
    const missingAsset = await fetch(`${base}/assets/does-not-exist.js`);
    assert.equal(missingAsset.status, 404);
    await missingAsset.text();
    // Несуществующий SPA-маршрут отдаёт index.html.
    const spaRoute = await fetch(`${base}/some/unknown/route`);
    assert.equal(spaRoute.status, 200);
    assert.match(await spaRoute.text(), /<div id="app">/);
  } finally {
    await app.close();
  }
});

test('WS: полный сценарий комнаты — вход, host-only управление, play/pause/seek у гостя', async () => {
  const app = createApp();
  const { port } = await app.listen(0);
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const host = await connect(wsUrl);
  const guest = await connect(wsUrl);
  try {
    const { roomId, hostToken } = await createRoom(`http://127.0.0.1:${port}`);

    // Хост входит с токеном создателя.
    host.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
    const hostJoined = await host.waitFor('room:joined');
    assert.equal(hostJoined.role, 'host');
    assert.equal(hostJoined.participantId, 'host-participant-1');
    assert.equal(hostJoined.snapshot.source, null);
    assert.equal(JSON.stringify(hostJoined).includes(hostToken), false, 'hostToken не должен возвращаться сервером');

    // Гость входит без токена.
    guest.send({ type: 'room:join', roomId, participantId: 'guest-participant-1', nickname: 'Борис' });
    const guestJoined = await guest.waitFor('room:joined');
    assert.equal(guestJoined.role, 'guest');
    assert.equal(guestJoined.snapshot.hostId, 'host-participant-1');

    // Оба видят двоих участников.
    const presence = await host.waitFor('room:presence', (m) => m.participants.length === 2);
    assert.deepEqual(presence.participants.map((p) => [p.nickname, p.role, p.online]), [['Аня', 'host', true], ['Борис', 'guest', true]]);
    await guest.waitFor('room:presence', (m) => m.participants.length === 2);

    // Гость не может выбрать источник или управлять воспроизведением.
    guest.send({ type: 'source:set', url: VIDEO_URL });
    assert.equal((await guest.waitFor('room:error')).code, 'not_host');

    // Хост вставляет ссылку на Rutube-видео.
    host.send({ type: 'source:set', url: VIDEO_URL });
    const sourceBroadcast = await guest.waitFor('room:playback');
    assert.deepEqual(sourceBroadcast.source, { provider: 'rutube', videoId: VIDEO_ID });
    assert.equal(sourceBroadcast.sourceChanged, true);
    assert.equal(sourceBroadcast.force, true);
    assert.equal(sourceBroadcast.revision, 1);
    assert.equal(sourceBroadcast.playback.playing, false);
    await host.waitFor('room:playback', (m) => m.revision === 1);

    // Гость пытается нажать play — сервер отклоняет, revision не меняется.
    guest.clear();
    guest.send({ type: 'playback:intent', action: 'play', position: 999 });
    assert.equal((await guest.waitFor('room:error')).code, 'not_host');
    assert.equal(app.store.debugRoom(roomId)?.revision, 1);

    // Хост: play на 12.5 c.
    host.clear();
    guest.clear();
    host.send({ type: 'playback:intent', action: 'play', position: 12.5 });
    const hostPlay = await host.waitFor('room:playback');
    const guestPlay = await guest.waitFor('room:playback');
    assert.equal(hostPlay.revision, 2);
    assert.deepEqual(guestPlay.playback, { position: 12.5, playing: true, rate: 1, updatedAt: hostPlay.playback.updatedAt });
    assert.equal(guestPlay.force, false);
    assert.equal(guestPlay.sourceChanged, false);
    assert.deepEqual(guestPlay.source, { provider: 'rutube', videoId: VIDEO_ID });

    // Хост: seek на 95 c во время воспроизведения.
    host.clear();
    guest.clear();
    host.send({ type: 'playback:intent', action: 'seek', position: 95 });
    const guestSeek = await guest.waitFor('room:playback');
    assert.equal(guestSeek.revision, 3);
    assert.equal(guestSeek.playback.position, 95);
    assert.equal(guestSeek.playback.playing, true, 'seek во время игры сохраняет воспроизведение');
    const hostSeek = await host.waitFor('room:playback');
    assert.equal(hostSeek.revision, 3);

    // Немного ждём и ставим паузу на 96 c.
    await sleep(120);
    host.clear();
    guest.clear();
    host.send({ type: 'playback:intent', action: 'pause', position: 96 });
    const guestPause = await guest.waitFor('room:playback');
    assert.equal(guestPause.revision, 4);
    assert.equal(guestPause.playback.position, 96);
    assert.equal(guestPause.playback.playing, false);
    assert.equal(guestPause.serverNow, guestPause.playback.updatedAt);

    // Гость нажимает «Синхронизировать» — получает свежий snapshot только он.
    host.clear();
    guest.clear();
    guest.send({ type: 'sync:request' });
    const snapshot = await guest.waitFor('room:snapshot');
    assert.equal(snapshot.snapshot.revision, 4);
    assert.deepEqual(snapshot.snapshot.playback, guestPause.playback);
    assert.equal(snapshot.snapshot.participants.length, 2);
    await sleep(30);
    assert.equal(host.messages.length, 0, 'snapshot гостя не должен рассылаться хосту');

    // Хост нажал «Синхронизировать»: своё фактическое время рассылается всем принудительно.
    guest.clear();
    host.send({ type: 'sync:force', position: 97.25, playing: true });
    const forced = await guest.waitFor('room:playback');
    assert.equal(forced.force, true);
    assert.equal(forced.revision, 5);
    assert.equal(forced.playback.position, 97.25);
    assert.equal(forced.playback.playing, true);

    // Невалидная ссылка от хоста — ошибка только ему, состояние не меняется.
    host.clear();
    guest.clear();
    host.send({ type: 'source:set', url: 'https://evil.example/video/123' });
    assert.equal((await host.waitFor('room:error')).code, 'invalid_source');
    await sleep(30);
    assert.equal(guest.messages.length, 0);
    assert.equal(app.store.debugRoom(roomId)?.revision, 5);

    // ping/pong для оценки смещения часов.
    guest.send({ type: 'ping', t0: 123456 });
    const pong = await guest.waitFor('pong');
    assert.equal(pong.t0, 123456);
    assert.ok(Math.abs(pong.serverNow - Date.now()) < 1000);
  } finally {
    await host.close();
    await guest.close();
    await app.close();
  }
});

test('WS: ошибки протокола и переподключение с восстановлением состояния', async () => {
  const app = createApp();
  const { port } = await app.listen(0);
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const host = await connect(wsUrl);
  const guest = await connect(wsUrl);
  try {
    const { roomId, hostToken } = await createRoom(`http://127.0.0.1:${port}`);
    host.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
    await host.waitFor('room:joined');
    guest.send({ type: 'room:join', roomId, participantId: 'guest-participant-1', nickname: 'Борис' });
    await guest.waitFor('room:joined');
    host.send({ type: 'source:set', url: VIDEO_URL });
    host.send({ type: 'playback:intent', action: 'play', position: 33 });
    await guest.waitFor('room:playback', (m) => m.revision === 2);

    // Битый JSON, бинарное сообщение и сообщение до входа.
    guest.clear();
    guest.sendRaw('{not json');
    assert.equal((await guest.waitFor('room:error')).code, 'bad_message');

    guest.clear();
    guest.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    assert.equal((await guest.waitFor('room:error')).code, 'bad_message');

    const unjoined = await connect(wsUrl);
    unjoined.send({ type: 'playback:intent', action: 'play', position: 1 });
    assert.equal((await unjoined.waitFor('room:error')).code, 'bad_message');
    unjoined.clear();
    unjoined.send({ type: 'room:join', roomId: 'ZZZZZZZZZZZZ', participantId: 'guest-participant-9', nickname: 'Гость' });
    assert.equal((await unjoined.waitFor('room:error')).code, 'room_not_found');
    await unjoined.close();

    // Гость переподключается: получает актуальный snapshot с той же ревизией.
    await guest.close();
    const guestAgain = await connect(wsUrl);
    guestAgain.send({ type: 'room:join', roomId, participantId: 'guest-participant-1', nickname: 'Борис' });
    const rejoin = await guestAgain.waitFor('room:joined');
    assert.equal(rejoin.role, 'guest');
    assert.equal(rejoin.snapshot.revision, 2);
    assert.equal(rejoin.snapshot.playback.position, 33);
    assert.equal(rejoin.snapshot.playback.playing, true);
    assert.deepEqual(rejoin.snapshot.source, { provider: 'rutube', videoId: VIDEO_ID });

    // Хост переподключается с тем же токеном: роль сохраняется, состояние тоже.
    await host.close();
    const hostAgain = await connect(wsUrl);
    hostAgain.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
    const hostRejoin = await hostAgain.waitFor('room:joined');
    assert.equal(hostRejoin.role, 'host');
    assert.equal(hostRejoin.snapshot.revision, 2);
    hostAgain.send({ type: 'playback:intent', action: 'pause', position: 35 });
    const guestPause = await guestAgain.waitFor('room:playback', (m) => m.revision === 3);
    assert.equal(guestPause.playback.playing, false);

    // Без токена тот же participantId хоста занять нельзя.
    const intruder = await connect(wsUrl);
    intruder.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Не Аня' });
    assert.equal((await intruder.waitFor('room:error')).code, 'not_host');
    await intruder.close();

    await hostAgain.close();
    await guestAgain.close();
  } finally {
    await host.close();
    await guest.close();
    await app.close();
  }
});

test('WS: уход хоста закрывает комнату после grace-периода и уведомляет гостей', async () => {
  const app = createApp({ hostGraceMs: 250, emptyGraceMs: 5000, sweepIntervalMs: 40 });
  const { port } = await app.listen(0);
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const host = await connect(wsUrl);
  const guest = await connect(wsUrl);
  try {
    const { roomId, hostToken } = await createRoom(`http://127.0.0.1:${port}`);
    host.send({ type: 'room:join', roomId, participantId: 'host-participant-1', nickname: 'Аня', hostToken });
    await host.waitFor('room:joined');
    guest.send({ type: 'room:join', roomId, participantId: 'guest-participant-1', nickname: 'Борис' });
    await guest.waitFor('room:joined');

    await host.close();
    const offline = await guest.waitFor('room:presence', (m) => m.participants.some((p) => p.id === 'host-participant-1' && !p.online));
    assert.equal(offline.hostId, 'host-participant-1');

    const closed = await guest.waitFor('room:closed', () => true, 2000);
    assert.equal(closed.reason, 'host_timeout');
    assert.equal(app.store.size, 0);
  } finally {
    await host.close();
    await guest.close();
    await app.close();
  }
});

test('WS: сообщения на другие пути upgrade отклоняются', async () => {
  const app = createApp();
  const { port } = await app.listen(0);
  try {
    const status = await new Promise<number | string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/not-ws`);
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 'no-status'));
      ws.once('open', () => resolve('open'));
      ws.once('error', () => resolve('error'));
    });
    assert.equal(status, 404);
  } finally {
    await app.close();
  }
});
