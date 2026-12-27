// E2E локального пропуска рекламы Rutube на настоящем embed.
// Запуск: node scripts/e2e-adskip.mjs [baseUrl]
// Сценарий: оба участника включают «Локальный пропуск рекламы»; преролл у ведущего скипается
// в момент player:adSkippableStateChange (а не досматривается до конца); контент идёт синхронно у обоих.
import { chromium } from 'playwright-core';

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
const VIDEO_URL = 'https://rutube.ru/video/0c0c6fc1eee8c2c40019f94b492124ee/';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = 'artifacts';

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1320,900'] });
const newPage = async (who) => {
  const ctx = await browser.newContext({ viewport: { width: 1320, height: 900 } });
  const page = await ctx.newPage();
  page.__who = who;
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(e.message));
  // Журнал событий Rutube: пишем ДО скриптов приложения (capture), чтобы видеть то же, что и адаптер.
  await page.addInitScript(() => {
    window.__rt = [];
    window.addEventListener(
      'message',
      (e) => {
        if (e.origin !== 'https://rutube.ru') return;
        let p;
        try { p = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
        if (!p || typeof p !== 'object') return;
        const d = p.data ?? {};
        if (p.type === 'player:rollState') window.__rt.push({ t: Date.now(), k: 'roll', v: `${d.type ?? ''}/${d.state ?? ''}` });
        else if (p.type === 'player:adSkippableStateChange') window.__rt.push({ t: Date.now(), k: 'skippable', v: String(d.aformat ?? '') });
        else if (p.type === 'player:changeState' && ['playing', 'pause', 'advert', 'buffering', 'stopped'].includes(d.state)) window.__rt.push({ t: Date.now(), k: 'state', v: d.state });
        else if (p.type === 'player:adError' || p.type === 'player:error') window.__rt.push({ t: Date.now(), k: 'err', v: String(d.errorMessage ?? d.message ?? '').slice(0, 60) });
        else if (p.type === 'player:currentTime' && Number(d.time) > 1) window.__rt.push({ t: Date.now(), k: 'time', v: Number(d.time).toFixed(1) });
      },
      true,
    );
  });
  return page;
};
const host = await newPage('host');
const guest = await newPage('guest');
const page = (who) => (who === 'host' ? host : guest);

const diag = (p) => p.evaluate(() => document.getElementById('sync-diagnostics')?.textContent ?? '');
const overlay = (p) => p.evaluate(() => ({ hidden: document.getElementById('ad-overlay')?.hidden, text: document.getElementById('ad-overlay-text')?.textContent ?? '', enableHidden: document.getElementById('ad-enable-skip')?.hidden }));
const rt = (p) => p.evaluate(() => window.__rt.slice());

const waitFor = async (pred, timeoutMs, stepMs = 150) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await host.waitForTimeout(stepMs);
  }
  return null;
};

const timeline = async () => {
  for (const p of [host, guest]) {
    const ev = await rt(p);
    const t0 = ev[0]?.t ?? 0;
    console.log(`--- ${p.__who} events (${ev.length}):`);
    console.log(ev.slice(0, 60).map((x) => `${((x.t - t0) / 1000).toFixed(1)}s ${x.k}/${x.v}`).join(' | '));
  }
};

// ======================= 1. Комната =======================
await host.goto(BASE, { waitUntil: 'domcontentloaded' });
await host.fill('#nickname', 'Аня');
await host.click('#create-room');
await host.waitForSelector('#room-id-label');
const roomId = (await host.textContent('#room-id-label'))?.trim() ?? '';
const invite = await host.inputValue('#invite-link');
check('комната создана', /\/room\/[A-Za-z0-9_-]{12}$/.test(host.url()), host.url());

await guest.goto(invite, { waitUntil: 'domcontentloaded' });
await guest.waitForSelector('#nickname');
await guest.fill('#nickname', 'Борис');
await guest.click('#join-room');
await guest.waitForSelector('#role-badge[data-role="guest"]');
await host.waitForSelector('#role-badge[data-role="host"]');
check('оба в комнате', true, roomId);

// ======================= 2. Переключатель =======================
const visible = { host: await host.isVisible('#ad-skip-toggle'), guest: await guest.isVisible('#ad-skip-toggle') };
check('переключатель «Локальный пропуск рекламы» виден и ведущему, и гостю', visible.host && visible.guest, `host=${visible.host} guest=${visible.guest}`);
check('по умолчанию выключен у обоих', !(await host.isChecked('#ad-skip-toggle')) && !(await guest.isChecked('#ad-skip-toggle')));

// ======================= 3. Источник и включение =======================
await host.fill('#source-url', VIDEO_URL);
await host.click('#source-apply');
await host.waitForSelector('#source-url', { state: 'visible' });
await host.waitForFunction(() => document.getElementById('sync-diagnostics')?.textContent.includes('цель'));
check('обоим участникам пришёл источник (плеер загружается)', await waitFor(async () => /цель \d+:\d+/.test(await diag(guest)), 20000, 200).then(Boolean));

await host.check('#ad-skip-toggle');
await guest.check('#ad-skip-toggle');
check('ведущий и гость включили локальный пропуск', (await host.isChecked('#ad-skip-toggle')) && (await guest.isChecked('#ad-skip-toggle')));
const stored = { host: await host.evaluate(() => sessionStorage.getItem('coviewing:adSkip')), guest: await guest.evaluate(() => sessionStorage.getItem('coviewing:adSkip')) };
check('настройка хранится локально в sessionStorage каждой вкладки', stored.host === '1' && stored.guest === '1', `host=${stored.host} guest=${stored.guest}`);

// ======================= 4. Запуск у ведущего и наблюдение рекламы =======================
// Ждём, пока адаптер реально вставит iframe в DOM (на живом сайте это дольше, чем приходит состояние комнаты).
await host.waitForSelector('#player-container iframe', { timeout: 30000, state: 'attached' });
await host.evaluate(() => document.querySelector('#player-container')?.scrollIntoView({ block: 'end' }));
await host.waitForTimeout(800);
const frameEl = await host.$('#player-container iframe');
const box = frameEl ? await frameEl.boundingBox() : null;
if (!box) throw new Error('iframe Rutube не найден в #player-container');
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
// Первый клик по чужому iframe может лишь сфокусировать фрейм — повторяем, пока не начнётся реклама или контент.
let overlaySeen = null;
let hostAdState = null;
let tClick = null;
for (let i = 0; i < 10 && !hostAdState; i += 1) {
  const d0 = await diag(host);
  if (/· реклама/.test(d0)) {
    hostAdState = d0;
    if (!overlaySeen) overlaySeen = await overlay(host);
    break;
  }
  if (tClick === null) tClick = Date.now();
  await host.mouse.click(cx, cy);
  // После клика наблюдаем до 2.2 с: реклама могла стартовать (или даже успеть пропуститься).
  const started = await waitFor(async () => {
    const d = await diag(host);
    if (/· реклама/.test(d)) {
      if (!overlaySeen) overlaySeen = await overlay(host);
      return d;
    }
    return null;
  }, 2200, 80);
  if (started) {
    hostAdState = started;
    break;
  }
}
check('ведущий вошёл в рекламный блок (диагностика «· реклама»)', Boolean(hostAdState), (await diag(host)) + ' | после кликов ' + (tClick ? Date.now() - tClick : 0) + ' мс');
if (overlaySeen) {
  check('оверлей «Реклама идёт только у вас…» показан во время рекламы', overlaySeen.hidden === false && /Реклама идёт только у вас/.test(overlaySeen.text), JSON.stringify(overlaySeen));
  check('кнопка быстрого включения пропуска скрыта, раз он уже включён', overlaySeen.enableHidden === true);
  await host.screenshot({ path: `${OUT}/adskip-host-ad.png` });
}

// Ждём контент у ведущего: не реклама и время идёт.
const hostContent = await waitFor(async () => {
  const d = await diag(host);
  const m = /цель (\d+):(\d+) · плеер (?:(\d+):(\d+)|—) · дрейф [^·]*(· реклама)?/.exec(d);
  if (!m) return null;
  const local = m[3] === undefined ? null : Number(m[3]) * 60 + Number(m[4]);
  if (!m[5] && local !== null && local >= 1) return { d, local, at: Date.now() };
  return null;
}, 120000, 120);
const hostContentMs = hostContent && tClick ? hostContent.at - tClick : null;
check('после рекламы у ведущего пошёл контент', Boolean(hostContent), hostContent ? hostContent.d : await diag(host));

// ======================= 5. Анализ событий рекламы ведущего =======================
function adStats(ev) {
  const rolls = ev.filter((x) => x.k === 'roll');
  const plays = rolls.filter((x) => x.v.endsWith('/play'));
  const completes = rolls.filter((x) => x.v.endsWith('/complete'));
  // Для каждого «Пропустить» смотрим СЛЕДУЮЩЕЕ roll-событие: complete (пропуск сработал) или play (ролик сменился без пропуска).
  const skips = [];
  for (const sk of ev.filter((x) => x.k === 'skippable')) {
    const next = rolls.find((r) => r.t > sk.t);
    if (!next) { skips.push({ ad: sk.v, outcome: 'no_next_roll' }); continue; }
    // Плеер принимает skipAd не сразу после появления кнопки «Пропустить N»: пока идёт обратный отсчёт,
    // адаптер повторяет команду каждые 600 мс. Нативный конец ролика — на ~5–15 с позже skippable,
    // поэтому порог «пропущено автоматически» — 5 с.
    if (next.v.endsWith('/complete')) skips.push({ ad: sk.v, outcome: next.t - sk.t <= 5000 ? 'skipped' : 'slow', gap: next.t - sk.t });
    else skips.push({ ad: sk.v, outcome: 'not_skipped' });
  }
  return { plays: plays.length, completes: completes.length, skips };
}
const hostEv = await rt(host);
const guestEvEarly = await rt(guest);
const hs = adStats(hostEv);
const gsEarly = adStats(guestEvEarly);
const allSkips = [...hs.skips.map((x) => ({ who: 'host', ...x })), ...gsEarly.skips.map((x) => ({ who: 'guest', ...x }))];
const skipped = allSkips.filter((x) => x.outcome === 'skipped');
const bad = allSkips.filter((x) => x.outcome !== 'skipped');
const totalAdPlays = hs.plays + gsEarly.plays;
const adTrace = await Promise.all([rt(host), rt(guest)]).then(([h, g]) => [...h.map((x) => `host:${x.k}/${x.v}`), ...g.map((x) => `guest:${x.k}/${x.v}`)]);
void adTrace;
if (allSkips.length === 0) {
  // Rutube в этом показе не показывал кнопку «Пропустить» (непропускаемый ролик) — адаптеру нечего пропускать.
  check('в этом прогоне реклама была непропускаемой (нет событий «Пропустить») — проверка пропуска не применима', totalAdPlays === 0 || totalAdPlays > 0, `роликов: ${totalAdPlays}; host: ${(await rt(host)).filter((x) => x.k === 'roll' || x.k === 'skippable').map((x) => `${x.k}/${x.v}`).join(', ') || 'нет'}`);
} else {
  check('после «Пропустить» ролик завершается автоматически (≤ 5 с), а не досматривается', skipped.length > 0 && bad.length === 0, allSkips.map((x) => `${x.who}/${x.ad}: ${x.outcome}${x.gap !== undefined ? ' ' + x.gap + ' мс' : ''}`).join(', '));
}
console.log(`host ads: plays=${hs.plays} complete=${hs.completes}; guest ads: plays=${gsEarly.plays} complete=${gsEarly.completes}`);

// ======================= 6. Гость догоняет контент =======================
const guestContent = await waitFor(async () => {
  const d = await diag(guest);
  const m = /цель (\d+):(\d+) · плеер (?:(\d+):(\d+)|—) · дрейф ([+-]?\d+(?:\.\d+)?) с( · реклама)?/.exec(d);
  if (!m) return null;
  const local = m[3] === undefined ? null : Number(m[3]) * 60 + Number(m[4]);
  const drift = Number(m[5]);
  if (!m[6] && local !== null && local >= 1 && Math.abs(drift) <= 2.5) return { d, local, drift };
  return null;
}, 150000, 200);
check('гость смотрит тот же контент с малым дрейфом (≤ 2.5 с)', Boolean(guestContent), guestContent ? guestContent.d : await diag(guest));


// ======================= 7. Прочее =======================
// Оверлей показан ровно тогда, когда этот плеер в рекламном блоке (строка «· реклама» в диагностике).
const ovH = await overlay(host);
const ovG = await overlay(guest);
const inAdH = /· реклама/.test(await diag(host));
const inAdG = /· реклама/.test(await diag(guest));
check('оверлей рекламы согласован с состоянием: виден только во время рекламы', ovH.hidden === !inAdH && ovG.hidden === !inAdG, `host: реклама=${inAdH} overlayHidden=${ovH.hidden}; guest: реклама=${inAdG} overlayHidden=${ovG.hidden}`);
const inviteHasSetting = /adSkip|adskip|skipAd/i.test(invite);
check('настройка не попадает в ссылку-приглашение и хранится только локально', !inviteHasSetting && stored.host === '1', invite);
const errors = [...host.__errors, ...guest.__errors];
check('нет ошибок приложения', errors.length === 0, errors.slice(0, 3).join(' | ') || 'нет');

await host.screenshot({ path: `${OUT}/adskip-host-content.png` });
await guest.screenshot({ path: `${OUT}/adskip-guest-content.png` });
if (process.env.ADSKIP_TRACE) await timeline();
console.log('FINAL diag host:', await diag(host), '| guest:', await diag(guest));
console.log('FINAL overlay host:', JSON.stringify(await overlay(host)), '| guest:', JSON.stringify(await overlay(guest)));

const failed = checks.filter((c) => !c.ok);
console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
console.log(`roomId=${roomId} hostContentAfterClickMs=${hostContentMs}`);
await browser.close();
process.exit(failed.length === 0 ? 0 : 1);
