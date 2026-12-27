import { decideCorrection, driftSeconds, effectivePosition } from '../../shared/playback';
import type { PlaybackState } from '../../shared/protocol';

/** Минимум, который SyncEngine требует от плеера. */
export type SyncablePlayer = {
  play(): Promise<void> | void;
  pause(): Promise<void> | void;
  seek(seconds: number): Promise<void> | void;
  getTime(): number | null;
  isPaused(): boolean | null;
  isBlocked?(): boolean;
};

export type Clock = { now(): number };

export type SyncEngineOptions = {
  /** Допустимое расхождение с комнатой, секунды. Больше — жёсткий seek. */
  driftThresholdSec?: number;
  /** Период проверки дрейфа, мс. */
  tickMs?: number;
  /** Пауза после seek, прежде чем снова корректировать дрейф, мс. */
  cooldownMs?: number;
  /** Сколько не реагировать на собственные события плеера после команд, мс. */
  echoWindowMs?: number;
  /** При паузе допустимое расхождение, при котором seek не нужен, секунды. */
  pauseEpsilonSec?: number;
  /** Как часто повторять play(), если комната играет, а плеер стоит, мс. */
  resumeCooldownMs?: number;
  nowMs?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  onCommandError?: (error: unknown) => void;
};

export type SyncSnapshot = {
  target: number | null;
  local: number | null;
  drift: number | null;
  blocked: boolean;
};

const DEFAULTS = {
  driftThresholdSec: 0.75,
  tickMs: 1000,
  cooldownMs: 2500,
  echoWindowMs: 800,
  pauseEpsilonSec: 0.25,
  resumeCooldownMs: 3000,
};

/**
 * Держит локальный плеер в соответствии с состоянием комнаты.
 *
 * Обязанности:
 *  - применить присланное состояние (play/pause/seek с учётом дрейфа);
 *  - периодически проверять дрейф и корректировать его seek'ом (Rutube не умеет playbackRate);
 *  - игнорировать собственные события плеера, пока применяются команды сервера.
 *
 * Не знает о WebSocket: состояние ему передаёт RoomController.
 */
export class SyncEngine {
  private readonly player: SyncablePlayer;
  private readonly clock: Clock;
  private readonly driftThresholdSec: number;
  private readonly tickMs: number;
  private readonly cooldownMs: number;
  private readonly echoWindowMs: number;
  private readonly pauseEpsilonSec: number;
  private readonly resumeCooldownMs: number;
  private readonly nowMs: () => number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly onCommandError?: (error: unknown) => void;

  private state: PlaybackState | null = null;
  private pendingForce = false;
  private echoUntil = 0;
  private lastSeekAt = -Infinity;
  private lastResumeAt = -Infinity;
  private applyingCount = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: unknown = null;

  constructor(player: SyncablePlayer, clock: Clock, options: SyncEngineOptions = {}) {
    this.player = player;
    this.clock = clock;
    this.driftThresholdSec = options.driftThresholdSec ?? DEFAULTS.driftThresholdSec;
    this.tickMs = options.tickMs ?? DEFAULTS.tickMs;
    this.cooldownMs = options.cooldownMs ?? DEFAULTS.cooldownMs;
    this.echoWindowMs = options.echoWindowMs ?? DEFAULTS.echoWindowMs;
    this.pauseEpsilonSec = options.pauseEpsilonSec ?? DEFAULTS.pauseEpsilonSec;
    this.resumeCooldownMs = options.resumeCooldownMs ?? DEFAULTS.resumeCooldownMs;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.setIntervalFn = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
    this.onCommandError = options.onCommandError;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = this.setIntervalFn(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer !== null) this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  /** Пометить начало собственных команд: события плеера в ближайшем окне — эхо, не намерения пользователя. */
  beginEcho(): void {
    this.echoUntil = this.nowMs() + this.echoWindowMs;
  }

  isEchoing(): boolean {
    return this.nowMs() < this.echoUntil;
  }

  isApplying(): boolean {
    return this.applyingCount > 0;
  }

  getState(): PlaybackState | null {
    return this.state ? { ...this.state } : null;
  }

  /** Обновляет зеркало состояния без команд плееру (хост после собственных намерений). */
  setRemoteState(playback: PlaybackState): void {
    this.state = { ...playback };
    this.pendingForce = false;
  }

  /** Сбрасывает cooldown-таймеры, чтобы коррекция после действия хоста не ждала их истечения. */
  resetCooldowns(): void {
    this.lastSeekAt = -Infinity;
    this.lastResumeAt = -Infinity;
  }

  /**
   * Применить состояние комнаты. force — принудительно (кнопка «Синхронизировать»,
   * смена источника, первичный вход), даже если расхождение меньше порога.
   */
  applyRemote(playback: PlaybackState, options: { force?: boolean } = {}): Promise<void> {
    this.state = { ...playback };
    if (options.force) this.pendingForce = true;
    return this.enqueue(async () => {
      const force = this.pendingForce;
      this.pendingForce = false;
      await this.applyCurrent(force);
    });
  }

  /** Диагностика для UI и тестов. */
  snapshot(): SyncSnapshot {
    const state = this.state;
    const target = state ? effectivePosition(state, this.clock.now()) : null;
    const local = this.player.getTime();
    return {
      target,
      local,
      drift: driftSeconds(local, target),
      blocked: this.player.isBlocked?.() === true,
    };
  }

  /** Один шаг коррекции дрейфа. Публичный, чтобы тесты и тик использовали одну логику. */
  tick(now: number = this.nowMs()): void {
    const state = this.state;
    if (!state) return;
    if (this.applyingCount > 0 || this.isEchoing()) return;
    if (this.player.isBlocked?.() === true) return;

    const local = this.player.getTime();
    if (local === null) return;

    if (!state.playing) {
      // Комната на паузе, а плеер гостя играет (например, после его собственного рекламного блока
      // Rutube сам продолжил воспроизведение с другой точки). Возвращаем плеер на паузу в целевую точку.
      if (this.player.isPaused() === false && now - this.lastResumeAt >= this.resumeCooldownMs) {
        this.lastResumeAt = now;
        this.beginEcho();
        const target = effectivePosition(state, this.clock.now());
        this.fire(async () => {
          await this.player.pause();
          const after = this.player.getTime();
          if (after === null || Math.abs(target - after) > this.pauseEpsilonSec) await this.player.seek(target);
        });
      }
      return;
    }

    if (this.player.isPaused() === true) {
      // Комната играет, а плеер стоит: автозапуск не сработал, буфер или плеер сам встал на паузу.
      if (now - this.lastResumeAt >= this.resumeCooldownMs) {
        this.lastResumeAt = now;
        this.beginEcho();
        this.fire(() => this.player.play());
      }
    }

    const target = effectivePosition(state, this.clock.now());
    const cooldownLeft = this.cooldownMs - (now - this.lastSeekAt);
    const correction = decideCorrection(local, target, { threshold: this.driftThresholdSec, cooldownLeft });
    if (correction.kind === 'seek') {
      this.lastSeekAt = now;
      this.beginEcho();
      const to = correction.to;
      this.fire(() => this.player.seek(to));
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task, task).catch((error) => {
      this.reportError(error);
    });
    return this.queue;
  }

  private async applyCurrent(force: boolean): Promise<void> {
    const state = this.state;
    if (!state) return;
    const player = this.player;
    this.applyingCount += 1;
    this.beginEcho();
    try {
      const target = effectivePosition(state, this.clock.now());
      const local = player.getTime();

      if (!state.playing) {
        if (player.isPaused() === false) await player.pause();
        if (local === null || force || Math.abs(target - local) > this.pauseEpsilonSec) {
          await player.seek(target);
          this.lastSeekAt = this.nowMs();
        }
      } else {
        const needSeek = local === null || force || Math.abs(target - local) > this.driftThresholdSec;
        if (needSeek) {
          await player.seek(target);
        }
        if (player.isPaused() !== false) {
          await player.play();
        }
        this.lastSeekAt = this.nowMs();
        this.lastResumeAt = this.nowMs();
      }
    } catch (error) {
      this.reportError(error);
    } finally {
      this.applyingCount -= 1;
      this.beginEcho();
    }
  }

  /** Выполняет команду плеера, не давая исключению уронить очередь или таймер. */
  private fire(command: () => Promise<void> | void): void {
    try {
      const result = command();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((error) => this.reportError(error));
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    if (this.onCommandError) this.onCommandError(error);
    else console.error('[SyncEngine] command error', error);
  }
}
