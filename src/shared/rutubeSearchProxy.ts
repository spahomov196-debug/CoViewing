/**
 * Общий код прокси-эндпоинта GET /api/rutube/search для Node-сервера и Worker:
 * валидация запроса, поход в публичный поиск Rutube, нормализация и таймаут.
 * Никаких пользовательских URL наружу не уходит — только query/page/pageSize.
 */
import { buildRutubeSearchUrl, normalizeRutubeSearchResponse, parseSearchParams, type SearchResponse } from './search';

export type SearchProxyResult =
  | { ok: true; status: 200; body: SearchResponse; cacheSeconds: number }
  | { ok: false; status: 400 | 405 | 502 | 504; error: string };

const RUTUBE_TIMEOUT_MS = 8000;
const RUTUBE_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36',
  Accept: 'application/json',
  Referer: 'https://rutube.ru/',
};

/** Сколько секунд разрешено кэшировать ответ на каждый запрос (CDN/браузер). */
export const SEARCH_CACHE_SECONDS = 60;

export async function proxyRutubeSearch(
  params: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchProxyResult> {
  const parsed = parseSearchParams({
    query: params.get('query') ?? params.get('q') ?? '',
    page: params.get('page') ?? undefined,
    pageSize: params.get('pageSize') ?? undefined,
  });
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const { query, page, pageSize } = parsed.value;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RUTUBE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(buildRutubeSearchUrl(query, page, pageSize), {
      headers: RUTUBE_HEADERS,
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, status: 502, error: `Поиск Rutube ответил ${response.status}` };
    }
    const payload: unknown = await response.json();
    return { ok: true, status: 200, body: normalizeRutubeSearchResponse(payload), cacheSeconds: SEARCH_CACHE_SECONDS };
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    return aborted
      ? { ok: false, status: 504, error: 'Поиск Rutube не ответил вовремя' }
      : { ok: false, status: 502, error: 'Не удалось выполнить поиск Rutube' };
  } finally {
    clearTimeout(timer);
  }
}
