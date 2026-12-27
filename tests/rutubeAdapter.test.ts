import assert from 'node:assert/strict';
import test from 'node:test';
import { RutubeAdapter, type RutubeEnvironment } from '../src/client/players/RutubeAdapter';
import { RUTUBE_ORIGIN, type Source } from '../src/shared/protocol';

const VIDEO_ID = '0c0c6fc1eee8c2c40019f94b492124ee';
const SOURCE: Source = { provider: 'rutube', videoId: VIDEO_ID };

type Posted = { message: unknown; targetOrigin: string };

/** Фейковый iframe: запоминает postMessage и отправителя, умеет отвечать «из Rutube». */
class FakeIframe {
  readonly tagName = 'IFRAME';
  title = '';
  src = '';
  readonly attrs: Record<string, string> = {};
  readonly posted: Posted[] = [];
  removed = false;
  readonly contentWindow: { postMessage: (message: unknown, targetOrigin: string) => void };
  constructor() {
    this.contentWindow = {
      postMessage: (message, targetOrigin) => {
        this.posted.push({ message: JSON.parse(String(message)), targetOrigin });
      },
    };
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  remove(): void {
    this.removed = true;
  }
  onPosted(listener: (command: { type: string; data: Record<string, unknown> }, targetOrigin: string) => void): void {
    const original = this.contentWindow.postMessage;
    this.contentWindow.postMessage = (message, targetOrigin) => {
      original(message, targetOrigin);
      listener(this.posted[this.posted.length - 1]?.message as { type: string; data: Record<string, unknown> }, targetOrigin);
    };
  }
}

function setup(options: { autoRespondPlay?: boolean; skipRetryMs?: number; skipRetryWindowMs?: number } = {}) {
  let now = 0;
  let windowListener: ((event: MessageEvent) => void) | null = null;
  let iframe: FakeIframe | null = null;
  const container = {
    children: [] as FakeIframe[],
    appendChild(node: FakeIframe) {
      this.children.push(node);
      return node;
    },
    replaceChildren() {
      this.children = [];
    },
  };
  const env: RutubeEnvironment = {
    createIframe: () => {
      iframe = new FakeIframe();
      if (options.autoRespondPlay) {
        iframe.onPosted((command) => {
          if (command.type === 'player:play') queueMicrotask(() => deliver({ type: 'player:changeState', data: { state: 'playing' } }));
          if (command.type === 'player:pause') queueMicrotask(() => deliver({ type: 'player:changeState', data: { state: 'paused' } }));
        });
      }
      return iframe as unknown as HTMLIFrameElement;
    },
    addWindowListener: (listener) => {
      windowListener = listener;
      return () => {
        windowListener = null;
      };
    },
    now: () => now,
  };
  function deliver(data: unknown, opts: { origin?: string; source?: unknown } = {}): void {
    if (!windowListener) return;
    const event = {
      data: typeof data === 'string' ? data : JSON.stringify(data),
      origin: opts.origin ?? RUTUBE_ORIGIN,
      source: 'source' in opts ? opts.source : iframe?.contentWindow ?? null,
    } as MessageEvent;
    windowListener(event);
  }
  const adapter = new RutubeAdapter(env, { readyTimeoutMs: 500, skipRetryMs: options.skipRetryMs, skipRetryWindowMs: options.skipRetryWindowMs });
  return {
    adapter,
    container: container as unknown as HTMLElement,
    get iframe() {
      return iframe;
    },
    deliver,
    advance(ms: number) {
      now += ms;
    },
  };
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('mount: строит только официальный embed URL и безопасный iframe', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  assert.equal(t.iframe?.src, `https://rutube.ru/play/embed/${VIDEO_ID}`);
  assert.equal(t.iframe?.attrs.allow, 'clipboard-write; autoplay; fullscreen; picture-in-picture');
  assert.ok('allowfullscreen' in (t.iframe?.attrs ?? {}));
  assert.equal(t.iframe?.title, 'Плеер Rutube');
  // До player:ready управлять плеером нельзя: play() молча игнорируется.
  await t.adapter.play();
  assert.equal(t.iframe?.posted.length, 0);
  t.deliver({ type: 'player:ready', data: { videoId: VIDEO_ID, playerId: 'video_frame' } });
  await ready;
  assert.equal(t.adapter.isReady, true);

  await t.adapter.play();
  await t.adapter.pause();
  await t.adapter.seek(61.5);
  assert.deepEqual(t.iframe?.posted, [
    { message: { type: 'player:play', data: {} }, targetOrigin: RUTUBE_ORIGIN },
    { message: { type: 'player:pause', data: {} }, targetOrigin: RUTUBE_ORIGIN },
    { message: { type: 'player:setCurrentTime', data: { time: 61.5 } }, targetOrigin: RUTUBE_ORIGIN },
  ]);
  t.adapter.destroy();
});

test('mount: если player:ready не пришёл вовремя — промис отклоняется', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  await assert.rejects(ready, /не ответил/);
  assert.equal(t.adapter.isReady, false);
  t.adapter.destroy();
});

test('mount: неверный провайдер отклоняется синхронно без создания iframe', async () => {
  const t = setup();
  await assert.rejects(t.adapter.mount(t.container, { provider: 'rutube', videoId: 'bad' }), /Некорректный/);
  assert.equal(t.iframe, null);
});

test('принимает сообщения только от своего iframe и только с https://rutube.ru', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  // Чужой origin — игнорируем, даже если source совпадает.
  t.deliver({ type: 'player:ready', data: {} }, { origin: 'https://evil.example' });
  t.deliver({ type: 'player:ready', data: {} }, { origin: 'http://rutube.ru' });
  // Чужой source с правильным origin — игнорируем.
  t.deliver({ type: 'player:ready', data: {} }, { source: {} });
  // Мусор — игнорируем.
  t.deliver('not json');
  t.deliver(123);
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } }, { origin: 'https://evil.example' });
  assert.equal(t.adapter.isReady, false);
  assert.equal(t.adapter.getTime(), null);
  assert.equal(t.adapter.isPaused(), null);

  t.deliver({ type: 'player:ready', data: { videoId: VIDEO_ID } });
  await ready;
  assert.equal(t.adapter.isReady, true);
  t.adapter.destroy();
});

test('нормализует события: play, pause, seek, ended, реклама', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;

  const events: string[] = [];
  for (const name of ['play', 'pause', 'seek', 'ended', 'ad-start', 'ad-end', 'duration'] as const) {
    t.adapter.on(name, () => events.push(name));
  }

  t.deliver({ type: 'player:currentTime', data: { time: 10 } });
  assert.equal(t.adapter.getTime(), 10);
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(t.adapter.isPaused(), false);
  t.advance(2000);
  // Между сообщениями currentTime позиция интерполируется по локальным часам.
  assert.equal(t.adapter.getTime(), 12);
  t.deliver({ type: 'player:currentTime', data: { time: 12.1 } });
  assert.equal(t.adapter.getTime(), 12.1);

  // Плавное течение времени — не перемотка.
  t.advance(500);
  t.deliver({ type: 'player:currentTime', data: { time: 12.6 } });
  assert.ok(!events.includes('seek'));

  // Скачок времени — нативная перемотка плеером.
  t.deliver({ type: 'player:currentTime', data: { time: 90 } });
  assert.ok(events.includes('seek'));
  assert.equal(t.adapter.getTime(), 90);

  // Пауза фиксирует время: дальнейший ход локальных часов его не меняет.
  // Реальный Rutube присылает state:'pause'.
  t.deliver({ type: 'player:changeState', data: { state: 'pause' } });
  assert.equal(t.adapter.isPaused(), true);
  t.advance(5000);
  assert.equal(t.adapter.getTime(), 90);

  // seek() оптимистично двигает время и не даёт ложного «seek» до ответа плеера.
  events.length = 0;
  await t.adapter.seek(150);
  assert.equal(t.adapter.getTime(), 150);
  t.advance(1000);
  t.deliver({ type: 'player:currentTime', data: { time: 150.2 } });
  assert.ok(!events.includes('seek'));

  t.deliver({ type: 'player:durationChange', data: { duration: 600 } });
  assert.equal(t.adapter.getDuration(), 600);

  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.ok(events.includes('play'));
  events.length = 0;
  t.deliver({ type: 'player:playComplete', data: {} });
  t.deliver({ type: 'player:changeState', data: { state: 'stopped' } });
  assert.deepEqual(events, ['ended']);
  assert.equal(t.adapter.isPaused(), true);
  // Новый запуск после завершения снова даёт событие play.
  const fresh = setup();
  const r = fresh.adapter.mount(fresh.container, SOURCE);
  fresh.deliver({ type: 'player:ready', data: {} });
  await r;
  let freshPlays = 0;
  fresh.adapter.on('play', () => (freshPlays += 1));
  fresh.deliver({ type: 'player:playComplete', data: {} });
  fresh.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(freshPlays, 1);
  fresh.adapter.destroy();
  t.adapter.destroy();
});

test('реклама: ad-start/ad-end, во время рекламы плеер заблокирован и время не плывёт', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  const events: string[] = [];
  for (const name of ['ad-start', 'ad-end', 'play', 'pause'] as const) t.adapter.on(name, () => events.push(name));

  // Последовательность как в реальном потоке Rutube: advert → buffering → pause → rollState play.
  t.deliver({ type: 'player:currentTime', data: { time: 5 } });
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  assert.equal(t.adapter.isBlocked(), true);
  t.deliver({ type: 'player:changeState', data: { state: 'buffering' } });
  t.deliver({ type: 'player:changeState', data: { state: 'pause' } });
  assert.ok(!events.includes('pause'), 'рекламная пауза не должна транслироваться как пауза контента');
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  assert.deepEqual(events, ['ad-start']);
  assert.equal(t.adapter.isBlocked(), true);
  t.advance(15000);
  assert.equal(t.adapter.getTime(), 5, 'во время рекламы время контента не должно интерполироваться');
  // Конец рекламы по реальному потоку Rutube: rollState complete → завершающий advert → playing.
  // Блокировка снимается в момент playing: ad-end ровно один раз (до play), затем play.
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'complete' } });
  assert.equal(t.adapter.isBlocked(), true, 'до перехода в playing плеер ещё в рекламном блоке');
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  assert.equal(t.adapter.isBlocked(), true, 'завершающий advert — часть рекламного блока');
  assert.deepEqual(events, ['ad-start']);
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(t.adapter.isBlocked(), false);
  assert.equal(t.adapter.isPaused(), false, 'в момент ad-end плеер уже играет');
  assert.deepEqual(events, ['ad-start', 'ad-end', 'play'], 'ad-end приходит до play, чтобы play хоста не был принят за эхо');
  // Новое время контента после рекламы принимается без ложного seek.
  t.deliver({ type: 'player:currentTime', data: { time: 5.3 } });
  assert.ok(!events.includes('pause'));

  // Второй рекламный блок (midroll): advert → pause → play → complete → advert → playing.
  events.length = 0;
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  assert.equal(t.adapter.isBlocked(), true, 'новый рекламный блок снова блокирует плеер');
  t.deliver({ type: 'player:changeState', data: { state: 'pause' } });
  assert.ok(!events.includes('pause'), 'пауза перед роликом не транслируется');
  t.deliver({ type: 'player:rollState', data: { type: 'midroll201', state: 'play' } });
  t.deliver({ type: 'player:rollState', data: { type: 'midroll201', state: 'complete' } });
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.deepEqual(events, ['ad-start', 'ad-end', 'play']);
  assert.equal(t.adapter.isBlocked(), false);
  t.adapter.destroy();
});

test('реклама без предварительного advert: блокировка с rollState play', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  let ended = 0;
  let plays = 0;
  t.adapter.on('ad-end', () => (ended += 1));
  t.adapter.on('play', () => (plays += 1));
  t.deliver({ type: 'player:currentTime', data: { time: 2 } });
  t.deliver({ type: 'player:rollState', data: { type: 'midroll201', state: 'play' } });
  assert.equal(t.adapter.isBlocked(), true);
  t.deliver({ type: 'player:rollState', data: { type: 'midroll201', state: 'complete' } });
  // Повторный complete без нового play не даёт второго ad-end после перехода в playing.
  t.deliver({ type: 'player:rollState', data: { type: 'midroll201', state: 'complete' } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(ended, 1);
  assert.equal(plays, 1);
  assert.equal(t.adapter.isBlocked(), false);
  t.adapter.destroy();
});

test('ложная тревога рекламы: advert + adError без ролика не блокирует контент навсегда', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  let adStarts = 0;
  let adEnds = 0;
  t.adapter.on('ad-start', () => (adStarts += 1));
  t.adapter.on('ad-end', () => (adEnds += 1));
  t.deliver({ type: 'player:currentTime', data: { time: 5 } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  t.advance(1000);
  // Реальный поток Rutube: advert → adError, ролика нет (rollState play не пришёл), контент идёт дальше.
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:adError', data: {} });
  assert.equal(adStarts, 0, 'ad-start не эмитится без реального ролика');
  assert.equal(adEnds, 0);
  t.advance(1000);
  t.deliver({ type: 'player:currentTime', data: { time: 7 } });
  assert.equal(t.adapter.isBlocked(), false, 'ложная реклама снята, плеер не заблокирован');
  assert.equal(t.adapter.isPaused(), false, 'контент продолжает играть');
  assert.ok(Math.abs((t.adapter.getTime() ?? 0) - 7) < 0.2);
  // Настоящая реклама после этого всё ещё распознаётся.
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:rollState', data: { type: 'midroll1', state: 'play' } });
  assert.equal(t.adapter.isBlocked(), true);
  assert.equal(adStarts, 1);
  t.adapter.destroy();
});

test('локальный пропуск рекламы: выключен по умолчанию и ничего не шлёт на adSkippableStateChange', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  assert.equal(t.adapter.isAdSkipEnabled, false);
  assert.equal(t.iframe?.posted.filter((p) => (p.message as { type: string }).type === 'player:skipAd').length, 0);
  // Включили уже после появления кнопки — команда уходит сразу же.
  t.adapter.setAdSkipEnabled(true);
  const skips = t.iframe?.posted.filter((p) => (p.message as { type: string }).type === 'player:skipAd') ?? [];
  assert.equal(skips.length, 1);
  assert.equal(skips[0]?.targetOrigin, RUTUBE_ORIGIN);
  t.adapter.destroy();
});

test('локальный пропуск рекламы: до adSkippableStateChange skipAd не шлётся, после complete повторов нет', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  t.adapter.setAdSkipEnabled(true);
  // Реклама идёт, но кнопка «Пропустить» ещё не появилась: команда игнорируется плеером — не шлём.
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.iframe?.posted.length, 0, 'до adSkippableStateChange команд нет');
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  const skipCount = () => t.iframe?.posted.filter((p) => (p.message as { type: string }).type === 'player:skipAd').length ?? 0;
  assert.equal(skipCount(), 1);
  // Ролик завершился (как в реальном потоке: complete → advert → playing).
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'complete' } });
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  // Если плеер повторно пришлёт adSkippableStateChange после конца ролика — это не новый ролик, не шлём.
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  assert.equal(skipCount(), 1, 'после завершения ролика skipAd больше не отправляется');
  assert.equal(t.adapter.isBlocked(), false);
  t.adapter.destroy();
});

test('локальный пропуск рекламы: пока ролик идёт, skipAd повторяется в пределах окна, затем прекращается', async () => {
  // Короткие таймеры: повтор каждые 40 мс, окно 160 мс (в бою 600 мс / 30 с).
  const t = setup({ skipRetryMs: 40, skipRetryWindowMs: 160 });
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  t.adapter.setAdSkipEnabled(true);
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  const skipCount = () => t.iframe?.posted.filter((p) => (p.message as { type: string }).type === 'player:skipAd').length ?? 0;
  assert.equal(skipCount(), 1, 'первая команда сразу после события');
  // Плеер молчит (как в живом Rutube с обратным отсчётом «Пропустить N») — команда повторяется.
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(skipCount() >= 2, 'после skipRetryMs ушла повторная команда');
  // Выключили настройку — повторы прекращаются.
  t.adapter.setAdSkipEnabled(false);
  const frozen = skipCount();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(skipCount(), frozen, 'после выключения настройки повторов нет');
  // Прошло больше skipRetryWindowMs (160 мс с момента события) — даже после повторного включения
  // адаптер больше не шлёт skipAd для этого ролика, чтобы не спамить плеер до конца длинной рекламы.
  await new Promise((r) => setTimeout(r, 220));
  t.adapter.setAdSkipEnabled(true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(skipCount(), frozen, 'после окна skipRetryWindowMs новых попыток нет');
  t.adapter.destroy();
});

test('локальный пропуск рекламы: повтор прекращается, как только ролик завершился', async () => {
  const t = setup({ skipRetryMs: 30 });
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  t.adapter.setAdSkipEnabled(true);
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  const skipCount = () => t.iframe?.posted.filter((p) => (p.message as { type: string }).type === 'player:skipAd').length ?? 0;
  assert.equal(skipCount(), 1);
  // Ролик завершился (complete → advert → playing) — таймер повтора снят.
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'complete' } });
  t.deliver({ type: 'player:changeState', data: { state: 'advert' } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(skipCount(), 1, 'после завершения ролика повторов нет');
  t.adapter.destroy();
});

test('локальный пропуск рекламы: destroy снимает таймер повтора', async () => {
  const t = setup({ skipRetryMs: 30 });
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  t.adapter.setAdSkipEnabled(true);
  t.deliver({ type: 'player:rollState', data: { type: 'preroll1', state: 'play' } });
  t.deliver({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll1' } });
  const frame = t.iframe;
  const before = frame?.posted.length ?? 0;
  t.adapter.destroy();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(frame?.posted.length ?? 0, before, 'после destroy новых skipAd нет');
});

test('destroy: снимает слушатели, удаляет iframe, убирает обработчики событий', async () => {
  const t = setup();
  const ready = t.adapter.mount(t.container, SOURCE);
  t.deliver({ type: 'player:ready', data: {} });
  await ready;
  let plays = 0;
  t.adapter.on('play', () => (plays += 1));
  const frame = t.iframe;
  // Повторный mount пересоздаёт iframe, не оставляя старых подписок.
  const ready2 = t.adapter.mount(t.container, SOURCE);
  assert.equal(frame?.removed, true);
  assert.equal(frame?.posted.length, 0, 'старый iframe не должен получать команды после destroy');
  t.deliver({ type: 'player:ready', data: {} });
  await ready2;
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  t.deliver({ type: 'player:changeState', data: { state: 'playing' } });
  assert.equal(plays, 0, 'обработчики, подписанные до destroy, должны быть сняты');
  t.adapter.destroy();
  await wait(0);
});
