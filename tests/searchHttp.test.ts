import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApp } from '../src/server/app';

const STATIC_FIXTURE = fileURLToPath(new URL('./fixtures/static', import.meta.url));

/*** Запрос к локальному серверу без keep-alive: на Windows idle-сокеты от fetch мешают app.close(). */
async function localFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Connection', 'close');
  return fetch(url, { ...init, headers });
}

test('HTTP: GET /api/rutube/search — валидация запроса, CORS для Pages, прокси к Rutube через подменённый fetch', async () => {
  const app = createApp({ staticDir: STATIC_FIXTURE, corsOrigins: ['https://spahomov196-debug.github.io'] });
  const { port } = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  // Подменяем только запросы к rutube.ru: наружу в тесте ничего не уходит.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (target.startsWith('https://rutube.ru/api/search/video/')) {
      seen.push(target);
      const query = new URL(target).searchParams.get('query');
      if (query === 'сбой') return new Response('bad gateway', { status: 503 });
      return new Response(JSON.stringify({ current_page: 1, has_next: true, results: [
        { id: '8584286624cd4e9ffa71c4a6233e69fe', title: `Найдено: ${query}`, author: { name: 'Канал Автора' }, thumbnail_url: 'https://pic.rtbcdn.ru/video/a.jpg', duration: 125 },
        { id: 'bad', title: 'мусор' },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    // Короткий запрос (2 символа) — 400 без похода в сеть.
    const short = await localFetch(`${base}/api/rutube/search?query=${encodeURIComponent('ма')}`, { headers: { Connection: 'close' } });
    assert.equal(short.status, 400);
    const shortBody = (await short.json()) as { error: string };
    assert.match(shortBody.error, /3 символа/);
    assert.equal(seen.length, 0);

    const badPage = await localFetch(`${base}/api/rutube/search?query=${encodeURIComponent('кот')}&page=abc`, { headers: { Connection: 'close' } });
    assert.equal(badPage.status, 400);
    await badPage.text();

    // Успешный поиск: нормализованное тело + CORS для Pages-origin.
    const ok = await localFetch(`${base}/api/rutube/search?query=${encodeURIComponent('кот 1999')}&page=1&pageSize=12`, {
      headers: { Origin: 'https://spahomov196-debug.github.io', Connection: 'close' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://spahomov196-debug.github.io');
    assert.match(ok.headers.get('cache-control') ?? '', /max-age=60/);
    const body = (await ok.json()) as { items: Array<{ videoId: string; title: string; author: string; thumbnailUrl: string; durationSec: number }>; hasNext: boolean };
    assert.equal(body.items.length, 1, 'некорректная запись отброшена');
    assert.deepEqual(body.items[0], { videoId: '8584286624cd4e9ffa71c4a6233e69fe', title: 'Найдено: кот 1999', author: 'Канал Автора', thumbnailUrl: 'https://pic.rtbcdn.ru/video/a.jpg', durationSec: 125 });
    assert.equal(body.hasNext, true);
    assert.equal(seen.length, 1);
    const upstream = new URL(seen[0] as string);
    assert.equal(upstream.searchParams.get('query'), 'кот 1999');
    assert.equal(upstream.searchParams.get('page'), '1');

    // Ошибка Rutube превращается в 502 с понятным сообщением, без CORS-ошибки браузера.
    const failed = await localFetch(`${base}/api/rutube/search?query=${encodeURIComponent('сбой')}`, { headers: { Origin: 'https://spahomov196-debug.github.io', Connection: 'close' } });
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('access-control-allow-origin'), 'https://spahomov196-debug.github.io');
    assert.match((await failed.json() as { error: string }).error, /503/);

    // Preflight для GET с Pages-origin разрешён.
    const pre = await localFetch(`${base}/api/rutube/search?query=кот`, { method: 'OPTIONS', headers: { Origin: 'https://spahomov196-debug.github.io', 'Access-Control-Request-Method': 'GET', Connection: 'close' } });
    assert.equal(pre.status, 204);
  } finally {
    globalThis.fetch = realFetch;
    // На Windows undici освобождает сокеты асинхронно; без этой паузы server.close() гоняется с libuv.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await app.close();
  }
});

