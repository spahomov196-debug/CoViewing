import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerClock } from '../src/shared/clock';
import { decideCorrection, driftSeconds, effectivePosition } from '../src/shared/playback';
import { forcedPlayback, nextPlayback, resetPlayback } from '../src/server/roomReducer';
import type { PlaybackState } from '../src/shared/protocol';

const base: PlaybackState = { position: 10, playing: true, rate: 1, updatedAt: 1_000 };

test('effectivePosition: играет — позиция растёт со временем сервера', () => {
  assert.equal(effectivePosition(base, 1_000), 10);
  assert.equal(effectivePosition(base, 3_500), 12.5);
});

test('effectivePosition: пауза — позиция не меняется', () => {
  const paused: PlaybackState = { ...base, playing: false };
  assert.equal(effectivePosition(paused, 1_000), 10);
  assert.equal(effectivePosition(paused, 9_999_999), 10);
});

test('effectivePosition: время раньше updatedAt не даёт отрицательного сдвига', () => {
  assert.equal(effectivePosition(base, 500), 10);
  assert.equal(effectivePosition({ ...base, position: 0 }, 0), 0);
});

test('decideCorrection: малый дрейф — без коррекции, большой — seek к цели', () => {
  assert.deepEqual(decideCorrection(10.2, 10.0, { threshold: 0.75, cooldownLeft: 0 }), { kind: 'none' });
  assert.deepEqual(decideCorrection(10.0, 11.5, { threshold: 0.75, cooldownLeft: 0 }), { kind: 'seek', to: 11.5 });
  assert.deepEqual(decideCorrection(12.0, 10.0, { threshold: 0.75, cooldownLeft: 0 }), { kind: 'seek', to: 10.0 });
  // Ровно на границе порога коррекция не нужна.
  assert.deepEqual(decideCorrection(10.25, 11.0, { threshold: 0.75, cooldownLeft: 0 }), { kind: 'none' });
});

test('decideCorrection: во время cooldown после seek повторных перемоток нет', () => {
  assert.deepEqual(decideCorrection(0, 30, { threshold: 0.75, cooldownLeft: 1000 }), { kind: 'none' });
});

test('driftSeconds: положительный дрейф — локальный плеер отстаёт', () => {
  assert.equal(driftSeconds(9, 10), 1);
  assert.equal(driftSeconds(11, 10), -1);
  assert.equal(driftSeconds(null, 10), null);
  assert.equal(driftSeconds(10, null), null);
});

test('nextPlayback: play/pause/seek меняют состояние предсказуемо', () => {
  const now = 5_000;
  const paused = resetPlayback(now);
  assert.deepEqual(paused, { position: 0, playing: false, rate: 1, updatedAt: now });

  const playing = nextPlayback(paused, 'play', 12, now);
  assert.deepEqual(playing, { position: 12, playing: true, rate: 1, updatedAt: now });

  // seek во время воспроизведения сохраняет статус playing.
  const sought = nextPlayback(playing, 'seek', 100, now + 10);
  assert.deepEqual(sought, { position: 100, playing: true, rate: 1, updatedAt: now + 10 });

  const stopped = nextPlayback(sought, 'pause', 105, now + 20);
  assert.deepEqual(stopped, { position: 105, playing: false, rate: 1, updatedAt: now + 20 });

  // seek на паузе не запускает воспроизведение.
  const soughtPaused = nextPlayback(stopped, 'seek', 3, now + 30);
  assert.equal(soughtPaused.playing, false);
  assert.equal(soughtPaused.position, 3);
});

test('nextPlayback: отрицательная позиция зажимается в 0', () => {
  assert.equal(nextPlayback(resetPlayback(0), 'seek', -50, 1).position, 0);
});

test('forcedPlayback: синхронизация хоста задаёт точное состояние', () => {
  assert.deepEqual(forcedPlayback(42.5, true, 777), { position: 42.5, playing: true, rate: 1, updatedAt: 777 });
  assert.deepEqual(forcedPlayback(-1, false, 777), { position: 0, playing: false, rate: 1, updatedAt: 777 });
});

test('ServerClock: берёт смещение из замера с наименьшим RTT', () => {
  const clock = new ServerClock(4);
  // Сервер на 5000 мс впереди локального времени.
  const offset = 5000;
  const t0 = 1000;
  const rtt1 = 200;
  clock.addSample(t0, t0 + rtt1, t0 + rtt1 / 2 + offset); // точное смещение, но большой RTT
  assert.equal(clock.offset, offset);

  // Замер с меньшим RTT и тем же смещением вытесняет шумный.
  clock.addSample(2000, 2020, 2010 + offset);
  assert.equal(clock.offset, offset);
  assert.equal(clock.sampleCount, 2);

  // Зашумлённый замер с большим RTT не должен портить оценку.
  clock.addSample(3000, 3600, 3600 + offset);
  assert.equal(clock.offset, offset);

  // now() возвращает локальное время + смещение.
  const now = clock.now();
  assert.ok(Math.abs(now - (Date.now() + offset)) < 50, `now=${now}`);
});

test('ServerClock: nudge работает только пока нет точных замеров и сбрасывается reset', () => {
  const clock = new ServerClock();
  clock.nudge(Date.now() + 1234);
  assert.ok(clock.offset > 1000 && clock.offset < 1500);
  clock.reset();
  assert.equal(clock.offset, 0);
  assert.equal(clock.sampleCount, 0);
});
