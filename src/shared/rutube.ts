import { RUTUBE_EMBED_BASE, RUTUBE_ORIGIN } from './protocol';

/**
 * Разбор и валидация ссылки Rutube. Сервер сам извлекает ID видео и заново
 * собирает embed-URL, поэтому query-параметры и фрагменты пользовательской
 * ссылки никогда не попадают в iframe.
 */

const RUTUBE_HOSTS = new Set(['rutube.ru', 'www.rutube.ru']);
const VIDEO_ID_PATTERN = /^[0-9a-fA-F]{32}$/;
const MAX_URL_LENGTH = 2048;

export type RutubeParseResult = { ok: true; videoId: string } | { ok: false; error: string };

function reject(error: string): RutubeParseResult {
  return { ok: false, error };
}

export function parseRutubeUrl(raw: unknown): RutubeParseResult {
  if (typeof raw !== 'string') return reject('Ссылка должна быть строкой');
  const trimmed = raw.trim();
  if (trimmed.length === 0) return reject('Вставьте ссылку на видео Rutube');
  if (trimmed.length > MAX_URL_LENGTH) return reject('Слишком длинная ссылка');

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return reject('Это не похоже на ссылку');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return reject('Поддерживаются только http(s)-ссылки на rutube.ru');
  }
  if (url.username !== '' || url.password !== '') {
    return reject('Ссылка не должна содержать логин или пароль');
  }
  if (!RUTUBE_HOSTS.has(url.hostname.toLowerCase())) {
    return reject('Поддерживается только rutube.ru — другие сайты встроить нельзя');
  }
  if (url.port !== '' && url.port !== '443' && url.port !== '80') {
    return reject('Нестандартный порт в ссылке Rutube не поддерживается');
  }

  const segments = url.pathname.split('/').filter((s) => s.length > 0);
  const first = segments[0]?.toLowerCase();
  const second = segments[1];
  let candidate: string | null = null;
  if (first === 'video' && typeof second === 'string') {
    const lower = second.toLowerCase();
    if (lower !== 'private' && lower !== 'person') candidate = second;
  } else if (first === 'play' && second?.toLowerCase() === 'embed' && typeof segments[2] === 'string') {
    candidate = segments[2];
  }

  if (candidate === null || !VIDEO_ID_PATTERN.test(candidate)) {
    return reject('Не удалось найти ID видео. Подойдёт ссылка вида https://rutube.ru/video/<id>/ или https://rutube.ru/play/embed/<id>');
  }
  return { ok: true, videoId: candidate.toLowerCase() };
}

/** Единственное место, где строится URL плеера. */
export function buildRutubeEmbedUrl(videoId: string): string {
  if (!VIDEO_ID_PATTERN.test(videoId)) throw new Error('Некорректный идентификатор видео Rutube');
  return `${RUTUBE_EMBED_BASE}${videoId.toLowerCase()}`;
}

export function isRutubeOrigin(origin: string): boolean {
  return origin === RUTUBE_ORIGIN;
}
