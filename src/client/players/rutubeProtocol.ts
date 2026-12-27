/**
 * Разбор postMessage-сообщений плеера Rutube (официальный Embed API).
 * Чистая функция без DOM: используется RutubeAdapter и тестируется в Node.
 *
 * Формат входящих сообщений: { type: 'player:...', data: {...} }.
 * Команды: player:play, player:pause, player:setCurrentTime.
 */

export type RutubeState = 'playing' | 'paused' | 'stopped' | 'buffering' | 'advert' | 'unknown';

export type RutubeEvent =
  | { kind: 'ready'; videoId: string | null }
  | { kind: 'state'; state: RutubeState }
  | { kind: 'time'; time: number }
  | { kind: 'duration'; duration: number }
  | { kind: 'ad'; state: 'play' | 'complete' }
  | { kind: 'ad-skippable' }
  | { kind: 'ad-error' }
  | { kind: 'ended' }
  | { kind: 'error'; message: string }
  | { kind: 'ignore' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Принимает уже распарсенный объект (или строку JSON с ним). */
export function classifyRutubeMessage(input: unknown): RutubeEvent {
  let payload: unknown = input;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return { kind: 'ignore' };
    }
  }
  if (!isRecord(payload) || typeof payload.type !== 'string') return { kind: 'ignore' };
  const data = isRecord(payload.data) ? payload.data : {};

  switch (payload.type) {
    case 'player:ready':
      return { kind: 'ready', videoId: typeof data.videoId === 'string' ? data.videoId : null };
    case 'player:changeState': {
      // Фактические значения state, которые присылает Rutube Embed API:
      // playing, pause (не paused!), buffering, advert, stopped, а также seeking/seeked и др.
      const state = data.state;
      if (state === 'playing') return { kind: 'state', state: 'playing' };
      if (state === 'pause' || state === 'paused') return { kind: 'state', state: 'paused' };
      if (state === 'stopped') return { kind: 'state', state: 'stopped' };
      if (state === 'buffering') return { kind: 'state', state: 'buffering' };
      if (state === 'advert') return { kind: 'state', state: 'advert' };
      return { kind: 'state', state: 'unknown' };
    }
    case 'player:currentTime': {
      const time = finiteNumber(data.time);
      return time === null ? { kind: 'ignore' } : { kind: 'time', time: Math.max(0, time) };
    }
    case 'player:durationChange': {
      const duration = finiteNumber(data.duration);
      return duration === null || duration < 0 ? { kind: 'ignore' } : { kind: 'duration', duration };
    }
    case 'player:rollState': {
      if (data.state === 'play') return { kind: 'ad', state: 'play' };
      if (data.state === 'complete') return { kind: 'ad', state: 'complete' };
      return { kind: 'ignore' };
    }
    // Недокументированное событие Rutube: приходит, когда в рекламном ролике появилась кнопка «Пропустить».
    case 'player:adSkippableStateChange':
      return { kind: 'ad-skippable' };
    case 'player:adError':
      return { kind: 'ad-error' };
    case 'player:playComplete':
      return { kind: 'ended' };
    case 'player:error':
      return { kind: 'error', message: typeof data.message === 'string' ? data.message : 'Ошибка плеера Rutube' };
    default:
      return { kind: 'ignore' };
  }
}

/** Команды, которые адаптер отправляет в iframe. */
export type RutubeCommand =
  | { type: 'player:play'; data: Record<string, never> }
  | { type: 'player:pause'; data: Record<string, never> }
  | { type: 'player:setCurrentTime'; data: { time: number } }
  // Недокументированная команда пропуска рекламного ролика; плеер принимает её только после adSkippableStateChange.
  | { type: 'player:skipAd'; data: Record<string, never> };

export function encodeRutubeCommand(type: RutubeCommand['type'], data: RutubeCommand['data']): string {
  return JSON.stringify({ type, data });
}
