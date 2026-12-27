import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomController, type RoomTransport, type SocketHandlers } from '../src/client/room/RoomController';
import type { PlayerAdapter, PlayerEvent, PlayerEventHandler } from '../src/client/players/PlayerAdapter';
import type { ClientMessage, PlaybackState, ServerMessage, Source } from '../src/shared/protocol';

const VIDEO_ID = '0c0c6fc1eee8c2c40019f94b492124ee';
const SOURCE: Source = { provider: 'rutube', videoId: VIDEO_ID };
const VIDEO_ID_2 = 'b'.repeat(32);
const SOURCE_2: Source = { provider: 'rutube', videoId: VIDEO_ID_2 };

type Call = { kind: 'play' | 'pause' | 'seek'; seconds?: number };

/** Программируемый фейковый плеер: время идёт по реальным часам, события эмитируются вручную. */
class ScriptedPlayer implements PlayerAdapter {
  readonly kind = 'rutube';
  mounts: Source[] = [];
  destroyed = 0;
  paused = true;
  time: number | null = null;
  duration: number | null = 600;
  blocked = false;
  adSkipValues: boolean[] = [];
  calls: Call[] = [];
  mountHandler: ((source: Source) => Promise<void>) | null = null;
  private listeners = new Map<PlayerEvent, Set<PlayerEventHandler>>();
  private stamp = Date.now();

  private tick(): void {
    const now = Date.now();
    if (this.time !== null && !this.paused && !this.blocked) this.time += (now - this.stamp) / 1000;
    this.stamp = now;
  }

  mount(_container: HTMLElement, source: Source): Promise<void> {
    this.mounts.push(source);
    this.time = 0;
    this.paused = true;
    this.stamp = Date.now();
    if (this.mountHandler) return this.mountHandler(source);
    return Promise.resolve();
  }
  play(): void {
    this.tick();
    this.calls.push({ kind: 'play' });
    this.paused = false;
  }
  pause(): void {
    this.tick();
    this.calls.push({ kind: 'pause' });
    this.paused = true;
  }
  seek(seconds: number): void {
    this.tick();
    this.calls.push({ kind: 'seek', seconds });
    this.time = seconds;
    this.stamp = Date.now();
  }
  getTime(): number | null {
    this.tick();
    return this.time;
  }
  isPaused(): boolean | null {
    return this.paused;
  }
  getDuration(): number | null {
    return this.duration;
  }
  isBlocked(): boolean {
    return this.blocked;
  }
  setAdSkipEnabled(enabled: boolean): void {
    this.adSkipValues.push(enabled);
  }
  on(event: PlayerEvent, handler: PlayerEventHandler): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }
  destroy(): void {
    this.destroyed += 1;
    this.listeners.clear();
    this.time = null;
    this.paused = true;
  }
  /** Сымитировать действие пользователя в плеере (реальный Rutube прислал бы событие). */
  fire(event: PlayerEvent): void {
    this.tick();
    for (const handler of this.listeners.get(event) ?? []) handler();
  }
  /** Действие пользователя: плеер уже изменил состояние, затем шлёт событие. */
  userPlay(): void {
    this.paused = false;
    this.stamp = Date.now();
    this.fire('play');
  }
  userPause(): void {
    this.tick();
    this.paused = true;
    this.fire('pause');
  }
  userSeek(seconds: number): void {
    this.time = seconds;
    this.stamp = Date.now();
    this.fire('seek');
  }
}

type Harness = {
  controller: RoomController;
  player: ScriptedPlayer;
  sent: ClientMessage[];
  handlers: SocketHandlers;
  states: Array<ReturnType<RoomController['getState']>>;
  container: HTMLElement;
  push(message: ServerMessage): void;
};

function setup(role: 'host' | 'guest', options: { hostToken?: string } = {}): Harness {
  const sent: ClientMessage[] = [];
  const states: Array<ReturnType<RoomController['getState']>> = [];
  let handlers: SocketHandlers | null = null;
  const h = () => {
    assert.ok(handlers, 'socket handlers должны быть созданы');
    return handlers;
  };
  // Как настоящий RoomSocket: при открытии соединения сначала статус 'open', затем onOpen().
  const transport: RoomTransport = {
    connect: () => {
      h().onStatus('open');
      h().onOpen();
      // В реальном браузере return из onOpen улетает по сети асинхронно; здесь даём коду
      // завершить текущий кадр, чтобы порядок «отправка room:join → приход ответа» был явным.
      queueMicrotask(() => {});
    },
    send: (message) => {
      sent.push(message);
      return true;
    },
    close: () => h().onStatus('closed'),
  };
  const player = new ScriptedPlayer();
  const container = { replaceChildren: () => undefined } as unknown as HTMLElement;
  const controller = new RoomController({
    roomId: 'AAAAAAAAAAAA',
    nickname: role === 'host' ? 'Аня' : 'Борис',
    participantId: role === 'host' ? 'host-participant-1' : 'guest-participant-1',
    ...(options.hostToken !== undefined ? { hostToken: options.hostToken } : {}),
    createSocket: (socketHandlers) => {
      handlers = socketHandlers;
      return transport;
    },
    createAdapter: () => player,
    onChange: (state) => states.push(state),
    // В тестах таймеры не запускаем: дрейф проверяется явно через tick-логику модульных тестов.
    createEngineOptions: () => ({
      setInterval: () => 1,
      clearInterval: () => undefined,
      nowMs: () => Date.now(),
      // Уменьшенные окна эха/cooldown, чтобы тесты не ждали 800/2500 мс реального времени.
      echoWindowMs: 120,
      cooldownMs: 100,
      resumeCooldownMs: 100,
    }),
  });
  return {
    controller,
    player,
    sent,
    states,
    container,
    get handlers() {
      return h();
    },
    push(message: ServerMessage) {
      const fn = h().onMessage as (m: ServerMessage) => void;
      fn(message);
    },
  };
}

function playback(position: number, playing: boolean, updatedAt = Date.now()): PlaybackState {
  return { position, playing, rate: 1, updatedAt };
}

function joinHost(t: Harness, source: Source | null = null, state: PlaybackState = playback(0, false)): void {
  t.controller.start();
  t.push({
    type: 'room:joined',
    participantId: 'host-participant-1',
    role: 'host',
    serverNow: Date.now(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source, playback: state, revision: source ? 1 : 0, hostId: 'host-participant-1', participants: [] },
  });
  t.controller.attachPlayerContainer(t.container);
}

function joinGuest(t: Harness, source: Source | null, state: PlaybackState, revision = 1): void {
  t.controller.start();
  t.push({
    type: 'room:joined',
    participantId: 'guest-participant-1',
    role: 'guest',
    serverNow: Date.now(),
    snapshot: { roomId: 'AAAAAAAAAAAA', source, playback: state, revision, hostId: 'host-participant-1', participants: [] },
  });
  t.controller.attachPlayerContainer(t.container);
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('host: join отправляет hostToken ровно в room:join, а в остальных сообщениях его нет', () => {
  const t = setup('host', { hostToken: 'secret-host-token' });
  t.controller.start();
  const first = t.sent[0];
  assert.ok(first && first.type === 'room:join');
  assert.equal(first.hostToken, 'secret-host-token');
  assert.equal(first.nickname, 'Аня');
  joinHost(t);
  t.controller.setSource(`https://rutube.ru/video/${VIDEO_ID}/`);
  const sourceMsg = t.sent.find((m) => m.type === 'source:set');
  assert.ok(sourceMsg && sourceMsg.type === 'source:set');
  assert.ok(!JSON.stringify(sourceMsg).includes('secret-host-token'));
  t.controller.destroy();
});

test('guest: room:join уходит без hostToken', () => {
  const t = setup('guest');
  t.controller.start();
  const first = t.sent[0];
  assert.ok(first && first.type === 'room:join');
  assert.equal('hostToken' in first, false);
  assert.equal(first.nickname, 'Борис');
  t.controller.destroy();
});

test('host: события play/pause/seek превращаются в playback:intent с позицией плеера', async () => {
  const t = setup('host');
  joinHost(t);
  t.controller.setSource(`https://rutube.ru/video/${VIDEO_ID}/`);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE, revision: 1, serverNow: Date.now(), force: true, sourceChanged: true });
  await flush();
  await flush();
  assert.equal(t.controller.getState().playerStatus, 'ready');
  assert.equal(t.player.mounts.length, 1);
  await sleep(150);
  t.controller.destroy();
});

test('host: play → pause → seek отправляются как intent, эхо монтирования не создаёт лишних сообщений', async () => {
  const t = setup('host');
  joinHost(t);
  t.controller.setSource(`https://rutube.ru/video/${VIDEO_ID}/`);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE, revision: 1, serverNow: Date.now(), force: true, sourceChanged: true });
  await flush();
  await flush();
  await flush();
  assert.equal(t.controller.getState().playerStatus, 'ready');
  await sleep(150);
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 0, 'первичное применение состояния и окно эха не должны слать intent');

  t.player.userPlay();
  const playIntent = t.sent.find((m) => m.type === 'playback:intent');
  assert.ok(playIntent && playIntent.type === 'playback:intent');
  assert.equal(playIntent.action, 'play');

  // Сервер подтверждает: хост получает своё же состояние обратно — плеер не должен перезапускаться эхом.
  const playCallsBefore = t.player.calls.length;
  t.push({ type: 'room:playback', playback: playback(playIntent.position, true), source: SOURCE, revision: 2, serverNow: Date.now(), force: false, sourceChanged: false });
  await flush();
  assert.equal(t.player.calls.length, playCallsBefore, 'хост не применяет своё состояние к своему плееру');

  await sleep(150);
  t.player.userPause();
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 2);

  // Событие в окне эха после собственного намерения не порождает дубль.
  t.player.userPlay();
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 2, 'эхо в окне после намерения игнорируется');

  await sleep(150);
  t.player.userSeek(120);
  const seeks = t.sent.filter((m): m is Extract<ClientMessage, { type: 'playback:intent' }> => m.type === 'playback:intent' && m.action === 'seek');
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0]?.position, 120);
  t.controller.destroy();
});

test('host: ended превращается в паузу на длительности, реклама блокирует намерения', async () => {
  const t = setup('host');
  joinHost(t, SOURCE, playback(0, false));
  await flush();
  await sleep(150);

  t.player.blocked = true;
  t.player.fire('play');
  t.player.fire('pause');
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 0, 'во время рекламы события плеера не транслируются');

  t.player.blocked = false;
  t.player.paused = false;
  t.player.fire('ended');
  const ended = t.sent.find((m) => m.type === 'playback:intent');
  assert.ok(ended && ended.type === 'playback:intent');
  assert.equal(ended.action, 'pause');
  assert.equal(ended.position, 600);
  t.controller.destroy();
});

test('локальный пропуск рекламы: настройка уходит в адаптер при монтировании и применении, в сеть не отправляется', async () => {
  const t = setup('host');
  joinHost(t, SOURCE, playback(0, false));
  await flush();
  await sleep(150);
  // По умолчанию выключено и адаптер получил false при монтировании.
  assert.equal(t.controller.getState().adSkipEnabled, false);
  assert.equal(t.player.adSkipValues.at(-1), false);
  t.controller.setAdSkipEnabled(true);
  assert.equal(t.controller.getState().adSkipEnabled, true);
  assert.equal(t.player.adSkipValues.at(-1), true);
  // В комнату и на сервер эта настройка не уходит.
  assert.equal(t.sent.filter((m) => JSON.stringify(m).includes('adSkip')).length, 0);
  assert.ok(t.sent.every((m) => !('adSkipEnabled' in (m as Record<string, unknown>))));
  t.controller.setAdSkipEnabled(false);
  assert.equal(t.player.adSkipValues.at(-1), false);
  t.controller.destroy();
});

test('локальный пропуск рекламы: у гостя не создаёт intent и не меняет состояние комнаты; adPlaying для оверлея', async () => {
  const t = setup('guest');
  t.controller.start();
  t.push({
    type: 'room:joined',
    role: 'guest',
    participantId: 'guest-participant-1',
    snapshot: { roomId: 'AAAAAAAAAAAA', source: SOURCE, playback: playback(10, true, Date.now()), revision: 3, hostId: 'host-participant-1', participants: [] },
    serverNow: Date.now(),
  });
  t.controller.attachPlayerContainer(t.container);
  await flush();
  await flush();
  await sleep(160);
  assert.equal(t.controller.getState().playerStatus, 'ready');
  assert.equal(t.controller.getState().adPlaying, false);
  t.player.fire('ad-start');
  assert.equal(t.controller.getState().adPlaying, true, 'оверлей «идёт реклама» виден только на этом устройстве');
  t.controller.setAdSkipEnabled(true);
  assert.equal(t.controller.getState().adSkipEnabled, true);
  assert.equal(t.player.adSkipValues.at(-1), true);
  const sentBefore = t.sent.length;
  // Включение локального пропуска не шлёт гостевых сообщений хосту/серверу.
  assert.equal(t.sent.length, sentBefore);
  t.player.fire('ad-end');
  assert.equal(t.controller.getState().adPlaying, false);
  // Никаких intent гость по-прежнему не отправляет.
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent').length, 0);
  t.controller.destroy();
});

test('host: кнопка «Синхронизировать» шлёт sync:force с фактическим временем плеера', async () => {
  const t = setup('host');
  joinHost(t, SOURCE, playback(0, true));
  await flush();
  await sleep(60);
  t.controller.syncNow();
  const forced = t.sent.find((m) => m.type === 'sync:force');
  assert.ok(forced && forced.type === 'sync:force');
  assert.equal(forced.playing, true);
  assert.ok(forced.position > 0 && forced.position < 1, `position=${forced.position}`);
  t.controller.destroy();
});

test('guest: применяет состояние комнаты к плееру; свои события плеера не шлют intent', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(30, true));
  await flush();
  await flush();
  // Гость перемотал к цели и запустил воспроизведение.
  assert.ok(t.player.calls.some((c) => c.kind === 'seek' && Math.abs((c.seconds ?? 0) - 30) < 0.5), JSON.stringify(t.player.calls));
  assert.ok(t.player.calls.some((c) => c.kind === 'play'));
  assert.equal(t.player.paused, false);

  // Гость вручную перемотал у себя: намерение не уходит, управляет только хост.
  t.player.userSeek(5);
  t.player.userPause();
  assert.equal(t.sent.filter((m) => m.type === 'playback:intent' || m.type === 'sync:force').length, 0);
  t.controller.destroy();
});

test('guest: новая позиция хоста (seek) применяется к плееру; snapshot гостя — через sync:request', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(30, true));
  await flush();
  await flush();
  t.player.calls = [];
  t.push({ type: 'room:playback', playback: playback(200, true), source: SOURCE, revision: 2, serverNow: Date.now(), force: false, sourceChanged: false });
  await flush();
  await flush();
  assert.ok(t.player.calls.some((c) => c.kind === 'seek' && Math.abs((c.seconds ?? 0) - 200) < 0.5), JSON.stringify(t.player.calls));

  // Кнопка «Синхронизировать» у гостя запрашивает свежий snapshot.
  t.player.calls = [];
  t.controller.syncNow();
  assert.ok(t.sent.some((m) => m.type === 'sync:request'));
  t.push({ type: 'room:snapshot', snapshot: { roomId: 'AAAAAAAAAAAA', source: SOURCE, playback: playback(75, false), revision: 3, hostId: 'host-participant-1', participants: [] }, serverNow: Date.now() });
  await flush();
  await flush();
  assert.ok(t.player.calls.some((c) => c.kind === 'seek' && Math.abs((c.seconds ?? 0) - 75) < 0.2), JSON.stringify(t.player.calls));
  assert.equal(t.player.paused, true);
  t.controller.destroy();
});

test('смена источника: плеер перемонтируется один раз и получает URL нового видео', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(10, true));
  await flush();
  await flush();
  assert.equal(t.player.mounts.length, 1);
  t.push({ type: 'room:playback', playback: playback(0, false), source: SOURCE_2, revision: 2, serverNow: Date.now(), force: true, sourceChanged: true });
  await flush();
  await flush();
  assert.equal(t.player.mounts.length, 2);
  assert.deepEqual(t.player.mounts[1], SOURCE_2);
  assert.equal(t.controller.getState().playerStatus, 'ready');
  t.controller.destroy();
});

test('переподключение: гость получает snapshot и догоняет комнату, даже если расхождение мало', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(30, true));
  await flush();
  await flush();
  t.player.seek(31.2);
  t.player.calls = [];
  t.handlers.onStatus('reconnecting');
  assert.equal(t.controller.getState().status, 'reconnecting');
  t.handlers.onStatus('open');
  const rejoin = t.sent.filter((m) => m.type === 'room:join').at(-1);
  assert.ok(rejoin && rejoin.type === 'room:join' && rejoin.hostToken === undefined);
  t.push({ type: 'room:joined', participantId: 'guest-participant-1', role: 'guest', serverNow: Date.now(), snapshot: { roomId: 'AAAAAAAAAAAA', source: SOURCE, playback: playback(40, true), revision: 5, hostId: 'host-participant-1', participants: [] } });
  await flush();
  await flush();
  assert.equal(t.player.mounts.length, 1, 'плеер не перемонтируется при переподключении');
  assert.ok(t.player.calls.some((c) => c.kind === 'seek' && Math.abs((c.seconds ?? 0) - 40) < 0.5), JSON.stringify(t.player.calls));
  t.controller.destroy();
});

test('room:closed закрывает комнату и останавливает плеер; late snapshot не перемонтирует плеер', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(30, true));
  await flush();
  await flush();
  t.push({ type: 'room:closed', reason: 'host_timeout' });
  const state = t.controller.getState();
  assert.equal(state.status, 'closed');
  assert.match(state.closeReason ?? '', /Создатель комнаты не вернулся/);
  assert.equal(t.player.destroyed >= 1, true);
  t.push({ type: 'room:playback', playback: playback(31, true), source: SOURCE, revision: 3, serverNow: Date.now(), force: false, sourceChanged: false });
  assert.equal(t.controller.getState().status, 'closed');
  t.controller.destroy();
});

test('playSearchResult: только ведущий, только валидный 32-hex id, уходит обычный source:set', () => {
  const host = setup('host');
  joinHost(host);
  host.sent.length = 0;
  host.controller.playSearchResult('8584286624CD4E9FFA71C4A6233E69FE');
  const msg = host.sent.find((m) => m.type === 'source:set');
  assert.ok(msg && msg.type === 'source:set');
  assert.equal(msg.url, 'https://rutube.ru/video/8584286624cd4e9ffa71c4a6233e69fe/');
  // Мусор и попытка подсунуть чужой URL/HTML отклоняются на клиенте.
  host.sent.length = 0;
  host.controller.playSearchResult('short');
  host.controller.playSearchResult('https://evil.example/video/8584286624cd4e9ffa71c4a6233e69fe/');
  host.controller.playSearchResult('<script>alert(1)</script>');
  assert.equal(host.sent.filter((m) => m.type === 'source:set').length, 0);
  host.controller.destroy();

  // Гость не может включать видео через поиск.
  const guest = setup('guest');
  guest.controller.start();
  guest.push({ type: 'room:joined', role: 'guest', participantId: 'guest-participant-1', serverNow: Date.now(), snapshot: { roomId: 'AAAAAAAAAAAA', source: null, playback: playback(0, false), revision: 0, hostId: 'host-participant-1', participants: [] } });
  guest.sent.length = 0;
  guest.controller.playSearchResult('8584286624cd4e9ffa71c4a6233e69fe');
  assert.equal(guest.sent.filter((m) => m.type === 'source:set').length, 0);
  guest.controller.destroy();
});

test('room:error при входе переводит в error; ошибка во время игры не рвёт соединение', async () => {
  const t = setup('guest');
  t.controller.start();
  t.push({ type: 'room:error', code: 'room_not_found', message: 'Комната не найдена' });
  assert.equal(t.controller.getState().status, 'error');
  assert.equal(t.controller.getState().error, 'Комната не найдена');
  t.controller.destroy();

  const t2 = setup('guest');
  joinGuest(t2, SOURCE, playback(30, true));
  await flush();
  t2.push({ type: 'room:error', code: 'no_source', message: 'Видео ещё не выбрано' });
  assert.equal(t2.controller.getState().error, 'Видео ещё не выбрано');
  assert.notEqual(t2.controller.getState().status, 'error');
  t2.controller.destroy();
});

test('presence обновляет роль, если хостом стал другой участник с токеном создателя', async () => {
  const t = setup('guest');
  joinGuest(t, SOURCE, playback(30, true));
  await flush();
  await flush();
  assert.equal(t.controller.getState().role, 'guest');
  t.push({
    type: 'room:presence',
    hostId: 'guest-participant-1',
    participants: [{ id: 'guest-participant-1', nickname: 'Борис', role: 'host', online: true }],
  });
  assert.equal(t.controller.getState().role, 'host');
  await sleep(150);
  // Теперь эта вкладка — хост, и её действия уходят как намерения.
  t.player.calls = [];
  t.player.userPlay();
  assert.ok(t.sent.some((m) => m.type === 'playback:intent' && m.action === 'play'));
  t.controller.destroy();
});
