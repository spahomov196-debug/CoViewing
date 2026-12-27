import type { PlaybackAction, PlaybackState } from '../shared/protocol';

/**
 * Чистые переходы состояния воспроизведения.
 * Сервер — единственный источник истины: клиенты только присылают намерения,
 * редьюсер превращает их в новое состояние с меткой серверного времени.
 */

export function resetPlayback(now: number): PlaybackState {
  return { position: 0, playing: false, rate: 1, updatedAt: now };
}

export function forcedPlayback(position: number, playing: boolean, now: number): PlaybackState {
  return { position: Math.max(0, position), playing, rate: 1, updatedAt: now };
}

/**
 * play  — начать с указанной позиции;
 * pause — остановиться на указанной позиции;
 * seek  — перейти на позицию, сохранив текущий статус playing.
 */
export function nextPlayback(current: PlaybackState, action: PlaybackAction, position: number, now: number): PlaybackState {
  const pos = Math.max(0, position);
  switch (action) {
    case 'play':
      return { position: pos, playing: true, rate: 1, updatedAt: now };
    case 'pause':
      return { position: pos, playing: false, rate: 1, updatedAt: now };
    case 'seek':
      return { position: pos, playing: current.playing, rate: 1, updatedAt: now };
  }
}
