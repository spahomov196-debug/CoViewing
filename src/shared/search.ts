/**
 * Поиск видео Rutube: общий контракт бэкенда (Node и Worker) и клиента.
 *
 * Embed API не умеет искать, поэтому проксируем браузерные запросы к публичному
 * поиску rutube.ru/api/search/video — он не отдаёт CORS-заголовков, поэтому запрос
 * делает только наш сервер. Пользовательские строки не попадают в чужие URL:
 * id, ссылка на обложку и embed-адрес пересобираются из проверенных полей.
 */

import { buildRutubeEmbedUrl } from './rutube';

export const SEARCH_QUERY_MAX = 80;
export const SEARCH_PAGE_SIZE_DEFAULT = 12;
export const SEARCH_PAGE_SIZE_MAX = 24;
export const SEARCH_PAGE_MAX = 20;
/** За сколько секунд истекает кэш результатов, если не передан Cache-Control. */
export const SEARCH_MIN_QUERY_LENGTH = 3;

const RUTUBE_SEARCH_ENDPOINT = 'https://rutube.ru/api/search/video/';
const VIDEO_ID_PATTERN = /^[0-9a-fA-F]{32}$/;

export type SearchVideo = {
  videoId: string;
  /** Полное название видео, как его отдаёт Rutube (только текст, никакого HTML). */
  title: string;
  /** Название канала. */
  author: string;
  /** Только https-обложка с известных доменов Rutube; иначе null. */
  thumbnailUrl: string | null;
  /** Длительность в секундах, если известна. */
  durationSec: number | null;
};

export type SearchResponse = {
  items: SearchVideo[];
  page: number;
  pageSize: number;
  hasNext: boolean;
};

export type SearchQuery = { query: string; page: number; pageSize: number };

export type SearchParseResult = { ok: true; value: SearchQuery } | { ok: false; error: string };

/** Извлекает и нормализует поисковую фразу: схлопывает пробелы, убирает управляющие символы. */
export function normalizeSearchQuery(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < SEARCH_MIN_QUERY_LENGTH) return null;
  if (cleaned.length > SEARCH_QUERY_MAX) return cleaned.slice(0, SEARCH_QUERY_MAX);
  return cleaned;
}

export function parseSearchParams(raw: { query?: unknown; page?: unknown; pageSize?: unknown }): SearchParseResult {
  const query = normalizeSearchQuery(raw.query ?? '');
  if (query === null) return { ok: false, error: `Введите хотя бы ${SEARCH_MIN_QUERY_LENGTH} символа для поиска` };
  const page = raw.page === undefined || raw.page === '' ? 1 : Number(raw.page);
  if (!Number.isInteger(page) || page < 1 || page > SEARCH_PAGE_MAX) return { ok: false, error: 'Некорректная страница результатов' };
  const pageSize = raw.pageSize === undefined || raw.pageSize === '' ? SEARCH_PAGE_SIZE_DEFAULT : Number(raw.pageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > SEARCH_PAGE_SIZE_MAX) return { ok: false, error: 'Некорректный размер страницы' };
  return { ok: true, value: { query, page, pageSize } };
}

/** URL запроса к публичному поиску Rutube (используется только сервером). */
export function buildRutubeSearchUrl(query: string, page: number, pageSize: number): string {
  const url = new URL(RUTUBE_SEARCH_ENDPOINT);
  url.searchParams.set('query', query);
  url.searchParams.set('page', String(page));
  url.searchParams.set('limit', String(pageSize));
  return url.toString();
}

/** Обложки Rutube живут на pic.rtbcdn.ru; допускаем только https и эти домены. */
export function safeThumbnailUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'pic.rtbcdn.ru' && !host.endsWith('.rtbcdn.ru')) return null;
  return url.toString();
}

function textField(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function finiteSeconds(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(Math.floor(n), 7 * 24 * 60 * 60);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * Превращает ответ rutube.ru/api/search/video в наш контракт.
 * Отбрасывает всё, что нельзя безопасно встроить: не-32-hex id, скрытые/удалённые/запертые/18+ видео.
 */
export function normalizeRutubeSearchResponse(payload: unknown): SearchResponse {
  const root = asRecord(payload);
  const rawItems = Array.isArray(root?.results) ? (root?.results as unknown[]) : [];
  const items: SearchVideo[] = [];
  const seen = new Set<string>();

  for (const raw of rawItems) {
    const item = asRecord(raw);
    if (!item) continue;
    if (item.is_hidden === true || item.is_deleted === true || item.is_locked === true || item.is_adult === true) continue;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!VIDEO_ID_PATTERN.test(id)) continue;
    const videoId = id.toLowerCase();
    if (seen.has(videoId)) continue;
    const title = textField(item.title, 300);
    if (title.length === 0) continue;
    const author = textField(asRecord(item.author)?.name, 120) || 'Rutube';
    seen.add(videoId);
    items.push({
      videoId,
      title,
      author,
      thumbnailUrl: safeThumbnailUrl(item.thumbnail_url),
      durationSec: finiteSeconds(item.duration),
    });
  }

  const page = Number.isFinite(Number(root?.current_page)) && Number(root?.current_page) >= 1 ? Number(root?.current_page) : 1;
  return { items, page, pageSize: items.length, hasNext: root?.has_next === true };
}

/** Ссылка на embed-плеер для выбранной карточки поиска (та же, что и для вставленной ссылки). */
export function searchItemEmbedUrl(item: Pick<SearchVideo, 'videoId'>): string {
  return buildRutubeEmbedUrl(item.videoId);
}

/** Человеческий формат длительности: 1:02:03 или 4:05. */
export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
