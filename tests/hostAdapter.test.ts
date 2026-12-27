import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomController, type RoomTransport, type SocketHandlers } from '../src/client/room/RoomController';
import { RutubeAdapter, type RutubeEnvironment } from '../src/client/players/RutubeAdapter';
import { RUTUBE_ORIGIN, type ClientMessage, type PlaybackState, type ServerMessage, type Source } from '../src/shared/protocol';

const VIDEO_ID = '0c0c6fc1eee8c2c40019f94b492124ee';
const SOURCE: Source = { provider: 'rutube', videoId: VIDEO_ID };

/**
 * Регрессия: RutubeAdapter.mount() вызывает destroy() и очищает подписчиков.
 * RoomController обязан подписаться на события ПОСЛЕ mount(), иначе хост не шлёт
 * playback:intent, а гость не применяет состояние. Здесь связка настоящая:
 * RoomController + RutubeAdapter + фейковый iframe/окно.
 */
function setupHostWithRealAdapter(role: 'host' | 'guest' = 'host') {
  let windowListener: ((event: MessageEvent) => void) | null = null;
  let iframe: {
    title: string;
    src: string;
    attrs: Record<string, string>;
    setAttribute(name: string, value: string): void;
    contentWindow: { postMessage(message: unknown, targetOrigin: string): void };
    sent: unknown[];
    remove(): void;
  } | null = null;
  const env: RutubeEnvironment = {
    createIframe: () => {
      const sent: unknown[] = [];
      iframe = {
        title: '',
        src: '',
        attrs: {},
        setAttribute(name: string, value: string) {
          this.attrs[name] = value;
        },
        sent,
        contentWindow: {
          postMessage(message: unknown, targetOrigin: string) {
            sent.push({ message: JSON.parse(String(message)), targetOrigin });
          },
        },
        remove() {},
      };
      return iframe as unknown as HTMLIFrameElement;
    },
    addWindowListener: (listener) => {
      windowListener = listener;
      return () => {
        windowListener = null;
      };
    },
    now: () => Date.now(),
  };
  const sendFrame = (data: unknown) => {
    assert.ok(windowListener, 'адаптер должен слушать window');
    windowListener({ data: JSON.stringify(data), origin: RUTUBE_ORIGIN, source: iframe?.contentWindow } as MessageEvent);
  };

  const sent: ClientMessage[] = [];
  let handlers: SocketHandlers | null = null;
  const transport: RoomTransport = {
    connect: () => {
      assert.ok(handlers);
      handlers.onStatus('open');
      handlers.onOpen();
    },
    send: (message) => {
      sent.push(message);
      return true;
    },
    close: () => handlers?.onStatus('closed'),
  };
  const appended: unknown[] = [];
  const container = {
    appendChild: (node: unknown) => {
      appended.push(node);
      return node;
    },
    replaceChildren: () => undefined,
  } as unknown as HTMLElement;

  const controller = new RoomController({
    roomId: 'AAAAAAAAAAAA',
    nickname: role === 'host' ? 'Аня' : 'Борис',
    participantId: role === 'host' ? 'host-participant-1' : 'guest-participant-1',
    ...(role === 'host' ? { hostToken: 'host-token' } : {}),
    createSocket: (h) => {
      handlers = h;
      return transport;
    },
    createAdapter: () => new RutubeAdapter(env, { readyTimeoutMs: 1000 }),
    onChange: () => undefined,
    createEngineOptions: () => ({ setInterval: () => 1, clearInterval: () => undefined, nowMs: () => Date.now(), echoWindowMs: 50 }),
  });
  const push = (message: ServerMessage) => handlers?.onMessage(message);
  return { controller, sent, push, sendFrame, container, appended, get iframe() { return iframe; } };
}

const clock = () => Date.now();
const playback = (position: number, playing: boolean): PlaybackState => ({ position, playing, rate: 1, updatedAt: clock() });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('хост + настоящий RutubeAdapter: play после рекламного блока уходит как playback:intent(play)', async () => {
  const t = setupHostWithRealAdapter();
  t.controller.start();
  t.push({
    type: 'room:joined',
    participantId: 'host-participant-1',
    role: 'host',
    serverNow: clock(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source: null, playback: playback(0, false), revision: 0, hostId: 'host-participant-1', participants: [] },
  });
  t.controller.attachPlayerContainer(t.container);
  t.controller.setSource(`https://rutube.ru/video/${VIDEO_ID}/`);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE, revision: 1, serverNow: clock(), force: true, sourceChanged: true });
  await flush();
  assert.ok(t.iframe, 'iframe должен быть создан');
  assert.equal(t.appended.length, 1);

  t.sendFrame({ type: 'player:ready', data: { videoId: VIDEO_ID, playerId: 'video_frame' } });
  await flush();
  await flush();
  assert.equal(t.controller.getState().playerStatus, 'ready');

  // Реальный поток Rutube: рекламный блок, затем контент.
  t.sendFrame({ type: 'player:changeState', data: { state: 'advert' } });
  t.sendFrame({ type: 'player:changeState', data: { state: 'pause' } });
  t.sendFrame({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.sendFrame({ type: 'player:currentTime', data: { time: 3 } });
  t.sendFrame({ type: 'player:rollState', data: { type: 'preroll1', state: 'complete' } });
  t.sendFrame({ type: 'player:changeState', data: { state: 'advert' } });
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(
    t.sent.filter((m) => m.type === 'playback:intent').length,
    0,
    'рекламные advert/pause/playing не должны превращаться в намерения',
  );

  // Пауза контента хостом внутри окна эха не считается намерением...
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } }); // эхо в окне 50 мс
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 0);

  // ...а после окна эха — считается.
  await new Promise((resolve) => setTimeout(resolve, 80));
  t.sendFrame({ type: 'player:click' }); // постороннее событие не мешает
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } });
  const intent = t.sent.find((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent');
  assert.ok(intent, 'play хоста после окна эха должен дойти до сервера');
  assert.equal(intent.action, 'play');
  t.controller.destroy();
});

test('хост + настоящий RutubeAdapter: pause и seek нативного плеера уходят как intent с позицией', async () => {
  const t = setupHostWithRealAdapter();
  t.controller.start();
  t.push({
    type: 'room:joined',
    participantId: 'host-participant-1',
    role: 'host',
    serverNow: clock(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source: null, playback: playback(0, false), revision: 0, hostId: 'host-participant-1', participants: [] },
  });
  t.controller.attachPlayerContainer(t.container);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE, revision: 1, serverNow: clock(), force: true, sourceChanged: true });
  await flush();
  t.sendFrame({ type: 'player:ready', data: {} });
  await flush();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 80));

  // 1) Нажатие play в плеере хоста (после окна эха от первичной загрузки).
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } });
  const play = t.sent.find((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent');
  assert.ok(play && play.action === 'play', 'play должен дать intent(play)');

  await new Promise((resolve) => setTimeout(resolve, 80));
  // 2) Скачок времени при playing — нативная перемотка Rutube (плеер не шлёт отдельного события seek).
  t.sendFrame({ type: 'player:currentTime', data: { time: 10 } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  t.sendFrame({ type: 'player:currentTime', data: { time: 50 } });
  const seeks = t.sent.filter((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent' && m.action === 'seek');
  assert.ok(seeks.length >= 1, 'перемотка должна дать intent(seek)');
  assert.equal(seeks[seeks.length - 1]?.position, 50);

  await new Promise((resolve) => setTimeout(resolve, 80));
  // 3) Плавное течение времени не считается перемоткой; пауза даёт intent(pause) с позицией.
  t.sendFrame({ type: 'player:currentTime', data: { time: 50.3 } });
  t.sendFrame({ type: 'player:changeState', data: { state: 'pause' } });
  const pause = t.sent.find((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent' && m.action === 'pause');
  assert.ok(pause, 'пауза должна дать intent(pause)');
  assert.ok(Math.abs(pause.position - 50.3) < 0.2, `position=${pause.position}`);
  t.controller.destroy();
});

test('хост + настоящий RutubeAdapter: midroll — пауза для всех на время рекламы, затем продолжение с позиции хоста', async () => {
  const t = setupHostWithRealAdapter();
  t.controller.start();
  t.push({
    type: 'room:joined',
    participantId: 'host-participant-1',
    role: 'host',
    serverNow: clock(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source: null, playback: playback(0, false), revision: 0, hostId: 'host-participant-1', participants: [] },
  });
  t.controller.attachPlayerContainer(t.container);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE, revision: 1, serverNow: clock(), force: true, sourceChanged: true });
  await flush();
  t.sendFrame({ type: 'player:ready', data: {} });
  await flush();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Хост запустил контент: сначала нативное событие play приходит без предварительного currentTime.
  // (Так было и в реальном потоке: changeState playing опережал первый currentTime.)
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } });
  t.sendFrame({ type: 'player:currentTime', data: { time: 5 } });
  t.push({ type: 'room:playback', playback: playback(0, true), source: SOURCE, revision: 2, serverNow: clock(), force: false, sourceChanged: false });
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 1, 'был только intent(play)');

  // Midroll: advert → pause → rollState play. Игроки должны встать на паузу в точке 20.
  // ad-start эмитится на rollState play, когда адаптер уже зафиксировал позицию 20.
  t.sendFrame({ type: 'player:currentTime', data: { time: 20 } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  // advert → rollState play: адаптер фиксирует позицию 20 и сообщает ad-start.
  t.sendFrame({ type: 'player:changeState', data: { state: 'advert' } });
  t.sendFrame({ type: 'player:rollState', data: { type: 'midroll1', state: 'play' } });
  const pause = t.sent.find((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent' && m.action === 'pause');
  assert.ok(pause, 'начало рекламы у хоста ставит комнату на паузу');
  assert.ok(Math.abs(pause.position - 20) < 0.3, `position=${pause.position}`);
  // Сервер подтвердил паузу.
  t.push({ type: 'room:playback', playback: { position: pause.position, playing: false, rate: 1, updatedAt: clock() }, source: SOURCE, revision: 3, serverNow: clock(), force: false, sourceChanged: false });
  await flush();

  // Конец рекламы: ролик завершён, затем playing с позицией 20.6.
  await new Promise((resolve) => setTimeout(resolve, 80));
  t.sendFrame({ type: 'player:rollState', data: { type: 'midroll1', state: 'complete' } });
  t.sendFrame({ type: 'player:changeState', data: { state: 'advert' } });
  t.sendFrame({ type: 'player:currentTime', data: { time: 20.6 } });
  const intentsBefore = t.sent.filter((m) => m.type === 'playback:intent').length;
  t.sendFrame({ type: 'player:changeState', data: { state: 'playing' } });
  const after = t.sent.filter((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent').slice(intentsBefore);
  const resume = after.find((m) => m.action === 'play');
  assert.ok(resume, 'после рекламы комната возобновляется с фактической позиции хоста');
  assert.ok(Math.abs(resume.position - 20.6) < 0.2, `position=${resume.position}`);
  assert.equal(after.filter((m) => m.action === 'play').length, 1, 'play после рекламы отправляется один раз, эхо не дублирует');
  t.controller.destroy();
});

test('гость + настоящий RutubeAdapter: получает room:playback и управляет своим iframe через postMessage', async () => {
  const g = setupHostWithRealAdapter('guest');
  g.controller.start();
  g.push({
    type: 'room:joined',
    participantId: 'guest-participant-1',
    role: 'guest',
    serverNow: clock(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source: SOURCE, playback: playback(30, true), revision: 1, hostId: 'host-participant-1', participants: [] },
  });
  g.controller.attachPlayerContainer(g.container);
  await flush();
  assert.ok(g.iframe, 'гостевой iframe создан');
  g.sendFrame({ type: 'player:ready', data: {} });
  await flush();
  await flush();
  const posted = (g.iframe?.sent ?? []) as Array<{ message: { type: string; data: Record<string, unknown> }; targetOrigin: string }>;
  const seek = posted.find((p) => p.message.type === 'player:setCurrentTime');
  const play = posted.find((p) => p.message.type === 'player:play');
  assert.ok(seek, 'гостю отправлена команда setCurrentTime');
  assert.ok(Math.abs(Number(seek?.message.data.time) - 30) < 1, `time=${seek?.message.data.time}`);
  assert.ok(play, 'гостю отправлена команда play');
  assert.equal(seek?.targetOrigin, RUTUBE_ORIGIN);
  // Гость не шлёт намерений хосту никогда.
  g.sendFrame({ type: 'player:changeState', data: { state: 'pause' } });
  g.sendFrame({ type: 'player:currentTime', data: { time: 5 } });
  assert.equal(g.sent.filter((m) => m.type === 'playback:intent' || m.type === 'sync:force').length, 0);
  g.controller.destroy();
});
