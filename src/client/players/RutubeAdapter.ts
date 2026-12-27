import { RUTUBE_ORIGIN, type Source } from '../../shared/protocol';
import { buildRutubeEmbedUrl, isRutubeOrigin } from '../../shared/rutube';
import type { PlayerAdapter, PlayerEvent, PlayerEventHandler } from './PlayerAdapter';
import { classifyRutubeMessage, encodeRutubeCommand, type RutubeCommand } from './rutubeProtocol';

/**
 * Окружение, через которое адаптер общается с браузером.
 * Инжектируется, чтобы адаптер можно было проверять в Node без настоящего DOM.
 */
export type RutubeEnvironment = {
  createIframe(): HTMLIFrameElement;
  addWindowListener(listener: (event: MessageEvent) => void): () => void;
  /** Монотонное время, мс (для интерполяции позиции). */
  now(): number;
};

export function browserEnvironment(): RutubeEnvironment {
  return {
    createIframe: () => document.createElement('iframe'),
    addWindowListener: (listener) => {
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
    now: () => performance.now(),
  };
}

const SEEK_JUMP_THRESHOLD_SEC = 1.5;
/** Как часто повторять skipAd, пока идёт ролик: кнопка «Пропустить N» появляется раньше, чем плеер принимает команду. */
const SKIP_RETRY_MS = 600;
/** Сколько всего повторять попытки на один ролик, прежде чем признать, что плеер не поддерживает пропуск. */
const SKIP_RETRY_WINDOW_MS = 30_000;
const ALL_EVENTS: PlayerEvent[] = ['ready', 'play', 'pause', 'seek', 'ended', 'duration', 'ad-start', 'ad-end', 'error'];

/**
 * Адаптер официального Embed API Rutube.
 * - Строит URL только сам: https://rutube.ru/play/embed/<videoId>.
 * - Команды шлёт через iframe.contentWindow.postMessage(..., 'https://rutube.ru').
 * - Слушает только сообщения от своего iframe и только с origin https://rutube.ru.
 * - Не читает DOM чужого iframe и не вставляет произвольный HTML/JS.
 */
export class RutubeAdapter implements PlayerAdapter {
  readonly kind = 'rutube';
  private readonly env: RutubeEnvironment;
  private readonly readyTimeoutMs: number;
  /** Локальная настройка устройства: пропускать рекламные ролики, когда плеер разрешит пропуск. */
  private adSkipEnabled: boolean;
  /** Плеер сообщил, что у текущего ролика появилась кнопка «Пропустить» (player:adSkippableStateChange). */
  private adSkippable = false;
  /** Момент (Date.now), когда плеер впервые разрешил пропуск текущего ролика. */
  private skipStartedAt: number | null = null;
  private skipRetry: ReturnType<typeof setTimeout> | null = null;
  private readonly skipRetryMs: number;
  private readonly skipRetryWindowMs: number;
  private iframe: HTMLIFrameElement | null = null;
  private removeWindowListener: (() => void) | null = null;
  private readonly listeners = new Map<PlayerEvent, Set<PlayerEventHandler>>();
  private ready = false;
  /** Идёт рекламный ролик (rollState play..complete). */
  private inAd = false;
  /** Авторитетное состояние контента по последнему changeState: true — играет. */
  private playState = false;
  /** Плеер в рекламном режиме (changeState advert), включая паузы между роликами. */
  private inAdvertState = false;
  /** Пришёл rollState complete: рекламный блок закончен, даже если следом идёт ещё один advert. */
  private adRollComplete = false;
  private endedEmitted = false;
  private lastTime: number | null = null;
  private lastTimeAt = 0;
  private duration: number | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;

  constructor(
    env: RutubeEnvironment = browserEnvironment(),
    options: { readyTimeoutMs?: number; adSkipEnabled?: boolean; skipRetryMs?: number; skipRetryWindowMs?: number } = {},
  ) {
    this.env = env;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
    this.adSkipEnabled = options.adSkipEnabled === true;
    this.skipRetryMs = options.skipRetryMs ?? SKIP_RETRY_MS;
    this.skipRetryWindowMs = options.skipRetryWindowMs ?? SKIP_RETRY_WINDOW_MS;
    for (const event of ALL_EVENTS) this.listeners.set(event, new Set());
  }

  get isReady(): boolean {
    return this.ready;
  }

  get embedSrc(): string | null {
    return this.iframe?.src ?? null;
  }

  mount(container: HTMLElement, source: Source): Promise<void> {
    if (source.provider !== 'rutube') return Promise.reject(new Error('RutubeAdapter поддерживает только источник rutube'));
    this.destroy();

    let embedUrl: string;
    try {
      embedUrl = buildRutubeEmbedUrl(source.videoId);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('Некорректный источник Rutube'));
    }

    const iframe = this.env.createIframe();
    iframe.title = 'Плеер Rutube';
    iframe.setAttribute('allow', 'clipboard-write; autoplay; fullscreen; picture-in-picture');
    iframe.setAttribute('allowfullscreen', '');
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('referrerpolicy', 'origin');
    this.iframe = iframe;

    const promise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    // Подписка на window — до установки src, чтобы не потерять player:ready.
    this.removeWindowListener = this.env.addWindowListener((event) => this.handleMessage(event));
    container.appendChild(iframe);
    iframe.src = embedUrl;

    this.readyTimer = setTimeout(() => {
      if (this.ready) return;
      const reject = this.rejectReady;
      this.resolveReady = null;
      this.rejectReady = null;
      reject?.(new Error('Плеер Rutube не ответил за отведённое время'));
    }, this.readyTimeoutMs);

    return promise;
  }

  async play(): Promise<void> {
    this.post({ type: 'player:play', data: {} });
  }

  async pause(): Promise<void> {
    this.post({ type: 'player:pause', data: {} });
  }

  async seek(seconds: number): Promise<void> {
    const time = Math.max(0, seconds);
    if (!Number.isFinite(time)) return;
    this.post({ type: 'player:setCurrentTime', data: { time } });
    // Оптимистично считаем, что плеер уже в новой точке: иначе тик синхронизации
    // успеет увидеть старую позицию и отправит повторный seek.
    this.lastTime = time;
    this.lastTimeAt = this.env.now();
    this.endedEmitted = false;
  }

  getTime(): number | null {
    if (this.lastTime === null) return null;
    if (!this.playState || this.inAd) return this.lastTime;
    return this.lastTime + (this.env.now() - this.lastTimeAt) / 1000;
  }

  isPaused(): boolean | null {
    if (!this.ready) return null;
    return !this.playState;
  }

  getDuration(): number | null {
    return this.duration;
  }

  isBlocked(): boolean {
    return this.inAd || this.inAdvertState;
  }

  /**
   * Локальный пропуск рекламы. Настройка хранится только в этом браузере и не уходит в комнату:
   * адаптер сам перестаёт ждать ролик, как только плеер пришлёт adSkippableStateChange (есть кнопка «Пропустить»).
   */
  setAdSkipEnabled(enabled: boolean): void {
    this.adSkipEnabled = enabled;
    if (enabled) {
      this.maybeSkipAd();
    } else if (this.skipRetry !== null) {
      clearTimeout(this.skipRetry);
      this.skipRetry = null;
    }
  }

  get isAdSkipEnabled(): boolean {
    return this.adSkipEnabled;
  }

  on(event: PlayerEvent, handler: PlayerEventHandler): () => void {
    const set = this.listeners.get(event);
    if (!set) return () => undefined;
    set.add(handler);
    return () => set.delete(handler);
  }

  destroy(): void {
    this.removeWindowListener?.();
    this.removeWindowListener = null;
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.resolveReady = null;
    const pendingReject = this.rejectReady;
    this.rejectReady = null;
    pendingReject?.(new Error('Плеер был перемонтирован до готовности'));
    if (this.iframe) {
      try {
        this.iframe.remove();
      } catch {
        // iframe мог быть уже удалён из DOM
      }
      this.iframe = null;
    }
    this.ready = false;
    this.playState = false;
    this.inAd = false;
    this.inAdvertState = false;
    this.adRollComplete = false;
    this.endedEmitted = false;
    this.lastTime = null;
    this.lastTimeAt = 0;
    this.duration = null;
    this.resetSkipState();
    for (const set of this.listeners.values()) set.clear();
  }

  private emit(event: PlayerEvent): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        handler();
      } catch (error) {
        console.error('[RutubeAdapter] handler error', error);
      }
    }
  }

  private post(command: RutubeCommand): void {
    // По документации Rutube команды play/pause/setCurrentTime валидны только после player:ready.
    if (!this.ready) return;
    const target = this.iframe?.contentWindow;
    if (!target) return;
    target.postMessage(encodeRutubeCommand(command.type, command.data), RUTUBE_ORIGIN);
  }

  private handleMessage(event: MessageEvent): void {
    const frame = this.iframe;
    if (!frame || event.source !== frame.contentWindow) return;
    if (!isRutubeOrigin(event.origin)) return;
    if (typeof event.data !== 'string' && typeof event.data !== 'object') return;

    const parsed = classifyRutubeMessage(event.data);
    switch (parsed.kind) {
      case 'ready': {
        if (this.ready) break;
        this.ready = true;
        if (this.readyTimer !== null) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        const resolve = this.resolveReady;
        this.resolveReady = null;
        this.rejectReady = null;
        this.emit('ready');
        resolve?.();
        break;
      }
      case 'state': {
        if (parsed.state === 'playing') {
          this.endedEmitted = false;
          this.adRollComplete = false;
          // Сначала снимаем рекламную блокировку (ad-end видит уже актуальный playState),
          // затем сообщаем о запуске контента: play хоста не должен теряться как эхо рекламы.
          if (this.inAd || this.inAdvertState) this.endAd();
          this.playState = true;
          this.lastTimeAt = this.env.now();
          this.emit('play');
        } else if (parsed.state === 'paused') {
          this.captureTime();
          // Во время рекламного блока (advert/ролик) пауза контента не транслируется и не меняет
          // статус воспроизведения: иначе хост «потеряется» и после рекламы не будет play для возобновления.
          if (!this.inAd && !this.inAdvertState) {
            this.playState = false;
            this.emit('pause');
          }
        } else if (parsed.state === 'stopped') {
          this.playState = false;
          this.emitEnded();
        } else if (parsed.state === 'advert') {
          // advert перед стартом ролика — начало рекламного блока; advert после rollState complete
          // (или сразу после advert без нового play) — лишь завершающий сигнал, контент уже идёт.
          // advert во время уже идущего ролика — часть того же блока.
          if (!this.inAdvertState && !this.adRollComplete && !this.inAd) {
            this.inAdvertState = true;
            this.captureTime();
          }
        } else if (parsed.state === 'buffering') {
          this.captureTime();
        }
        break;
      }
      case 'time': {
        // Ложная тревога рекламы: пришёл changeState advert, но ролик не начался (adError без rollState play),
        // а контент продолжает присылать currentTime. Возвращаем контентное состояние без события play.
        if (this.inAdvertState && !this.inAd) {
          this.inAdvertState = false;
          this.adRollComplete = false;
        }
        const expected = this.getTime();
        const jumped = expected !== null && !this.inAd && Math.abs(parsed.time - expected) > SEEK_JUMP_THRESHOLD_SEC;
        this.lastTime = parsed.time;
        this.lastTimeAt = this.env.now();
        // Перемотка нативными контролами Rutube: плеер не шлёт отдельного события seek.
        if (jumped) this.emit('seek');
        break;
      }
      case 'duration': {
        this.duration = parsed.duration;
        this.emit('duration');
        break;
      }
      case 'ad': {
        if (parsed.state === 'play') {
          if (!this.inAd) {
            this.captureTime();
            this.inAd = true;
            this.inAdvertState = true;
            this.adRollComplete = false;
            this.resetSkipState();
            this.emit('ad-start');
          }
        } else {
          // rollState complete: ролик закончен, но плеер ещё может прислать финальный advert
          // и только затем playing. Блокировка снимается в момент playing (endAd).
          this.adRollComplete = true;
          this.inAdvertState = false;
        }
        break;
      }
      case 'ad-error': {
        // Rutube шлёт player:adError и при штатной рекламе (ролик при этом идёт), и при ложной тревоге.
        // Реальную рекламу не трогаем до rollState complete → playing; ложную снимаем сразу.
        if (this.inAdvertState && !this.inAd) {
          this.inAdvertState = false;
          this.adRollComplete = false;
        }
        break;
      }
      case 'ad-skippable': {
        // Кнопка «Пропустить» появилась в ролике — при включённой настройке жмём её локально.
        this.adSkippable = true;
        this.maybeSkipAd();
        break;
      }
      case 'ended':
        this.playState = false;
        this.emitEnded();
        break;
      case 'error':
        this.emit('error');
        break;
      case 'ignore':
        break;
    }
  }

  /** Фиксирует интерполированное время на момент остановки, чтобы пауза не «плыла». */
  private captureTime(): void {
    const current = this.getTime();
    if (current !== null) {
      this.lastTime = current;
      this.lastTimeAt = this.env.now();
    }
  }

  /** Завершает рекламную блокировку один раз, даже если сигналы complete и playing пришли вперемешку. */
  private endAd(): void {
    if (!this.inAd) return;
    this.inAd = false;
    this.lastTimeAt = this.env.now();
    this.resetSkipState();
    this.emit('ad-end');
  }

  private resetSkipState(): void {
    this.adSkippable = false;
    this.skipStartedAt = null;
    if (this.skipRetry !== null) {
      clearTimeout(this.skipRetry);
      this.skipRetry = null;
    }
  }

  /**
   * Отправляет player:skipAd, только когда ролик реально идёт и плеер уже разрешил пропуск
   * (до adSkippableStateChange команда игнорируется). Пока ролик не завершился, команда повторяется
   * каждые skipRetryMs в пределах skipRetryWindowMs: в живом Rutube событие приходит с появлением
   * кнопки «Пропустить N», а плеер принимает команду только когда истечёт обратный отсчёт.
   */
  private maybeSkipAd(): void {
    if (!this.adSkipEnabled || !this.ready) return;
    if (!this.adSkippable || !this.inAd) return;
    if (this.skipStartedAt === null) this.skipStartedAt = Date.now();
    if (Date.now() - this.skipStartedAt >= this.skipRetryWindowMs) return;
    if (this.skipRetry !== null) clearTimeout(this.skipRetry);
    this.post({ type: 'player:skipAd', data: {} });
    this.skipRetry = setTimeout(() => {
      this.skipRetry = null;
      if (!this.inAd) return;
      this.maybeSkipAd();
    }, this.skipRetryMs);
  }

  private emitEnded(): void {
    if (this.endedEmitted) return;
    this.endedEmitted = true;
    this.emit('ended');
  }
}
