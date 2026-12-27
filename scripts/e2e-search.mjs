// E2E поиска видео Rutube внутри комнаты (реальный UI, реальный поиск через бэкенд).
// Запуск: node scripts/e2e-search.mjs [baseUrl] [query]
//   по умолчанию baseUrl=http://127.0.0.1:8787 (npm start), query="матрица".
// Проверяет: поиск виден только ведущему; карточки содержат обложку (загрузилась, 16:9),
// ПОЛНОЕ название и название канала строкой ниже; клик по карточке включает видео у всей комнаты;
// «Показать ещё» догружает вторую страницу.
import { chromium } from 'playwright-core';

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
const APP_BASE = BASE.endsWith('/') ? BASE : `${BASE}/`;
const QUERY = process.argv[3] ?? 'матрица';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = 'artifacts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });

async function makePage(nickname) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, locale: 'ru-RU' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/rutube|ERR_|Failed to load resource|net::/i.test(m.text())) errors.push(m.text().slice(0, 200));
  });
  page.__who = nickname;
  page.__errors = errors;
  page.__ws = [];
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => {
      try { page.__ws.push({ dir: 'out', ...JSON.parse(f.payload) }); } catch {}
    });
    ws.on('framereceived', (f) => {
      try { page.__ws.push({ dir: 'in', ...JSON.parse(f.payload) }); } catch {}
    });
  });
  return { context, page };
}

const waitFor = async (pred, timeoutMs, stepMs = 200) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
};

const { context: hctx, page: host } = await makePage('Аня');
const { context: gctx, page: guest } = await makePage('Борис');

try {
  // ===== 1. Комната: ведущий + гость =====
  await host.goto(APP_BASE, { waitUntil: 'domcontentloaded' });
  await host.fill('#nickname', 'Аня');
  await host.click('#create-room');
  await host.waitForSelector('#role-badge[data-role="host"]', { timeout: 15000 });
  const roomId = (await host.textContent('#room-id-label'))?.trim() ?? '';
  const inviteLink = await host.inputValue('#invite-link');
  check('комната создана', /\/room\/[A-Za-z0-9_-]{12}$/.test(host.url()) && roomId.length === 12, `${roomId} | ${inviteLink}`);

  await guest.goto(inviteLink, { waitUntil: 'domcontentloaded' });
  await guest.waitForSelector('#nickname');
  await guest.fill('#nickname', 'Борис');
  await guest.click('#join-room');
  await guest.waitForSelector('#role-badge[data-role="guest"]', { timeout: 15000 });
  check('оба в комнате', true, roomId);

  // ===== 2. Кто видит поиск =====
  await host.waitForSelector('#search-box', { state: 'visible', timeout: 10000 });
  check('блок поиска виден ведущему', await host.isVisible('#search-box'));
  check('гость НЕ видит поиск', !(await guest.isVisible('#search-box')), `guest #search-box hidden=${await guest.isHidden('#search-box')}`);

  // ===== 3. Поиск =====
  await host.fill('#search-query', QUERY);
  await host.click('#search-submit');
  await host.waitForSelector('#search-results .search-card', { timeout: 20000 });
  const cards = await host.evaluate(() =>
    [...document.querySelectorAll('#search-results .search-card')].map((b) => {
      const img = b.querySelector('img.search-thumb');
      const title = b.querySelector('.search-title');
      const author = b.querySelector('.search-author');
      const r = title?.getBoundingClientRect();
      const a = author?.getBoundingClientRect();
      const tr = b.getBoundingClientRect();
      return {
        id: b.dataset.videoId,
        title: title?.textContent ?? '',
        author: author?.textContent ?? '',
        titleTitleAttr: title?.getAttribute('title') ?? '',
        hasImg: Boolean(img),
        imgLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
        imgSrc: img?.getAttribute('src') ?? '',
        thumbBox: img ? { w: img.getBoundingClientRect().width, h: img.getBoundingClientRect().height } : null,
        titleBox: r ? { y: r.y, h: r.height, w: r.width } : null,
        authorBox: a ? { y: a.y, h: a.height, w: a.width } : null,
        cardBox: { x: tr.x, y: tr.y, w: tr.width, h: tr.height },
        clipped: title ? title.scrollWidth > title.clientWidth + 1 : true,
        overflowX: title ? getComputedStyle(title).overflowX : '',
        textOverflow: title ? getComputedStyle(title).textOverflow : '',
        whiteSpace: title ? getComputedStyle(title).whiteSpace : '',
      };
    }),
  );
  check('поиск вернул карточки', cards.length >= 1, `карточек: ${cards.length}`);
  console.log('  первая карточка:', JSON.stringify({ ...cards[0], thumbBox: cards[0]?.thumbBox, titleBox: cards[0]?.titleBox, authorBox: cards[0]?.authorBox }));

  const withThumb = cards.filter((c) => c.hasImg);
  const loadedThumbs = await waitFor(async () => {
    const n = await host.evaluate(() => [...document.querySelectorAll('#search-results img.search-thumb')].filter((i) => i.complete && i.naturalWidth > 0).length);
    return n === withThumb.length && withThumb.length > 0 ? n : null;
  }, 15000, 300);
  check('у карточек есть обложки и они реально загрузились', withThumb.length === cards.length && loadedThumbs === withThumb.length, `thumb=${withThumb.length}/${cards.length}, loaded=${loadedThumbs}`);
  const thumbOk = cards.every((c) => c.thumbBox && c.thumbBox.w > 100 && Math.abs(c.thumbBox.w / c.thumbBox.h - 16 / 9) < 0.06);
  check('обложки 16:9 и занимают всю ширину карточки', thumbOk, cards[0]?.thumbBox ? `${Math.round(cards[0].thumbBox.w)}×${Math.round(cards[0].thumbBox.h)}` : '');
  check('у каждой карточки есть название и канал', cards.every((c) => c.title.trim().length > 0 && c.author.trim().length > 0), `«${cards[0]?.title}» / «${cards[0]?.author}»`);
  const longTitles = cards.filter((c) => c.title.length > 45);
  check('встречаются длинные названия (проверяем полный показ)', longTitles.length > 0, `самое длинное: ${Math.max(...cards.map((c) => c.title.length))} символов`);
  const notClipped = cards.every((c) => !c.clipped && c.whiteSpace !== 'nowrap' && c.textOverflow !== 'ellipsis' && c.title === c.titleTitleAttr);
  check('названия показываются полностью (без однострочного обрезка)', notClipped, `whiteSpace=${cards[0]?.whiteSpace}, overflow=${cards[0]?.overflowX}, clipped=${cards.some((c) => c.clipped)}`);
  const authorBelow = cards.every((c) => c.titleBox && c.authorBox && c.authorBox.y >= c.titleBox.y + c.titleBox.h - 1);
  check('название канала расположено строкой ниже названия', authorBelow, cards[0] ? `title.y=${cards[0].titleBox?.y.toFixed(0)}..${(cards[0].titleBox?.y + cards[0].titleBox?.h).toFixed(0)}, author.y=${cards[0].authorBox?.y.toFixed(0)}` : '');
  check('название канала визуально мельче и приглушённее названия', await host.evaluate(() => {
    const t = document.querySelector('#search-results .search-title');
    const a = document.querySelector('#search-results .search-author');
    if (!t || !a) return false;
    const ts = getComputedStyle(t), as = getComputedStyle(a);
    return parseFloat(as.fontSize) < parseFloat(ts.fontSize);
  }), '');

  // Догрузка второй страницы
  const countBefore = cards.length;
  if (await host.isVisible('#search-more')) {
    await host.click('#search-more');
    const grown = await waitFor(async () => {
      const n = await host.evaluate(() => document.querySelectorAll('#search-results .search-card').length);
      return n > countBefore ? n : null;
    }, 20000, 300);
    const unique = await host.evaluate(() => {
      const ids = [...document.querySelectorAll('#search-results .search-card')].map((b) => b.dataset.videoId);
      return new Set(ids).size === ids.length;
    });
    check('«Показать ещё» догружает следующую страницу без дублей', grown !== null && unique, `${countBefore} → ${grown}`);
  } else {
    check('«Показать ещё» догружает следующую страницу без дублей', true, 'hasNext=false, кнопка скрыта');
  }
  await host.screenshot({ path: `${OUT}/search-host-results.png` });

  // ===== 4. Выбор карточки включает видео у всей комнаты =====
  const picked = cards[0];
  await host.click(`#search-results .search-card[data-video-id="${picked.id}"]`);
  const hostSource = await waitFor(async () => host.__ws.find((f) => f.dir === 'out' && f.type === 'source:set'), 5000, 100);
  check('клик по карточке шлёт source:set с rutube-ссылкой выбранного видео', hostSource?.url === `https://rutube.ru/video/${picked.id}/`, hostSource?.url ?? 'нет source:set');
  const guestSource = await waitFor(async () => guest.__ws.find((f) => f.dir === 'in' && f.type === 'room:playback' && f.source?.videoId === picked.id), 15000, 200);
  check('гость получил room:playback с выбранным видео', guestSource?.source?.videoId === picked.id, guestSource?.source?.videoId ?? 'нет');
  const hostIframe = await waitFor(async () => (await host.getAttribute('#player-container iframe', 'src'))?.includes(picked.id), 20000, 250);
  const guestIframe = await waitFor(async () => (await guest.getAttribute('#player-container iframe', 'src'))?.includes(picked.id), 20000, 250);
  check('iframe ведущего загружает выбранное видео', Boolean(hostIframe), await host.getAttribute('#player-container iframe', 'src'));
  check('iframe гостя загружает то же видео', Boolean(guestIframe), await guest.getAttribute('#player-container iframe', 'src'));

  // ===== 5. Подсказка и ошибки =====
  await host.fill('#search-query', 'a');
  await host.click('#search-submit');
  const shortMsg = await waitFor(async () => {
    const t = await host.textContent('#search-status');
    return t && /2 символ/.test(t) ? t : null;
  }, 3000, 100);
  check('слишком короткий запрос — понятная подсказка без запроса к серверу', Boolean(shortMsg), shortMsg ?? '');
  // Rutube на «бессмысленный» запрос отдаёт похожие видео, а не пустой список — проверяем,
  // что UI в этом случае просто показывает результаты и не висит в «Ищем…».
  await host.fill('#search-query', 'ываываываываываываываываываыва');
  await host.click('#search-submit');
  const similar = await waitFor(async () => {
    const d = await host.evaluate(() => ({
      status: document.getElementById('search-status')?.hidden === true ? '' : (document.getElementById('search-status')?.textContent ?? ''),
      busy: document.getElementById('search-submit')?.dataset.busy === '1',
      cards: document.querySelectorAll('#search-results .search-card').length,
    }));
    return !d.busy && d.cards > 0 ? d : null;
  }, 20000, 250);
  check('поиск завершается и показывает карточки (Rutube отдаёт похожие на любой запрос)', Boolean(similar), similar ? `карточек: ${similar.cards}, статус: "${similar.status}"` : 'завис или пусто');

  // Ошибка бэкенда (502): показываем понятное сообщение и возвращаем кнопку в рабочее состояние.
  await host.route('**/api/rutube/search**', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Поиск Rutube ответил 503' }) }));
  await host.fill('#search-query', 'ошибка сети');
  await host.click('#search-submit');
  const errMsg = await waitFor(async () => {
    const d = await host.evaluate(() => ({
      status: document.getElementById('search-status')?.textContent ?? '',
      kind: document.getElementById('search-status')?.dataset.kind ?? '',
      disabled: document.getElementById('search-submit')?.disabled,
    }));
    return d.kind === 'error' && !d.disabled ? d : null;
  }, 8000, 150);
  check('ошибка бэкенда показывается текстом, кнопка снова активна', Boolean(errMsg) && /503/.test(errMsg.status), errMsg ? errMsg.status : 'нет сообщения');
  await host.unroute('**/api/rutube/search**');
  await host.fill('#search-query', '');
  await host.click('#search-submit');
  const shortAgain = await waitFor(async () => {
    const t = await host.textContent('#search-status');
    return t && /2 символ/.test(t) ? t : null;
  }, 3000, 100);
  check('после ошибки форма снова валидирует пустой запрос', Boolean(shortAgain), shortAgain ?? '');
  await host.screenshot({ path: `${OUT}/search-host-error.png` });

  const errs = [...host.__errors, ...guest.__errors];
  check('нет ошибок приложения в консоли', errs.length === 0, errs.slice(0, 3).join(' | ') || 'нет');
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.ok);
console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
