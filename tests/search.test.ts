import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRutubeSearchUrl,
  formatDuration,
  normalizeRutubeSearchResponse,
  normalizeSearchQuery,
  parseSearchParams,
  safeThumbnailUrl,
  searchItemEmbedUrl,
  SEARCH_MIN_QUERY_LENGTH,
} from '../src/shared/search';
import { proxyRutubeSearch } from '../src/shared/rutubeSearchProxy';

const ID = '8584286624cd4e9ffa71c4a6233e69fe';
const THUMB = 'https://pic.rtbcdn.ru/video/2026-05-24/10/fa/10faa8b32a28ad80d460a2416c8b1cd2.jpg';

test('normalizeSearchQuery: схлопывает пробелы, убирает управляющие символы, режет длину и отбрасывает мелочь', () => {
  assert.equal(normalizeSearchQuery('  матрица   \n 1999 '), 'матрица 1999');
  assert.equal(normalizeSearchQuery('a'), null, 'один символ — слишком коротко');
  assert.equal(normalizeSearchQuery('ма'), null, 'два символа — тоже слишком коротко');
  assert.equal(normalizeSearchQuery('  ма  '), null, 'пробелы не считаются за символы');
  assert.equal(normalizeSearchQuery('мат'), 'мат', 'три символа — минимум для поиска');
  assert.equal(SEARCH_MIN_QUERY_LENGTH, 3);
  assert.equal(normalizeSearchQuery('   '), null);
  assert.equal(normalizeSearchQuery(42), null);
  assert.equal(normalizeSearchQuery('x'.repeat(200))?.length, 80);
});

test('parseSearchParams: значения по умолчанию, границы страницы и размера', () => {
  const ok = parseSearchParams({ query: 'матрица' });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.value, { query: 'матрица', page: 1, pageSize: 12 });
  assert.equal(parseSearchParams({ query: 'матрица', page: '2', pageSize: '24' }).ok, true);
  for (const bad of [{ query: '' }, { query: 'ok', page: '0' }, { query: 'ok', page: '1.5' }, { query: 'ok', page: '99' }, { query: 'ok', pageSize: '0' }, { query: 'ok', pageSize: '100' }, { query: 'ok', pageSize: 'abc' }]) {
    assert.equal(parseSearchParams(bad).ok, false, JSON.stringify(bad));
  }
});

test('buildRutubeSearchUrl: только query/page/limit, без пользовательских URL', () => {
  const u = new URL(buildRutubeSearchUrl('матрица 1999 & test', 2, 12));
  assert.equal(u.origin + u.pathname, 'https://rutube.ru/api/search/video/');
  assert.deepEqual([...u.searchParams.keys()].sort(), ['limit', 'page', 'query']);
  assert.equal(u.searchParams.get('query'), 'матрица 1999 & test');
  assert.equal(u.searchParams.get('page'), '2');
  assert.equal(u.searchParams.get('limit'), '12');
});

test('safeThumbnailUrl: только https и домены rtbcdn.ru', () => {
  assert.equal(safeThumbnailUrl(THUMB), THUMB);
  assert.equal(safeThumbnailUrl('https://x.pic.rtbcdn.ru/a.jpg'), 'https://x.pic.rtbcdn.ru/a.jpg');
  assert.equal(safeThumbnailUrl('http://pic.rtbcdn.ru/a.jpg'), null, 'http запрещён');
  assert.equal(safeThumbnailUrl('https://pic.rtbcdn.ru.evil.example/a.jpg'), null);
  assert.equal(safeThumbnailUrl('https://evil.example/pic.rtbcdn.ru/a.jpg'), null);
  assert.equal(safeThumbnailUrl('javascript:alert(1)'), null);
  assert.equal(safeThumbnailUrl(null), null);
});

test('normalizeRutubeSearchResponse: берёт id/title/author/thumbnail/duration и отфильтровывает опасное', () => {
  const payload = {
    current_page: 2,
    has_next: true,
    results: [
      { id: ID, title: '  Документальный   фильм  ', author: { name: 'Канал Автора' }, thumbnail_url: THUMB, duration: 6288 },
      { id: ID, title: 'дубль того же видео', author: { name: 'X' }, thumbnail_url: THUMB },
      { id: 'short-id', title: 'Плохой id', author: { name: 'X' } },
      { id: 'a'.repeat(32), title: 'Скрытое', is_hidden: true, author: { name: 'X' } },
      { id: 'b'.repeat(32), title: 'Удалённое', is_deleted: true, author: { name: 'X' } },
      { id: 'c'.repeat(32), title: 'Запертое', is_locked: true, author: { name: 'X' } },
      { id: 'd'.repeat(32), title: '18+', is_adult: true, author: { name: 'X' } },
      { id: 'e'.repeat(32), title: '   ', author: { name: 'X' } },
      { id: 'f'.repeat(32), title: 'Без канала и обложки', author: null, thumbnail_url: 'http://pic.rtbcdn.ru/x.jpg', duration: 'bad' },
    ],
  };
  const res = normalizeRutubeSearchResponse(payload);
  assert.equal(res.page, 2);
  assert.equal(res.hasNext, true);
  assert.equal(res.items.length, 2, 'дубль, плохой id, скрытые/запертые/18+ и пустые названия отброшены');
  assert.deepEqual(res.items[0], { videoId: ID, title: 'Документальный фильм', author: 'Канал Автора', thumbnailUrl: THUMB, durationSec: 6288 });
  assert.deepEqual(res.items[1], { videoId: 'f'.repeat(32), title: 'Без канала и обложки', author: 'Rutube', thumbnailUrl: null, durationSec: null });
});

test('normalizeRutubeSearchResponse: мусор вместо ответа не роняет, а даёт пустой список', () => {
  for (const bad of [null, 42, 'x', {}, { results: 'oops' }, { results: [null, 1, 'a'] }]) {
    const res = normalizeRutubeSearchResponse(bad);
    assert.deepEqual(res.items, []);
    assert.equal(res.hasNext, false);
  }
});

test('formatDuration и embed-ссылка карточки', () => {
  assert.equal(formatDuration(6288), '1:44:48');
  assert.equal(formatDuration(245), '4:05');
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(null), '');
  assert.equal(searchItemEmbedUrl({ videoId: ID }), `https://rutube.ru/play/embed/${ID}`);
  assert.throws(() => searchItemEmbedUrl({ videoId: 'bad' }));
});

test('proxyRutubeSearch: 400 на короткий запрос, 200 с нормализованным телом, 502/504 на сбои Rutube', async () => {
  const bad = await proxyRutubeSearch(new URLSearchParams({ query: 'ма' }), async () => { throw new Error('fetch не должен вызываться'); });
  assert.deepEqual(bad, { ok: false, status: 400, error: 'Введите хотя бы 3 символа для поиска' });

  let requested = '';
  const good = await proxyRutubeSearch(new URLSearchParams({ query: 'кот', page: '2', pageSize: '5' }), async (input) => {
    requested = String(input);
    return new Response(JSON.stringify({ current_page: 2, has_next: false, results: [{ id: ID, title: 'Кот', author: { name: 'Канал' }, thumbnail_url: THUMB, duration: 10 }] }), { status: 200 });
  });
  assert.ok(good.ok && good.status === 200);
  assert.match(requested, /^https:\/\/rutube\.ru\/api\/search\/video\/\?/);
  assert.equal(new URL(requested).searchParams.get('page'), '2');
  if (good.ok) assert.deepEqual(good.body.items.map((i) => [i.videoId, i.title, i.author]), [[ID, 'Кот', 'Канал']]);

  const upstream500 = await proxyRutubeSearch(new URLSearchParams({ query: 'кот' }), async () => new Response('no', { status: 500 }));
  assert.deepEqual(upstream500, { ok: false, status: 502, error: 'Поиск Rutube ответил 500' });

  const network = await proxyRutubeSearch(new URLSearchParams({ query: 'кот' }), async () => { throw new TypeError('network down'); });
  assert.equal(network.ok, false);
  if (!network.ok) assert.equal(network.status, 502);

  const aborted = await proxyRutubeSearch(new URLSearchParams({ query: 'кот' }), async () => { throw new DOMException('aborted', 'AbortError'); });
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.status, 504);
});
