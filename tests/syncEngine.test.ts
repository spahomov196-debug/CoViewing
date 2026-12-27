import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncEngine, type SyncablePlayer } from '../src/client/room/SyncEngine';
import type { PlaybackState } from '../src/shared/protocol';

/** Фейковый плеер: управляет временем по локальным часам стенда. */
class FakePlayer implements SyncablePlayer {
  time: number | null = 0;
  paused: boolean | null = true;
  duration: number | null = 600;
  rate = 1;
  blocked = false;
  /** Если true, время стоящего плеера не идёт само (буферизация/зависание). */
  stalled = false;
  calls: string[] = [];
  private readonly now: () => number;
  private lastStamp: number;

  constructor(clock: { now(): number }) {
    this.now = () => clock.now();
    this.lastStamp = this.now();
  }

  private syncTime(): void {
    const now = this.now();
    if (this.time !== null && this.paused === false && !this.stalled) this.time += ((now - this.lastStamp) / 1000) * this.rate;
    this.lastStamp = now;
  }

  /** Принудительно ставит время плеера на момент wall (для имитации застрявшего плеера). */
  pin(time: number): void {
    this.time = time;
    this.lastStamp = this.now();
  }

  play(): void {
    this.calls.push('play');
    this.syncTime();
    this.paused = false;
  }
  pause(): void {
    this.calls.push('pause');
    this.syncTime();
    this.paused = true;
  }
  seek(seconds: number): void {
    this.calls.push(`seek:${seconds}`);
    this.time = seconds;
    this.lastStamp = this.now();
  }
  getTime(): number | null {
    this.syncTime();
    return this.time;
  }
  isPaused(): boolean | null {
    return this.paused;
  }
  isBlocked(): boolean {
    return this.blocked;
  }
}

function setup() {
  // Локальные часы стенда (не серверные): SyncEngine получает серверное время через clock.now().
  let wall = 1_000_000;
  const standClock = { now: () => wall };
  const player = new FakePlayer(standClock);
  const serverOffset = 0;
  const serverClock = { now: () => wall + serverOffset };
  const errors: unknown[] = [];
  let intervalFn: (() => void) | null = null;
  const engine = new SyncEngine(player, serverClock, {
    nowMs: () => wall,
    setInterval: (fn) => {
      intervalFn = fn;
      return 1;
    },
    clearInterval: () => {
      intervalFn = null;
    },
    onCommandError: (e) => errors.push(e),
  });
  return {
    engine,
    player,
    errors,
    get interval() {
      return intervalFn;
    },
    advance(ms: number) {
      wall += ms;
    },
    state(position: number, playing: boolean, updatedAt = wall): PlaybackState {
      return { position, playing, rate: 1, updatedAt };
    },
  };
}

test('applyRemote(play): гость перематывается к цели и запускает плеер', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  assert.deepEqual(t.player.calls, ['seek:40', 'play']);
  assert.equal(t.player.paused, false);
  assert.equal(t.engine.snapshot().target, 40);
  t.advance(1000);
  assert.ok(Math.abs((t.engine.snapshot().target ?? 0) - 41) < 1e-6);
});

test('applyRemote(pause): гость останавливается на позиции комнаты', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  t.advance(3000);
  // Пауза хоста на 43-й секунде, серверное время — текущее.
  await t.engine.applyRemote(t.state(43, false));
  assert.equal(t.player.paused, true);
  assert.ok(Math.abs((t.player.time ?? 0) - 43) < 1e-6);
  t.advance(10_000);
  assert.ok(Math.abs((t.player.time ?? 0) - 43) < 1e-6, 'на паузе время не движется');
});

test('tick: комната на паузе, а плеер гостя сам заиграл после рекламы — возврат на паузу в целевую точку', async () => {
  const t = setup();
  // Комната на паузе в точке 43, плеер гостя уже применён и стоит там же.
  await t.engine.applyRemote(t.state(43, false));
  assert.equal(t.player.paused, true);
  // Имитация: собственный рекламный блок Rutube закончился, плеер сам запустил контент с 0
  // и успел уйти на 4 секунды — так было в живом E2E (цель 0:23, плеер гостя 0:27).
  t.player.stalled = true;
  t.player.paused = false;
  t.player.calls = [];
  t.advance(6000); // cooldown на seek после applyRemote истёк
  t.player.pin(47);
  t.engine.tick();
  // Команда pause → seek асинхронная (выполняется через fire), даём ей завершиться.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(t.player.calls, ['pause', 'seek:43']);
  assert.equal(t.player.paused, true);
  assert.equal(t.player.time, 43);

  // Повторный tick в пределах resumeCooldown не дёргает плеер.
  t.player.paused = false;
  t.player.pin(43.5);
  t.player.calls = [];
  t.advance(500);
  t.engine.tick();
  assert.deepEqual(t.player.calls, [], 'повторный возврат к паузе не чаще resumeCooldown');
});

test('applyRemote(seek при playing): перемотка и сохранение воспроизведения', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  t.advance(2000);
  t.player.calls = [];
  await t.engine.applyRemote(t.state(150, true));
  assert.deepEqual(t.player.calls, ['seek:150']);
  assert.equal(t.player.paused, false);
  assert.ok(Math.abs((t.player.time ?? 0) - 150) < 1e-6);
});

test('applyRemote(малый дрейф): повторный seek не нужен, если плеер уже в цели', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  t.player.calls = [];
  // Хост лишь подтвердил play в той же точке: локальный плеер уже играет синхронно.
  await t.engine.applyRemote(t.state(40, true));
  assert.deepEqual(t.player.calls, []);
});

test('дрейф отставшего гостя: tick делает seek к цели с учётом прошедшего времени', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(10, true));
  // Плеер застрял на 11 секундах, а комната продолжает идти.
  t.player.stalled = true;
  t.player.calls = [];
  t.advance(5000); // комната: 10 + 5 = 15
  t.player.pin(11);
  t.engine.tick();
  assert.deepEqual(t.player.calls, ['seek:15']);
});

test('дрейф в пределах порога: tick не трогает плеер', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(10, true));
  t.player.stalled = true;
  t.player.calls = [];
  t.advance(1000); // комната на 11.0
  t.player.pin(10.7); // отставание 0.3 < 0.75
  t.engine.tick();
  assert.deepEqual(t.player.calls, []);
});

test('cooldown: после seek повторный tick не перематывает плеер, пока тот не догнал', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(10, true));
  t.player.stalled = true;
  t.player.calls = [];
  // Cooldown отсчитывается и от seek, сделанного при applyRemote (0.75 с < 2.5 с).
  t.advance(3000); // комната на 13.0
  t.player.pin(3); // сильно отстал
  t.engine.tick();
  assert.deepEqual(t.player.calls, ['seek:13']);

  t.player.pin(4); // всё ещё далеко от цели
  t.player.calls = [];
  t.advance(200); // 0.2 с < cooldown 2.5 с
  t.engine.tick();
  assert.deepEqual(t.player.calls, [], 'во время cooldown повторных seek нет');

  t.advance(3000); // прошло 3.2 с > cooldown, комната на 16.2
  t.player.pin(8);
  t.engine.tick();
  assert.equal(t.player.calls.length, 1, 'после cooldown коррекция возобновляется');
  assert.equal(t.player.calls[0], `seek:${(10 + 6.2).toFixed(1)}`);
});

test('на паузе tick не вмешивается и не запускает плеер', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, false));
  t.player.calls = [];
  t.advance(10_000);
  t.engine.tick();
  assert.deepEqual(t.player.calls, []);
});

test('если комната играет, а плеер на паузе — tick повторяет play с cooldown', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  t.player.stalled = true;
  t.player.paused = true;
  t.player.calls = [];
  // resumeCooldown отсчитывается от момента применения состояния.
  t.advance(3000);
  t.player.pin(43);
  t.engine.tick();
  assert.deepEqual(t.player.calls, ['play']);
  t.player.paused = true;
  t.player.calls = [];
  t.advance(500);
  t.player.pin(43.5);
  t.engine.tick();
  assert.deepEqual(t.player.calls, [], 'повторный play не чаще resumeCooldown');
  t.advance(3000);
  t.player.pin(47);
  t.engine.tick();
  assert.deepEqual(t.player.calls, ['play']);
});

test('реклама у гостя: пока плеер заблокирован, движок не шлёт seek/play', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  t.player.blocked = true;
  t.player.paused = true;
  t.player.calls = [];
  t.advance(5000);
  t.engine.tick();
  assert.deepEqual(t.player.calls, []);
  assert.equal(t.engine.snapshot().blocked, true);
});

test('защита от эха: свои события плеера не считаются намерениями пользователя', async () => {
  const t = setup();
  await t.engine.applyRemote(t.state(40, true));
  assert.equal(t.engine.isEchoing(), true, 'сразу после применения команд окно эха активно');
  t.advance(900);
  assert.equal(t.engine.isEchoing(), false);
  t.engine.beginEcho();
  assert.equal(t.engine.isEchoing(), true);
  t.advance(100);
  assert.equal(t.engine.isEchoing(), true);
  t.advance(800);
  assert.equal(t.engine.isEchoing(), false);
});

test('во время применения команд tick не вмешивается', async () => {
  const t = setup();
  // Плеер, чей seek «висит» до ручного разрешения.
  let releaseSeek: (() => void) | undefined;
  const originalSeek = t.player.seek.bind(t.player);
  t.player.seek = (seconds: number) => {
    t.player.calls.push(`seek:${seconds}`);
    return new Promise<void>((resolve) => {
      releaseSeek = () => {
        originalSeek(seconds);
        resolve();
      };
    });
  };
  const pending = t.engine.applyRemote(t.state(40, true));
  await Promise.resolve();
  assert.equal(t.engine.isApplying(), true);
  t.advance(5000);
  t.player.calls = [];
  t.engine.tick();
  assert.deepEqual(t.player.calls, []);
  releaseSeek?.();
  await pending;
  assert.equal(t.engine.isApplying(), false);
});

test('ошибки плеера не ломают очередь и попадают в onCommandError', async () => {
  const t = setup();
  const original = t.player.play.bind(t.player);
  let fail = true;
  t.player.play = () => {
    if (fail) {
      fail = false;
      throw new Error('autoplay blocked');
    }
    original();
  };
  await t.engine.applyRemote(t.state(40, true));
  assert.equal(t.errors.length, 1);
  await t.engine.applyRemote(t.state(50, true));
  assert.equal(t.errors.length, 1);
  assert.equal(t.player.paused, false);
});

test('start/stop управляют таймером; применяется последнее состояние', async () => {
  const t = setup();
  t.engine.start();
  assert.ok(t.interval);
  await t.engine.applyRemote(t.state(10, true));
  t.player.stalled = true;
  t.player.calls = [];
  t.advance(3000); // цель 13
  t.player.pin(2);
  t.engine.tick();
  assert.deepEqual(t.player.calls, ['seek:13']);
  t.engine.stop();
  assert.equal(t.interval, null);
});

test('несколько applyRemote подряд применяются по порядку', async () => {
  const t = setup();
  const p1 = t.engine.applyRemote(t.state(10, true));
  const p2 = t.engine.applyRemote(t.state(20, false));
  const p3 = t.engine.applyRemote(t.state(30, true));
  await Promise.all([p1, p2, p3]);
  assert.equal(t.player.paused, false);
  assert.ok(Math.abs((t.player.time ?? 0) - 30) < 1e-6);
});
