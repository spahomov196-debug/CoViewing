import type { PlaybackState } from './protocol';

/**
 * Чистые функции расчёта времени воспроизведения.
 * Серверное время — миллисекунды; позиция — секунды.
 */

/** Позиция в момент atServerTime по сохранённому состоянию. Никогда не отрицательная. */
export function effectivePosition(playback: PlaybackState, atServerTime: number): number {
  const elapsedMs = Math.max(0, atServerTime - playback.updatedAt);
  const position = playback.position + (playback.playing ? (elapsedMs / 1000) * playback.rate : 0);
  return Math.max(0, position);
}

export type Correction = { kind: 'none' } | { kind: 'seek'; to: number };

/**
 * Решение о коррекции для гостя.
 * target - local > 0 — локальный плеер отстаёт.
 * Rutube Embed API не умеет менять playbackRate, поэтому единственная коррекция — seek.
 */
export function decideCorrection(
  local: number,
  target: number,
  opts: { threshold: number; cooldownLeft: number },
): Correction {
  const drift = target - local;
  if (Math.abs(drift) <= opts.threshold) return { kind: 'none' };
  if (opts.cooldownLeft > 0) return { kind: 'none' };
  return { kind: 'seek', to: target };
}

/** Положительное значение — локальный плеер отстаёт от комнаты. */
export function driftSeconds(local: number | null, target: number | null): number | null {
  if (local === null || target === null) return null;
  return target - local;
}
