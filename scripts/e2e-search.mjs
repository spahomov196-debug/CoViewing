// E2E поиска видео Rutube внутри комнаты (реальный UI, реальный поиск через бэкенд).
// Запуск: node scripts/e2e-search.mjs [baseUrl] [query]
//   по умолчанию baseUrl=http://127.0.0.1:8787 (npm start), query="матрица".
//
// Проверяет новое поведение (список-оверлей под строкой поиска):
//  - поиск виден только ведущему;
//  - минимум 3 символа: 1–2 символа не дают запроса, показывают подсказку;
//  - ввод нового символа (с дебаунсом) обновляет список;
//  - список — overlay: position:absolute внутри .search-box, не меняет высоту страницы
//    и не сдвигает элементы ниже, прокручивается сам; ограничен по высоте (max-height);
//  - строки: обложка 16:9 слева, справа полное название и под ним канал;
//  - клик по свободной области закрывает список; клик по строке поиска открывает снова (без нового запроса);
//  - прокрутка списка до низа догружает следующую страницу без дублей;
//  - клик по строке включает видео у всей комнаты; ошибка бэкенда показывается текстом.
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
  /** Запросы к нашему прокси поиска (для проверки «новый символ → новый запрос»). */
  page.__searchRequests = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/rutube/search')) page.__searchRequests.push({ t: Date.now(), url: r.url() });
  });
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
  check('комната создана', /^[A-Za-z0-9_-]{12}$/.test(roomId), `${roomId} | ${host.url()}`);
  const inviteLink = await host.inputValue('#invite-link');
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
  check('по умолчанию список закрыт', await host.isHidden('#search-dropdown'), '');
  // Прокручиваем к блоку поиска и запоминаем раскладку страницы до ввода.
  await host.evaluate(() => document.querySelector('#search-box')?.scrollIntoView({ block: 'start' }));
  await host.waitForTimeout(200);
  const layoutBefore = await host.evaluate(() => {
    const box = document.getElementById('search-box').getBoundingClientRect();
    const parts = document.querySelector('.watch-participants, #participants-list, .participants')?.getBoundingClientRect() ?? null;
    return {
      docHeight: document.documentElement.scrollHeight,
      scrollY: window.scrollY,
      boxBottom: box.bottom,
      boxTop: box.top,
      participantsTop: parts ? parts.top : null,
      inputValue: document.getElementById('search-query').value,
    };
  });

  // ===== 3. Минимум 3 символа =====
  await host.fill('#search-query', 'ма');
  const shortMsg = await waitFor(async () => {
    const t = await host.textContent('#search-status');
    return t && /3 символ/.test(t) ? t : null;
  }, 3000, 100);
  await host.waitForTimeout(700); // больше дебаунса 300 мс: запроса быть не должно
  const reqsAfter2 = host.__searchRequests.length;
  check('2 символа: подсказка «хотя бы 3 символа», запроса на сервер нет, список закрыт', Boolean(shortMsg) && reqsAfter2 === 0 && (await host.isHidden('#search-dropdown')), `«${shortMsg ?? ''}», запросов=${reqsAfter2}`);

  // ===== 4. Поиск: ввод 3+ символов, дебаунс, обновление по новому символу =====
  // Набираем по символу, как человек: каждый символ отменяет предыдущий таймер (дебаунс).
  await host.fill('#search-query', '');
  await host.type('#search-query', QUERY, { delay: 60 });
  await host.waitForSelector('#search-dropdown:not([hidden]) #search-results .search-card', { timeout: 20000 });
  await sleep(250);
  const reqsFirst = host.__searchRequests.map((r) => new URL(r.url).searchParams.get('query'));
  check('ввод фразы отправляет один запрос с целой фразой (дебаунс)', reqsFirst.length === 1 && reqsFirst[0] === QUERY, `запросы: ${JSON.stringify(reqsFirst)}`);

  const readCards = () =>
    host.evaluate(() =>
      [...document.querySelectorAll('#search-results .search-card')].map((b) => {
        const img = b.querySelector('img.search-thumb');
        const title = b.querySelector('.search-title');
        const author = b.querySelector('.search-author');
        const r = title?.getBoundingClientRect();
        const a = author?.getBoundingClientRect();
        const i = img?.getBoundingClientRect();
        return {
          id: b.dataset.videoId,
          title: title?.textContent ?? '',
          author: author?.textContent ?? '',
          titleTitleAttr: title?.getAttribute('title') ?? '',
          hasImg: Boolean(img),
          imgLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
          imgBox: i ? { x: i.x, y: i.y, w: i.width, h: i.height } : null,
          titleBox: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
          authorBox: a ? { x: a.x, y: a.y, w: a.width, h: a.height } : null,
          clipped: title ? title.scrollWidth > title.clientWidth + 1 : true,
          whiteSpace: title ? getComputedStyle(title).whiteSpace : '',
          textOverflow: title ? getComputedStyle(title).textOverflow : '',
        };
      }),
    );

  const cards = await readCards();
  check('поиск вернул строки списка', cards.length >= 1, `строк: ${cards.length}`);
  console.log('  первая строка:', JSON.stringify({ id: cards[0]?.id, title: cards[0]?.title, author: cards[0]?.author }));

  // ===== 5. Оверлей: не растягивает страницу и не двигает соседние элементы =====
  const layoutAfter = await host.evaluate(() => {
    const box = document.getElementById('search-box').getBoundingClientRect();
    const parts = document.querySelector('.watch-participants, #participants-list, .participants')?.getBoundingClientRect() ?? null;
    const dd = document.getElementById('search-dropdown').getBoundingClientRect();
    const cs = getComputedStyle(document.getElementById('search-dropdown'));
    const boxCs = getComputedStyle(document.getElementById('search-box'));
    const elAtPoint = document.elementFromPoint(dd.left + dd.width / 2, dd.bottom - 2);
    return {
      docHeight: document.documentElement.scrollHeight,
      scrollY: window.scrollY,
      boxBottom: box.bottom,
      boxTop: box.top,
      participantsTop: parts ? parts.top : null,
      dropdown: { x: dd.x, y: dd.y, w: dd.width, h: dd.height, bottom: dd.bottom },
      position: cs.position,
      overflowY: cs.overflowY,
      maxHeight: cs.maxHeight,
      boxPosition: boxCs.position,
      viewportH: window.innerHeight,
      insideDropdownAtBottom: Boolean(elAtPoint && document.getElementById('search-dropdown').contains(elAtPoint)),
      cardBox: (() => { const b = document.querySelector('#search-results .search-card')?.getBoundingClientRect(); return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; })(),
    };
  });
  check('список — абсолютный оверлей (position: absolute) внутри блока поиска', layoutAfter.position === 'absolute' && layoutAfter.boxPosition === 'relative', `dropdown=${layoutAfter.position}, box=${layoutAfter.boxPosition}`);
  check('открытие списка НЕ меняет высоту страницы и позицию блока поиска', layoutAfter.docHeight === layoutBefore.docHeight && layoutAfter.boxBottom === layoutBefore.boxBottom && layoutAfter.scrollY === layoutBefore.scrollY, `docHeight ${layoutBefore.docHeight}→${layoutAfter.docHeight}, boxBottom ${layoutBefore.boxBottom.toFixed(0)}→${layoutAfter.boxBottom.toFixed(0)}`);
  check('элементы ниже блока поиска не сдвинулись', layoutBefore.participantsTop === null || Math.abs(layoutAfter.participantsTop - layoutBefore.participantsTop) < 0.5, `participantsTop ${layoutBefore.participantsTop?.toFixed(1)}→${layoutAfter.participantsTop?.toFixed(1)}`);
  const firstCard = cards[0];
  // Оверлей должен физически перекрывать соседние элементы вне блока поиска (плеер/шапку):
  // ищем любой элемент .watch вне .search-box, чей прямоугольник пересекается с прямоугольником списка.
  const covered = await host.evaluate(() => {
    const dd = document.getElementById('search-dropdown').getBoundingClientRect();
    const box = document.getElementById('search-box');
    const outside = [...document.querySelectorAll('.watch *, .watch-participants *')].filter((n) => !box.contains(n) && n !== box.parentElement);
    const hit = outside.find((n) => {
      const r = n.getBoundingClientRect();
      return r.width > 50 && r.height > 50 && r.top < dd.bottom - 5 && r.bottom > dd.top + 5;
    });
    return hit ? { tag: hit.tagName.toLowerCase(), id: hit.id || '', cls: hit.className || '' } : null;
  });
  check('список реально ложится поверх элементов ниже (его прямоугольник перекрывает соседний элемент вне блока поиска)', layoutAfter.insideDropdownAtBottom && covered !== null, `dropdown y=${layoutAfter.dropdown.y.toFixed(0)}..${layoutAfter.dropdown.bottom.toFixed(0)} (h=${layoutAfter.dropdown.h.toFixed(0)}), перекрывает: ${covered ? covered.tag + '#' + covered.id + '.' + String(covered.cls).slice(0, 30) : 'ничего'}`);
  check('высота списка ограничена, прокрутка внутренняя (overflow-y: auto)', layoutAfter.overflowY === 'auto' && layoutAfter.dropdown.h > 150 && layoutAfter.dropdown.h <= Math.min(420, layoutAfter.viewportH * 0.6) + 2 && layoutAfter.dropdown.bottom <= layoutAfter.viewportH, `h=${layoutAfter.dropdown.h.toFixed(0)}, maxHeight=${layoutAfter.maxHeight}, overflowY=${layoutAfter.overflowY}`);
  const firstThumb = firstCard?.imgBox;
  const firstTitle = firstCard?.titleBox;
  check('строка списка: обложка 16:9 слева', Boolean(firstThumb) && firstThumb.w >= 100 && Math.abs(firstThumb.w / firstThumb.h - 16 / 9) < 0.08 && firstThumb.x < (firstTitle?.x ?? 0), firstThumb ? `${Math.round(firstThumb.w)}×${Math.round(firstThumb.h)} @x=${firstThumb.x.toFixed(0)}, title.x=${firstTitle?.x.toFixed(0)}` : '');
  const loadedThumbs = await waitFor(async () => {
    const n = await host.evaluate(() => [...document.querySelectorAll('#search-results img.search-thumb')].filter((i) => i.complete && i.naturalWidth > 0).length);
    return n === cards.length ? n : null;
  }, 15000, 300);
  check('обложки реально загрузились', cards.every((c) => c.hasImg) && loadedThumbs === cards.length, `loaded=${loadedThumbs}/${cards.length}`);
  check('у каждой строки есть название и канал', cards.every((c) => c.title.trim().length > 0 && c.author.trim().length > 0), `«${cards[0]?.title}» / «${cards[0]?.author}»`);
  const notClipped = cards.every((c) => !c.clipped && c.whiteSpace !== 'nowrap' && c.textOverflow !== 'ellipsis' && c.title === c.titleTitleAttr);
  check('названия показываются полностью (перенос по словам, без многоточия)', notClipped, `whiteSpace=${cards[0]?.whiteSpace}, clipped=${cards.some((c) => c.clipped)}, самое длинное: ${Math.max(...cards.map((c) => c.title.length))} симв.`);
  const authorBelow = cards.every((c) => c.titleBox && c.authorBox && c.authorBox.y >= c.titleBox.y + c.titleBox.h - 1 && c.authorBox.x >= c.titleBox.x - 1);
  check('канал расположен строкой ниже названия (справа от обложки)', authorBelow, cards[0] ? `title.y=${cards[0].titleBox?.y.toFixed(0)}..${(cards[0].titleBox?.y + cards[0].titleBox?.h).toFixed(0)}, author.y=${cards[0].authorBox?.y.toFixed(0)}` : '');
  check('канал визуально мельче названия', await host.evaluate(() => {
    const t = document.querySelector('#search-results .search-title');
    const a = document.querySelector('#search-results .search-author');
    if (!t || !a) return false;
    return parseFloat(getComputedStyle(a).fontSize) < parseFloat(getComputedStyle(t).fontSize);
  }), '');
  await host.screenshot({ path: `${OUT}/search-host-results.png` });

  // ===== 6. Прокрутка списка догружает следующую страницу =====
  const countBefore = cards.length;
  const hasFooter = await host.isVisible('#search-more');
  if (hasFooter) {
    await host.evaluate(() => {
      const dd = document.getElementById('search-dropdown');
      dd.scrollTop = dd.scrollHeight;
      dd.dispatchEvent(new Event('scroll'));
    });
    const grown = await waitFor(async () => {
      const n = await host.evaluate(() => document.querySelectorAll('#search-results .search-card').length);
      return n > countBefore ? n : null;
    }, 20000, 300);
    const unique = await host.evaluate(() => {
      const ids = [...document.querySelectorAll('#search-results .search-card')].map((b) => b.dataset.videoId);
      return new Set(ids).size === ids.length;
    });
    check('прокрутка списка до низа догружает следующую страницу без дублей', grown !== null && unique, `${countBefore} → ${grown}`);
    const stillOverlay = await host.evaluate(() => document.documentElement.scrollHeight);
    check('после догрузки страница по-прежнему не растёт', stillOverlay === layoutBefore.docHeight, `docHeight=${stillOverlay}`);
  } else {
    check('прокрутка списка до низа догружает следующую страницу без дублей', true, 'hasNext=false, футер скрыт');
  }

  // ===== 7. Закрытие кликом по свободной области и повторное открытие по строке поиска =====
  // Свободная область: заголовок комнаты (шапка) — не внутри .search-box.
  const headerBox = await host.evaluate(() => {
    const h = document.querySelector('.room-header, header, h1');
    const r = h.getBoundingClientRect();
    return { x: r.x + Math.min(30, r.width / 2), y: r.y + r.height / 2 };
  });
  await host.mouse.click(headerBox.x, headerBox.y);
  await host.waitForTimeout(200);
  check('клик по свободной области сайта закрывает список', await host.isHidden('#search-dropdown'), '');
  // Повторное нажатие на строку поиска открывает список без нового запроса.
  const reqsBeforeReopen = host.__searchRequests.length;
  await host.click('#search-query');
  await host.waitForTimeout(300);
  const reopened = await host.isVisible('#search-dropdown');
  check('повторный клик по строке поиска открывает список снова, без нового запроса', reopened && host.__searchRequests.length === reqsBeforeReopen, `открыт=${reopened}, запросов +${host.__searchRequests.length - reqsBeforeReopen}`);
  // Ещё раз закрываем и открываем — цикл повторяется.
  await host.mouse.click(headerBox.x, headerBox.y);
  await host.waitForTimeout(150);
  const closedAgain = await host.isHidden('#search-dropdown');
  await host.click('#search-query');
  await host.waitForTimeout(200);
  check('цикл «закрыть → открыть» повторяется', closedAgain && (await host.isVisible('#search-dropdown')), '');

  // ===== 8. Ввод нового символа обновляет список =====
  const firstIdsBefore = await host.evaluate(() => [...document.querySelectorAll('#search-results .search-card')].map((b) => b.dataset.videoId));
  const reqsBeforeChange = host.__searchRequests.length;
  const newQuery = `${QUERY} 2`;
  await host.type('#search-query', ' 2', { delay: 50 });
  const changed = await waitFor(async () => {
    const st = await host.evaluate(() => ({ busy: document.getElementById('search-query').dataset.busy === '1', ids: [...document.querySelectorAll('#search-results .search-card')].map((b) => b.dataset.videoId), open: !document.getElementById('search-dropdown').hidden }));
    return !st.busy && st.ids.length > 0 && st.ids.join(',') !== firstIdsBefore.join(',') && st.open ? st : null;
  }, 20000, 250);
  const lastReq = host.__searchRequests.at(-1);
  const lastQuery = lastReq ? new URL(lastReq.url).searchParams.get('query') : null;
  check('новый символ запускает новый поиск и обновляет список', changed !== null && host.__searchRequests.length > reqsBeforeChange && lastQuery === newQuery, `запрос «${lastQuery}», строк: ${changed?.ids.length ?? 0}`);
  check('список после обновления снова открыт', await host.isVisible('#search-dropdown'), '');

  // Возвращаем исходный запрос для выбора карточки.
  await host.fill('#search-query', '');
  await host.type('#search-query', QUERY, { delay: 30 });
  await host.waitForSelector('#search-dropdown:not([hidden]) #search-results .search-card', { timeout: 20000 });
  await sleep(400);
  const pickCards = await readCards();
  const picked = pickCards[0];

  // ===== 9. Выбор строки списка включает видео у всей комнаты =====
  await host.click(`#search-results .search-card[data-video-id="${picked.id}"]`);
  const hostSource = await waitFor(async () => host.__ws.find((f) => f.dir === 'out' && f.type === 'source:set'), 5000, 100);
  check('клик по строке шлёт source:set с rutube-ссылкой выбранного видео', hostSource?.url === `https://rutube.ru/video/${picked.id}/`, hostSource?.url ?? 'нет source:set');
  const guestSource = await waitFor(async () => guest.__ws.find((f) => f.dir === 'in' && f.type === 'room:playback' && f.source?.videoId === picked.id), 15000, 200);
  check('гость получил room:playback с выбранным видео', guestSource?.source?.videoId === picked.id, guestSource?.source?.videoId ?? 'нет');
  const hostIframe = await waitFor(async () => (await host.getAttribute('#player-container iframe', 'src'))?.includes(picked.id), 25000, 250);
  const guestIframe = await waitFor(async () => (await guest.getAttribute('#player-container iframe', 'src'))?.includes(picked.id), 25000, 250);
  check('iframe ведущего загружает выбранное видео', Boolean(hostIframe), await host.getAttribute('#player-container iframe', 'src'));
  check('iframe гостя загружает то же видео', Boolean(guestIframe), await guest.getAttribute('#player-container iframe', 'src'));

  // ===== 10. Ошибка бэкенда и очистка =====
  await host.route('**/api/rutube/search**', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Поиск Rutube ответил 503' }) }));
  await host.fill('#search-query', 'ошибка сети');
  const errMsg = await waitFor(async () => {
    const d = await host.evaluate(() => ({
      status: document.getElementById('search-status')?.textContent ?? '',
      kind: document.getElementById('search-status')?.dataset.kind ?? '',
      dropdownHidden: document.getElementById('search-dropdown')?.hidden === true,
    }));
    return d.kind === 'error' ? d : null;
  }, 8000, 150);
  check('ошибка бэкенда показывается текстом, список закрыт', Boolean(errMsg) && /503/.test(errMsg.status) && errMsg.dropdownHidden, errMsg ? errMsg.status : 'нет сообщения');
  await host.unroute('**/api/rutube/search**');
  await host.fill('#search-query', '');
  await host.waitForTimeout(400);
  check('очистка строки убирает подсказку и закрывает список', (await host.isHidden('#search-dropdown')) && (await host.textContent('#search-status'))?.trim() === '', '');
  await host.screenshot({ path: `${OUT}/search-host-error.png` });

  const errs = [...host.__errors, ...guest.__errors];
  check('нет ошибок приложения в консоли', errs.length === 0, errs.slice(0, 3).join(' | ') || 'нет');
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.ok);
console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
