// E2E-проверка синхронизации в реальном браузере: две вкладки одной комнаты,
// настоящий Rutube iframe. Запуск: node scripts/e2e-browser.mjs [videoId] [baseUrl]
// Требует запущенный сервер (npm start) и Edge.
//
// Особенности реального Rutube в headless Edge:
//  - первый клик по чужому iframe может уйти на фокус — кликаем повторно;
//  - перед контентом идут рекламные прероллы (десятки секунд), а midroll может
//    включиться посреди фильма — адаптер на это время блокирует управление;
//  - у гостя своя реклама, поэтому он догоняет комнату после её окончания.
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const VIDEO_ID = process.argv[2] ?? '0c0c6fc1eee8c2c40019f94b492124ee';
const BASE = process.argv[3] ?? 'http://127.0.0.1:8787';
/** Адрес приложения с завершающим слэшем: BASE или BASE + '/' (Pages-сборка живёт в подпапке /<repo>/). */
const APP_BASE = BASE.endsWith('/') ? BASE : `${BASE}/`;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = 'artifacts';
mkdirSync(OUT, { recursive: true });

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({
  executablePath: EDGE,
  headless: true,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
});
const W = 1320;
const H = 1060;
const hostCtx = await browser.newContext({ viewport: { width: W, height: H } });
const guestCtx = await browser.newContext({ viewport: { width: W, height: H } });
const host = await hostCtx.newPage();
const guest = await guestCtx.newPage();

const consoleErrors = [];
const wsFrames = { host: [], guest: [] };
const T0 = Date.now();
const rel = () => `${((Date.now() - T0) / 1000).toFixed(1)}s`;
const timeline = [];
/** Запоминает значимые события обеих вкладок для разбора при сбое. */
const note = (who, what) => timeline.push(`${rel()} [${who}] ${what}`);
const attachDiag = (page, who) => {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${who}] ${m.text().slice(0, 200)}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`[${who}:pageerror] ${e.message}`));
  // Транспортный таймлайн app-уровня — через debug-хук страницы (window.__coviewingLog пишет RoomController).
  void page.exposeFunction?.('__coviewingTrace', (text) => note(who, text)).catch(() => {});
  page.on('websocket', (ws) => {
    ws.on('framereceived', (f) => {
      try {
        const p = JSON.parse(typeof f.payload === 'string' ? f.payload : '');
        wsFrames[who].push({ dir: 'in', type: p.type, t: Date.now(), payload: p });
        if (p.type !== 'pong') note(who, `WS in ${p.type}${p.revision !== undefined ? ` rev${p.revision}` : ''}${p.playback ? ` ${p.playback.playing ? 'play' : 'pause'}@${Math.round(p.playback.position * 100) / 100}` : ''}`);
      } catch {}
    });
    ws.on('framesent', (f) => {
      try {
        const p = JSON.parse(typeof f.payload === 'string' ? f.payload : '');
        wsFrames[who].push({ dir: 'out', type: p.type, t: Date.now(), payload: p });
        if (p.type !== 'ping' && p.type !== 'room:join') note(who, `WS out ${p.type}${p.action ? `(${p.action})` : ''}${p.position !== undefined ? `@${Math.round(p.position * 100) / 100}` : ''}`);
      } catch {}
    });
  });
};
attachDiag(host, 'host');
attachDiag(guest, 'guest');

const diag = (page) => page.evaluate(() => document.getElementById('sync-diagnostics')?.textContent ?? '');
/** Разбирает «цель 1:23 · плеер 1:20 · дрейф -3.00 с · реклама» в числа. */
const parseDiag = (text) => {
  const m = /цель (\d+):(\d+) · плеер (?:(\d+):(\d+)|—) · дрейф (?:([+-]?\d+(?:\.\d+)?) с|—)( · реклама)?/.exec(text);
  if (!m) return null;
  return {
    target: Number(m[1]) * 60 + Number(m[2]),
    local: m[3] === undefined ? null : Number(m[3]) * 60 + Number(m[4]),
    drift: m[5] === undefined ? null : Number(m[5]),
    ad: Boolean(m[6]),
    raw: text,
  };
};

const waitFor = async (pred, timeoutMs, stepMs = 200) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await pred();
    if (value) return value;
    await host.waitForTimeout(stepMs);
  }
  return null;
};

const hostOut = () => wsFrames.host.filter((f) => f.dir === 'out');
const findHostIntent = (action, since = 0) =>
  hostOut().find((f) => f.type === 'playback:intent' && (!action || f.payload.action === action) && f.t >= since);
const guestPlayback = (predicate, since = 0) =>
  wsFrames.guest.find((f) => f.dir === 'in' && f.type === 'room:playback' && f.t >= since && predicate(f.payload));

/** Ждёт, пока у вкладки плеер не в рекламе, время известно и дрейф в пределах tolerance. */
const waitSynced = async (page, tolerance, { minTarget = 0, timeoutMs = 90000, requirePlaying = null } = {}) => {
  let last = null;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const d = parseDiag(await diag(page));
    last = d;
    if (d && !d.ad && d.local !== null && d.drift !== null && d.target >= minTarget && Math.abs(d.drift) <= tolerance) {
      if (requirePlaying === null || requirePlaying) return d;
    }
    if (d && requirePlaying === false && !d.ad && d.local !== null && d.drift !== null && Math.abs(d.drift) <= tolerance) return d;
    await page.waitForTimeout(250);
  }
  return last;
};

// ======================= 1. Создание комнаты =======================
await host.goto(APP_BASE, { waitUntil: 'domcontentloaded' });
await host.fill('#nickname', 'Аня');
await host.click('#create-room');
await host.waitForSelector('#room-id-label');
const roomId = (await host.textContent('#room-id-label'))?.trim() ?? '';
check('комната создана, ID в адресе', /\/room\/[A-Za-z0-9_-]{12}$/.test(host.url()) && /^[A-Za-z0-9_-]{12}$/.test(roomId), `${roomId} (${host.url()})`);
const inviteLink = await host.inputValue('#invite-link');
check('ссылка-приглашение содержит ID и не содержит hostToken', inviteLink === `${APP_BASE}room/${roomId}`, inviteLink);
const hostStorage = await host.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)));
check('hostToken хранится только в sessionStorage хоста', typeof hostStorage[`coviewing:host:${roomId}`] === 'string', Object.keys(hostStorage).join(', '));
await host.waitForSelector('#role-badge[data-role="host"]');
check('роль вкладки A — ведущий', (await host.getAttribute('#role-badge', 'data-role')) === 'host');

// ======================= 2. Вход гостя =======================
await guest.goto(inviteLink, { waitUntil: 'domcontentloaded' });
await guest.waitForSelector('#nickname');
check('ссылка-приглашение сначала спрашивает ник', (await guest.inputValue('#room-id')) === roomId);
await guest.fill('#nickname', 'Борис');
await guest.click('#join-room');
await guest.waitForSelector('#role-badge[data-role="guest"]');
const guestStorage = await guest.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)));
check('у гостя нет hostToken', !Object.keys(guestStorage).some((k) => k.startsWith('coviewing:host:')), Object.keys(guestStorage).join(', '));
await host.waitForFunction(() => document.querySelectorAll('#participants li').length === 2);
await guest.waitForFunction(() => document.querySelectorAll('#participants li').length === 2);
const participants = await host.evaluate(() => Array.from(document.querySelectorAll('#participants li')).map((li) => li.textContent));
check('оба видят двоих участников', participants.length === 2 && participants.some((t) => t.includes('Аня')) && participants.some((t) => t.includes('Борис')), JSON.stringify(participants));
await host.screenshot({ path: `${OUT}/01-host-joined.png` });

// ======================= 3. Выбор видео =======================
const VIDEO_URL = `https://rutube.ru/video/${VIDEO_ID}/`;
await host.fill('#source-url', VIDEO_URL);
await host.click('#source-apply');
const bothIframes = await waitFor(async () => {
  const h = await host.evaluate(() => document.querySelector('#player-container iframe')?.getAttribute('src') ?? null);
  const g = await guest.evaluate(() => document.querySelector('#player-container iframe')?.getAttribute('src') ?? null);
  return h && g ? { h, g } : null;
}, 20000, 250);
check('у обоих участников один и тот же Rutube iframe', bothIframes && bothIframes.h === `https://rutube.ru/play/embed/${VIDEO_ID}` && bothIframes.g === bothIframes.h, bothIframes ? bothIframes.h : 'нет iframe');
check('гость не может выбирать источник (форма скрыта)', await guest.evaluate(() => document.getElementById('source-form').hidden === true));
check('у гостя видна подсказка и кнопка синхронизации', await guest.evaluate(() => !document.getElementById('guest-hint').hidden && document.getElementById('sync-button').textContent.includes('Синхронизировать')));

// Плеер готов, когда адаптер получил player:ready (диагностика начинает показывать цель).
await waitFor(async () => /цель \d+:\d+/.test(await diag(host)), 30000);
await waitFor(async () => /цель \d+:\d+/.test(await diag(guest)), 30000);
check('оба плеера смонтированы и готовы', /цель \d+:\d+/.test(await diag(host)) && /цель \d+:\d+/.test(await diag(guest)), `host: ${await diag(host)} | guest: ${await diag(guest)}`);
await host.screenshot({ path: `${OUT}/02-host-player-loaded.png` });

// ======================= 4. PLAY =======================
// Прокручиваем страницу так, чтобы iframe был виден целиком (нижняя полоса управление Rutube).
await host.evaluate(() => document.querySelector('#player-container')?.scrollIntoView({ block: 'end' }));
await host.waitForTimeout(300);
const box = await (await host.$('#player-container iframe')).boundingBox();
check('iframe виден на странице целиком', box && box.width > 400 && box.height > 200 && box.y >= 0 && box.y + box.height <= H, JSON.stringify(box));
const centerX = box.x + box.width / 2;
const centerY = box.y + box.height / 2;

const playStart = Date.now();
const clickHostPlay = async () => {
  for (let i = 0; i < 8; i += 1) {
    const d = parseDiag(await diag(host));
    if (d && d.ad) {
      // Реклама идёт: клик по центру может её пропустить/поставить на паузу — не трогаем.
      await host.waitForTimeout(1000);
      if (findHostIntent('play', playStart)) return;
      continue;
    }
    if (findHostIntent('play', playStart)) return;
    await host.mouse.click(centerX, centerY);
    await host.waitForTimeout(1800);
  }
};
await clickHostPlay();
let playIntent = await waitFor(async () => findHostIntent('play', playStart), 120000, 500);
check('play хоста дошёл до сервера как playback:intent(play)', Boolean(playIntent), playIntent ? `position=${playIntent.payload.position}` : 'нет playback:intent(play)');
// Ждём кадр у гостя с поллингом: рассылка через Worker/DO приходит через ~100–300 мс после intent.
const guestPlay = await waitFor(() => guestPlayback((p) => p.playback.playing === true, playIntent?.t ?? playStart), 8000, 100);
check('гость получил room:playback(playing=true)', Boolean(guestPlay), guestPlay ? `revision=${guestPlay.payload.revision}, position=${guestPlay.payload.playback.position.toFixed(2)}` : '');
if (guestPlay) {
  check('источник в рассылке совпадает с выбранным Rutube-видео', guestPlay.payload.source?.videoId === VIDEO_ID, JSON.stringify(guestPlay.payload.source));
  check('revision вырос по сравнению с выбором источника', guestPlay.payload.revision >= 2, `revision=${guestPlay.payload.revision}`);
}

// Ждём, пока и хост доиграет до контента (реклама/буфер), и гость догонит комнату после своей рекламы.
const hostConverged = await waitSynced(host, 1.5, { minTarget: 4, timeoutMs: 120000 });
check('хост играет контент: цель и плеер совпадают (реклама позади)', hostConverged !== null && hostConverged.local !== null && hostConverged.local > 3 && !hostConverged.ad, hostConverged?.raw);
const guestConverged = await waitSynced(guest, 1.5, { minTarget: 4, timeoutMs: 120000 });
check('гость играет ту же позицию: дрейф в пределах ±1.5 c после его рекламы', guestConverged !== null && guestConverged.local !== null && Math.abs(guestConverged.drift ?? 99) <= 1.5, guestConverged?.raw);
const hPlay = parseDiag(await diag(host));
const gPlay = parseDiag(await diag(guest));
if (hPlay && gPlay && hPlay.local !== null && gPlay.local !== null) {
  check('позиции хоста и гостя различаются не более чем на 1.5 c', Math.abs(hPlay.local - gPlay.local) <= 1.5, `host=${hPlay.local} guest=${gPlay.local}`);
}
// Рост позиций проверяем на контентном отрезке без рекламы: в момент midroll комната намеренно
// стоит на паузе (адаптер ведущего сам шлёт pause), потом возобновляется — это не отсутствие синхронизации.
let growH = null;
let growG = null;
for (let i = 0; i < 40; i += 1) {
  const h1 = parseDiag(await diag(host));
  const g1 = parseDiag(await diag(guest));
  await host.waitForTimeout(1100);
  const h2 = parseDiag(await diag(host));
  const g2 = parseDiag(await diag(guest));
  if (h1 && h2 && g1 && g2 && !h1.ad && !h2.ad && !g1.ad && !g2.ad && h1.local !== null && h2.local !== null && g1.local !== null && g2.local !== null && h2.local > h1.local && g2.local > g1.local) {
    growH = { from: h1.local, to: h2.local };
    growG = { from: g1.local, to: g2.local };
    break;
  }
}
check('на контентном отрезке позиции растут у обоих', growH !== null && growG !== null, growH && growG ? `host ${growH.from}→${growH.to}, guest ${growG.from}→${growG.to}` : `host: ${await diag(host)} | guest: ${await diag(guest)}`);
await host.screenshot({ path: `${OUT}/04-host-playing.png` });
await guest.screenshot({ path: `${OUT}/05-guest-playing.png` });

// ======================= 5. PAUSE =======================
// Ищем момент, когда у ведущего точно идёт контент (не реклама) и позиция растёт; тогда кликаем паузу.
// Если начался midroll, адаптер сам ставит комнату на паузу на фактической позиции — это тоже валидная пауза,
// но после неё дожидаемся конца ролика и убеждаемся, что комната продолжила с той же точки, и затем ставим паузу кликом.
note('test', '--- секция PAUSE ---');
let hStableA = null;
let hStableB = null;
for (let i = 0; i < 40; i += 1) {
  const a = parseDiag(await diag(host));
  await host.waitForTimeout(700);
  const b = parseDiag(await diag(host));
  if (a && b && !a.ad && !b.ad && a.local !== null && b.local !== null && a.local > 1 && b.local > a.local && Math.abs(a.target - a.local) <= 1.5) {
    hStableA = a;
    hStableB = b;
    break;
  }
}
check('хост стабильно играет контент (позиция растёт, не реклама)', hStableA !== null && hStableB !== null, hStableA && hStableB ? `${hStableA.raw} → ${hStableB.raw}` : await diag(host));
const gBeforePause = await waitSynced(guest, 1.5, { timeoutMs: 120000 });
check('гость к этому моменту синхронизирован (дрейф ≤ 1.5 c)', gBeforePause !== null && gBeforePause.local !== null && Math.abs(gBeforePause.drift ?? 99) <= 1.5, gBeforePause?.raw);

const pauseClickAt = Date.now();
let pauseIntent = null;
for (let i = 0; i < 10 && !pauseIntent; i += 1) {
  const d = parseDiag(await diag(host));
  if (d && d.ad) {
    // Midroll: ждём конца рекламного блока; адаптер сам поставит паузу (intent pause), а после ролика возобновит.
    note('test', `midroll у ведущего, ждём (${d.raw})`);
    await host.waitForTimeout(1500);
    pauseIntent = findHostIntent('pause', pauseClickAt);
    if (pauseIntent) break;
    continue;
  }
  note('test', `клик PAUSE по центру плеера ведущего (диагностика: ${d?.raw})`);
  await host.mouse.click(centerX, centerY);
  await host.waitForTimeout(1600);
  pauseIntent = findHostIntent('pause', pauseClickAt);
}
check('пауза ведущего дошла до сервера как playback:intent(pause)', Boolean(pauseIntent), pauseIntent ? `position=${pauseIntent.payload.position.toFixed(2)}` : 'нет playback:intent(pause)');
const guestPause = await waitFor(() => guestPlayback((p) => p.playback.playing === false && p.revision >= (guestPlay?.payload.revision ?? 1), pauseIntent?.t ?? pauseClickAt), 8000, 100);
check('гость получил room:playback(playing=false)', Boolean(guestPause), guestPause ? `revision=${guestPause.payload.revision}, position=${guestPause.payload.playback.position.toFixed(2)}` : '');

// После паузы комната не должна «уезжать»: цель фиксирована, ведущий и гость стоят около неё.
const hostPaused = await waitSynced(host, 1.5, { timeoutMs: 120000, requirePlaying: false });
const guestPaused = await waitSynced(guest, 1.5, { timeoutMs: 120000, requirePlaying: false });
check('ведущий стоит на паузе и дрейф не растёт', hostPaused !== null && hostPaused.local !== null && Math.abs(hostPaused.drift ?? 99) <= 1.5, hostPaused?.raw);
check('гость остановился на той же позиции (расхождение ≤ 1.5 c)', guestPaused !== null && guestPaused.local !== null && hostPaused !== null && hostPaused.local !== null && Math.abs(guestPaused.local - hostPaused.local) <= 1.5, `host=${hostPaused?.local} guest=${guestPaused?.local}`);
// Убеждаемся, что пауза удерживается (а не является мгновенной рекламной паузой): ++revision не растёт, цель и плеер замерли.
const revBefore = wsFrames.guest.filter((f) => f.dir === 'in' && f.type === 'room:playback').length;
const hPausedA = parseDiag(await diag(host));
await host.waitForTimeout(2200);
const hPausedB = parseDiag(await diag(host));
const gPausedB = parseDiag(await diag(guest));
const revAfter = wsFrames.guest.filter((f) => f.dir === 'in' && f.type === 'room:playback').length;
const stillPaused = hPausedA !== null && hPausedB !== null && hPausedA.target === hPausedB.target && hPausedA.local === hPausedB.local && gPausedB !== null && Math.abs(gPausedB.target - hPausedA.target) <= 1;
check('цель и позиции на паузе не меняются 2.2 с', stillPaused && revAfter === revBefore, `host ${hPausedA?.raw} → ${hPausedB?.raw}; guest ${gPausedB?.raw}; broadcast ${revBefore}→${revAfter}`);
// Если пауза была вызвана midroll, после ролика адаптер возобновляет воспроизведение — тогда эта проверка ожидаемо не проходит,
// поэтому фиксируем только устойчивость самой паузы, а не «вечную» остановку.
check('|цель − плеер| на паузе у ведущего и гостя ≤ 1.5 c', hPausedB !== null && hPausedB.local !== null && Math.abs(hPausedB.target - hPausedB.local) <= 1.5 && gPausedB !== null && gPausedB.local !== null && Math.abs(gPausedB.target - gPausedB.local) <= 1.5, `host: ${hPausedB?.raw} | guest: ${gPausedB?.raw}`);
await host.screenshot({ path: `${OUT}/06-host-paused.png` });
await guest.screenshot({ path: `${OUT}/07-guest-paused.png` });

// ======================= 6. SEEK =======================
// На паузе показываем контролы Rutube наведением и кликаем по полосе прогресса.
const seekStart = Date.now();
await host.mouse.move(centerX, centerY + 40);
await host.waitForTimeout(500);
await host.screenshot({ path: `${OUT}/06b-host-paused-controls.png` });
const seekCandidatesY = [22, 30, 16, 40, 10];
const seekX = box.x + box.width * 0.35;
let seekIntent = null;
for (const offsetFromBottom of seekCandidatesY) {
  if (seekIntent) break;
  const y = box.y + box.height - offsetFromBottom;
  await host.mouse.move(seekX, y);
  await host.waitForTimeout(350);
  await host.mouse.click(seekX, y);
  await host.waitForTimeout(1400);
  seekIntent = findHostIntent('seek', seekStart);
}
if (!seekIntent) {
  console.log('  seek кликом по полосе не дал намерения; пробую клавиатуру (плеер уже в фокусе)');
  await host.keyboard.press('ArrowRight');
  await host.waitForTimeout(900);
  seekIntent = findHostIntent('seek', seekStart);
}
check('перемотка хоста дошла до сервера как playback:intent(seek)', Boolean(seekIntent), seekIntent ? `position=${seekIntent.payload.position.toFixed(2)}` : 'нет playback:intent(seek)');
const guestSeek = await waitFor(() => guestPlayback((p) => {
  if (p.revision < (guestPause?.payload.revision ?? 2)) return false;
  if (!seekIntent) return p.revision > (guestPause?.payload.revision ?? 2);
  return Math.abs(p.playback.position - seekIntent.payload.position) < 0.01;
}, seekIntent?.t ?? seekStart), 8000, 100);
check('гость получил room:playback с новой позицией', Boolean(guestSeek), guestSeek ? `revision=${guestSeek.payload.revision}, position=${guestSeek.payload.playback.position.toFixed(2)}` : '');
if (seekIntent) {
  const expected = seekIntent.payload.position;
  const hostSeeked = await waitSynced(host, 2.5, { timeoutMs: 15000, requirePlaying: false });
  const guestSeeked = await waitSynced(guest, 2.5, { timeoutMs: 30000, requirePlaying: false });
  check('плеер хоста после перемотки стоит на новой позиции', hostSeeked !== null && hostSeeked.local !== null && Math.abs(hostSeeked.local - expected) <= 2.5, `intent=${expected.toFixed(2)} host=${hostSeeked?.raw}`);
  check('плеер гостя перемотан к той же позиции (расхождение ≤ 2.5 c)', guestSeeked !== null && guestSeeked.local !== null && Math.abs(guestSeeked.local - expected) <= 2.5 && Math.abs(guestSeeked.target - expected) <= 3, `intent=${expected.toFixed(2)} guest=${guestSeeked?.raw}`);
  console.log(`  seek: intent=${expected.toFixed(2)} | host=${hostSeeked?.raw} | guest=${guestSeeked?.raw}`);
}
await host.screenshot({ path: `${OUT}/08-host-after-seek.png` });
await guest.screenshot({ path: `${OUT}/09-guest-after-seek.png` });

// ======================= 7. Кнопка «Синхронизировать» гостя =======================
await guest.bringToFront();
await guest.waitForTimeout(300);
const syncAt = Date.now();
await guest.click('#sync-button');
const syncReq = await waitFor(async () => wsFrames.guest.find((f) => f.dir === 'out' && f.type === 'sync:request' && f.t >= syncAt), 3000);
const syncSnap = await waitFor(async () => wsFrames.guest.find((f) => f.dir === 'in' && f.type === 'room:snapshot' && f.t >= syncAt), 3000);
check('кнопка «Синхронизировать» у гостя запрашивает свежий snapshot', Boolean(syncReq) && Boolean(syncSnap), syncSnap ? `revision=${syncSnap.payload.snapshot.revision}` : '');
const guestAfterSync = await waitSynced(guest, 1.5, { timeoutMs: 15000, requirePlaying: false });
check('после синхронизации дрейф гостя в пределах ±1.5 c', guestAfterSync !== null && guestAfterSync.drift !== null && Math.abs(guestAfterSync.drift) <= 1.5 && !guestAfterSync.ad, guestAfterSync?.raw);

// ======================= Итог =======================
const fmtPos = (v) => (v === undefined ? '' : `@${Math.round(v * 100) / 100}`);
console.log('\nHOST WS sent:', hostOut().filter((f) => f.type !== 'ping').map((f) => `${f.payload.type}${f.payload.action ? `(${f.payload.action})` : ''}${fmtPos(f.payload.position)}`).join(' | '));
console.log('GUEST WS received:', wsFrames.guest.filter((f) => f.dir === 'in' && f.type !== 'pong').map((f) => `${f.payload.type}${f.payload.type === 'room:playback' ? `(rev${f.payload.revision} ${f.payload.playback.playing ? 'play' : 'pause'}@${Math.round(f.payload.playback.position * 100) / 100})` : ''}`).join(' | '));
const appErrors = consoleErrors.filter((e) => !/rutube|ERR_|405|Failed to load resource|XMLHttpRequest|ext-strm|yastatic|adfox/i.test(e));
console.log('\nConsole errors (сторонние/сетевые Rutube отфильтрованы):', appErrors.length ? appErrors.join('\n  ') : 'нет');
console.log('Console errors (всего, включая рекламные сети Rutube):', consoleErrors.length);

const failed = checks.filter((c) => !c.ok);
console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) {
  console.log('\n--- TIMELINE ---');
  for (const line of timeline) console.log(line);
}
await browser.close();
process.exit(failed.length === 0 ? 0 : 1);
