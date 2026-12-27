import { ServerClock } from '../../shared/clock';
import { driftSeconds, effectivePosition } from '../../shared/playback';
import type {
  ClientMessage,
  ParticipantInfo,
  PlaybackAction,
  PlaybackState,
  Role,
  ServerMessage,
  Source,
} from '../../shared/protocol';
import type { PlayerAdapter } from '../players/PlayerAdapter';
import type { SocketStatus } from '../net/socket';
import { SyncEngine, type SyncSnapshot } from './SyncEngine';

export type RoomStatus = SocketStatus | 'joined' | 'closed' | 'error';

export type RoomViewState = {
  status: RoomStatus;
  role: Role | null;
  nickname: string;
  roomId: string;
  source: Source | null;
  playback: PlaybackState | null;
  revision: number;
  participants: ParticipantInfo[];
  hostId: string | null;
  error: string | null;
  closeReason: string | null;
  playerStatus: 'none' | 'loading' | 'ready' | 'error';
  playerMessage: string | null;
  /** Локальная настройка этого устройства: пропускать рекламу Rutube, когда появится кнопка «Пропустить». */
  adSkipEnabled: boolean;
  /** Идёт рекламный ролик (для оверлея «Пропускаем рекламу…»). */
  adPlaying: boolean;
};

export const INITIAL_ROOM_STATE: Omit<RoomViewState, 'roomId' | 'nickname'> = {
  status: 'idle',
  role: null,
  source: null,
  playback: null,
  revision: 0,
  participants: [],
  hostId: null,
  error: null,
  closeReason: null,
  playerStatus: 'none',
  playerMessage: null,
  adSkipEnabled: false,
  adPlaying: false,
};

export type SocketHandlers = {
  onStatus(status: SocketStatus): void;
  onOpen(): void;
  onMessage(message: ServerMessage): void;
};

/** Минимум от транспорта: настоящий RoomSocket в браузере, заглушка в тестах. */
export type RoomTransport = {
  connect(): void;
  send(message: ClientMessage): boolean;
  close(): void;
};

export type RoomControllerDeps = {
  roomId: string;
  nickname: string;
  participantId: string;
  hostToken?: string;
  createSocket: (handlers: SocketHandlers) => RoomTransport;
  createAdapter: () => PlayerAdapter;
  onChange?: (state: RoomViewState) => void;
  onDiagnostics?: (snapshot: SyncSnapshot) => void;
  createEngineOptions?: () => Partial<ConstructorParameters<typeof SyncEngine>[2]>;
  /** Начальное значение локального пропуска рекламы (обычно из настроек устройства). */
  adSkipEnabled?: boolean;
};

const PING_INTERVAL_MS = 4000;
const DIAGNOSTIC_INTERVAL_MS = 250;

const CLOSE_REASONS: Record<string, string> = {
  host_timeout: 'Создатель комнаты не вернулся — комната закрыта',
  abandoned: 'Комната закрыта',
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Связывает WebSocket комнаты, адаптер плеера и SyncEngine.
 *
 * Хост — источник истины: события его плеера превращаются в playback:intent / sync:force.
 * Гость только применяет состояние сервера; его кнопка «Синхронизировать» запрашивает свежий snapshot.
 * Эхо собственных команд плеера не порождает новых намерений (engine.isEchoing / engine.isApplying).
 */
export class RoomController {
  private readonly deps: RoomControllerDeps;
  private readonly socket: RoomTransport;
  private readonly adapter: PlayerAdapter;
  private readonly clock = new ServerClock();
  private readonly engine: SyncEngine;
  private state: RoomViewState;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private diagTimer: ReturnType<typeof setInterval> | null = null;
  private playerContainer: HTMLElement | null = null;
  private mountedVideoId: string | null = null;
  private mountingVideoId: string | null = null;
  private playerListeners: Array<() => void> = [];
  private joined = false;
  private hostToken: string | undefined;
  private destroyed = false;
  /** Инкремент при каждом монтировании/размонтировании: старые асинхронные операции устаревают. */
  private mountToken = 0;
  /** Плеер готов, но применяется состояние комнаты: не считаем это намерением пользователя. */
  private applyingReadySync = false;
  /** Локальный пропуск рекламы; адаптер получает значение при каждом монтировании. */
  private adSkipEnabled: boolean;

  constructor(deps: RoomControllerDeps) {
    this.deps = deps;
    this.hostToken = deps.hostToken;
    this.adSkipEnabled = deps.adSkipEnabled === true;
    this.state = {
      ...INITIAL_ROOM_STATE,
      roomId: deps.roomId,
      nickname: deps.nickname,
      adSkipEnabled: this.adSkipEnabled,
      source: null,
      playback: null,
    };
    this.adapter = deps.createAdapter();
    this.engine = new SyncEngine(this.adapter, { now: () => this.clock.now() }, deps.createEngineOptions?.() ?? {});
    this.socket = deps.createSocket({
      onStatus: (status) => this.handleSocketStatus(status),
      onOpen: () => this.handleSocketOpen(),
      onMessage: (message) => this.handleMessage(message),
    });
  }

  getState(): RoomViewState {
    return this.state;
  }

  /** Запускает подключение к комнате. */
  start(): void {
    if (this.destroyed) return;
    this.socket.connect();
  }

  /** View сообщает контейнер плеера после отрисовки. */
  attachPlayerContainer(container: HTMLElement): void {
    if (this.playerContainer === container) return;
    this.playerContainer = container;
    void this.ensureSource();
  }

  /** Локальный пропуск рекламы: только это устройство, в комнату не отправляется. */
  setAdSkipEnabled(enabled: boolean): void {
    if (this.destroyed) return;
    this.adSkipEnabled = enabled;
    this.adapter.setAdSkipEnabled?.(enabled);
    this.setState({ adSkipEnabled: enabled });
  }

  /** Кнопка «Синхронизировать»: у хоста — разослать своё состояние, у гостя — подтянуться к комнате. */
  syncNow(): void {
    if (!this.joined || this.destroyed) return;
    if (this.state.role === 'host') {
      if (!this.state.source) return;
      if (this.state.playerStatus !== 'ready') return;
      const position = this.adapter.getTime();
      if (position === null) return;
      const playing = this.adapter.isPaused() === false;
      this.socket.send({ type: 'sync:force', position: Math.max(0, position), playing });
      return;
    }
    // Гость: сначала синхронный вызов play() в обработчике клика — это пользовательский жест
    // для autoplay-политики браузера, затем запрос свежего состояния у сервера.
    if (this.state.playback?.playing && this.state.playerStatus === 'ready') {
      this.engine.beginEcho();
      void Promise.resolve(this.adapter.play()).catch(() => undefined);
    }
    this.socket.send({ type: 'sync:request' });
  }

  /** Хост включает Rutube-ссылку. Валидацию URL выполняет сервер. */
  setSource(url: string): void {
    if (!this.joined || this.destroyed) return;
    this.setState({ error: null });
    this.socket.send({ type: 'source:set', url });
  }

  /**
   * Хост выбрал карточку в поиске Rutube. Сервер принимает только allowlist-ссылки rutube.ru,
   * поэтому наружу уходит обычный URL видео — тот же путь, что и при вставке ссылки.
   */
  playSearchResult(videoId: string): void {
    if (!this.joined || this.destroyed || this.state.role !== 'host') return;
    if (!/^[0-9a-fA-F]{32}$/.test(videoId)) return;
    this.setSource(`https://rutube.ru/video/${videoId.toLowerCase()}/`);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.joined = false;
    this.stopTimers();
    this.engine.stop();
    this.unbindPlayer();
    this.adapter.destroy();
    this.socket.close();
  }

  /* ------------------------------- транспорт ------------------------------- */

  private handleSocketStatus(status: SocketStatus): void {
    if (this.destroyed) return;
    if (this.state.status === 'closed' || this.state.status === 'error') return;
    if (status === 'reconnecting' || status === 'connecting' || status === 'open') {
      // Во время переподключения joined остаётся true: комната не потеряна, плеер не размонтируем.
      this.setState({ status });
    }
  }

  private handleSocketOpen(): void {
    if (this.destroyed) return;
    const join: ClientMessage = {
      type: 'room:join',
      roomId: this.state.roomId,
      participantId: this.deps.participantId,
      nickname: this.state.nickname,
    };
    if (this.hostToken) join.hostToken = this.hostToken;
    this.socket.send(join);
  }

  private handleMessage(message: ServerMessage): void {
    if (this.destroyed) return;
    if ('serverNow' in message && typeof message.serverNow === 'number') this.clock.nudge(message.serverNow);

    switch (message.type) {
      case 'room:joined': {
        this.joined = true;
        this.setState({
          status: 'joined',
          role: message.role,
          source: message.snapshot.source,
          playback: message.snapshot.playback,
          revision: message.snapshot.revision,
          participants: message.snapshot.participants,
          hostId: message.snapshot.hostId,
          error: null,
        });
        this.startTimers();
        if (message.role === 'host') this.engine.stop();
        else this.engine.start();
        if (message.snapshot.source) {
          const sameVideoReady = this.mountedVideoId === message.snapshot.source.videoId && this.state.playerStatus === 'ready';
          if (sameVideoReady) {
            // Переподключение: гость догоняет комнату, даже если расхождение мало.
            if (this.state.role === 'host') this.engine.setRemoteState(message.snapshot.playback);
            void this.engine.applyRemote(message.snapshot.playback, { force: true });
          } else {
            void this.ensureSource();
          }
        } else {
          this.engine.setRemoteState(message.snapshot.playback);
        }
        break;
      }
      case 'room:playback': {
        const previousVideoId = this.mountedVideoId ?? this.mountingVideoId;
        const nextVideoId = message.source?.videoId ?? null;
        const sourceSwitched = previousVideoId !== nextVideoId;
        this.setState({
          source: message.source,
          playback: message.playback,
          revision: message.revision,
          error: null,
        });
        if (sourceSwitched) {
          // Новое видео (или первое): ensureSource сам смонтирует плеер и применит состояние.
          void this.ensureSource();
          break;
        }
        if (this.state.role === 'host') {
          // Хост — источник истины: своё же состояние обратно к плееру не применяем.
          this.engine.setRemoteState(message.playback);
          if (message.force && message.sourceChanged) {
            // Повторно выбрано то же видео (сброс в 0 на паузе) — приводим свой плеер к сброшенному состоянию.
            void this.engine.applyRemote(message.playback, { force: true });
          }
        } else if (message.source) {
          const force = message.force || this.mountedVideoId !== message.source.videoId || this.mountingVideoId === message.source.videoId;
          void this.engine.applyRemote(message.playback, { force });
        } else {
          this.engine.setRemoteState(message.playback);
        }
        break;
      }
      case 'room:snapshot': {
        const { snapshot } = message;
        const previousVideoId = this.mountedVideoId ?? this.mountingVideoId;
        const nextVideoId = snapshot.source?.videoId ?? null;
        this.setState({
          source: snapshot.source,
          playback: snapshot.playback,
          revision: snapshot.revision,
          participants: snapshot.participants,
          hostId: snapshot.hostId,
        });
        if (previousVideoId !== nextVideoId || (snapshot.source && this.state.playerStatus !== 'ready')) {
          void this.ensureSource();
        } else if (snapshot.source) {
          // Явный запрос синхронизации: подтягиваемся принудительно, даже если дрейф мал.
          void this.engine.applyRemote(snapshot.playback, { force: true });
        } else {
          this.engine.setRemoteState(snapshot.playback);
        }
        break;
      }
      case 'room:presence': {
        const me = message.participants.find((p) => p.id === this.deps.participantId);
        this.setState({
          participants: message.participants,
          hostId: message.hostId,
          // Роль могла измениться, если комнату занял другой обладатель hostToken.
          role: me ? me.role : this.state.role,
        });
        break;
      }
      case 'room:closed': {
        this.handleClosed(CLOSE_REASONS[message.reason] ?? 'Комната закрыта');
        break;
      }
      case 'room:error': {
        if (!this.joined && (message.code === 'room_not_found' || message.code === 'not_host' || message.code === 'room_full' || message.code === 'bad_nickname')) {
          this.setState({ status: 'error', error: message.message });
          this.socket.close();
          return;
        }
        if (message.code === 'not_host' && message.message.includes('создателя комнаты защищён')) {
          this.setState({ status: 'error', error: message.message });
          this.socket.close();
          return;
        }
        this.setState({ error: message.message });
        break;
      }
      case 'pong': {
        // t0 из ответа, t1 — локальный приём; так учитывается только сетевая задержка.
        this.clock.addSample(message.t0, Date.now(), message.serverNow);
        break;
      }
    }
  }

  private handleClosed(reason: string): void {
    this.joined = false;
    this.stopTimers();
    this.engine.stop();
    this.setState({ status: 'closed', closeReason: reason, error: null });
    this.socket.close();
  }

  /* --------------------------------- плеер --------------------------------- */

  private unbindPlayer(): void {
    for (const off of this.playerListeners) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    this.playerListeners = [];
  }

  private bindPlayer(): void {
    this.unbindPlayer();
    const onIntent = (event: 'play' | 'pause' | 'seek') => () => this.hostIntent(event);
    this.playerListeners.push(
      this.adapter.on('play', () => {
        this.guestAfterOwnAd();
        this.hostIntent('play');
      }),
      this.adapter.on('pause', onIntent('pause')),
      this.adapter.on('seek', onIntent('seek')),
      this.adapter.on('ended', () => this.hostEnded()),
      this.adapter.on('ad-start', () => {
        this.setState({ adPlaying: true });
        this.hostAdStarted();
      }),
      this.adapter.on('ad-end', () => {
        this.setState({ adPlaying: false });
        this.hostAdEnded();
      }),
      this.adapter.on('error', () => {
        if (this.mountedVideoId || this.mountingVideoId) this.setState({ playerMessage: 'Плеер Rutube сообщил об ошибке воспроизведения' });
      }),
    );
  }

  /** Общие условия, при которых событие плеера хоста считается действием пользователя. */
  private canSendIntent(options: { allowBlocked?: boolean } = {}): boolean {
    return (
      !this.destroyed &&
      this.joined &&
      this.state.role === 'host' &&
      this.state.source !== null &&
      this.state.playerStatus === 'ready' &&
      !this.applyingReadySync &&
      !this.engine.isEchoing() &&
      !this.engine.isApplying() &&
      // Во время рекламы плеер шлёт advert/pause/playing сам — это не действия хоста.
      // Исключение — ad-start/ad-end, которые обрабатывают начало/конец рекламы явно.
      (options.allowBlocked === true || this.adapter.isBlocked?.() !== true)
    );
  }

  private startEcho(): void {
    this.engine.beginEcho();
    this.engine.resetCooldowns();
  }

  /**
   * Гость: его собственный рекламный блок закончился и плеер сам запустил контент с 0.
   * Если комната в этот момент на паузе (например, ждёт рекламу хоста), возвращаем плеер к позиции комнаты.
   */
  private guestAfterOwnAd(): void {
    if (this.destroyed || !this.joined || this.state.role !== 'guest') return;
    const playback = this.state.playback;
    if (!playback || playback.playing) return;
    if (this.engine.isApplying()) return;
    void this.engine.applyRemote(playback, { force: true });
  }

  /** Хост нажал play/pause/перемотку: отправляем намерение, сервер — источник истины. */
  private hostIntent(action: PlaybackAction): void {
    if (!this.canSendIntent()) return;
    const position = this.adapter.getTime();
    if (position === null) return;
    this.startEcho();
    this.socket.send({ type: 'playback:intent', action, position: Math.max(0, position) });
  }

  private hostEnded(): void {
    if (!this.canSendIntent()) return;
    const position = this.adapter.getDuration() ?? this.adapter.getTime() ?? 0;
    this.startEcho();
    this.socket.send({ type: 'playback:intent', action: 'pause', position: Math.max(0, position) });
  }

  /**
   * У хоста начался рекламный ролик (в т.ч. midroll): контент встаёт на фактической позиции.
   * Ставим всех гостей на паузу в той же точке, чтобы они ждали окончания рекламы вместе с хостом.
   */
  private hostAdStarted(): void {
    if (!this.canSendIntent({ allowBlocked: true })) return;
    const playback = this.state.playback;
    if (playback?.playing !== true) return;
    const local = this.adapter.getTime();
    if (local === null) return;
    this.startEcho();
    this.socket.send({ type: 'playback:intent', action: 'pause', position: Math.max(0, local) });
  }

  /** После рекламы реальный таймлайн хоста может не совпадать с серверным (реклама не отдаётся
   * в API как пауза контента). Возвращаем всех к фактической позиции хоста только если она
   * разошлась с серверной оценкой; иначе просто включаем окно эха, чтобы не слать лишнее.
   */
  private hostAdEnded(): void {
    if (!this.canSendIntent({ allowBlocked: true })) return;
    const playback = this.state.playback;
    const local = this.adapter.getTime();
    if (local === null) return;
    const playing = this.adapter.isPaused() === false;
    // На время рекламы комната была поставлена на паузу (playing=false), а хост после неё играет:
    // возобновляем просмотр для всех с фактической позиции хоста.
    if (playback !== null && !playback.playing && playing) {
      this.startEcho();
      this.socket.send({ type: 'playback:intent', action: 'play', position: Math.max(0, local) });
      return;
    }
    if (playback?.playing !== true) return;
    const target = effectivePosition(playback, this.clock.now());
    if (Math.abs(local - target) <= 0.75) return;
    // Только при реальном расхождении: иначе окно эха после ad-end могло бы проглотить play хоста.
    this.startEcho();
    this.socket.send({ type: 'sync:force', position: Math.max(0, local), playing });
  }

  private async ensureSource(): Promise<void> {
    if (this.destroyed) return;
    const source = this.state.source;
    if (!source) {
      this.unmountPlayer();
      this.engine.setRemoteState(this.state.playback ?? { position: 0, playing: false, rate: 1, updatedAt: this.clock.now() });
      this.setState({ playerStatus: 'none', playerMessage: null });
      return;
    }
    if (this.mountedVideoId === source.videoId || this.mountingVideoId === source.videoId) return;
    const container = this.playerContainer;
    if (!container) return;

    this.mountingVideoId = source.videoId;
    this.mountedVideoId = null;
    const token = ++this.mountToken;
    this.unbindPlayer();
    this.adapter.destroy();
    this.adapter.setAdSkipEnabled?.(this.adSkipEnabled);
    this.setState({ playerStatus: 'loading', playerMessage: null, adPlaying: false });
    container.replaceChildren();

    try {
      // Важно: mount() сам вызывает destroy() и очищает подписчиков адаптера,
      // поэтому подписываемся ПОСЛЕ вызова mount() (он синхронно создаёт iframe и слушатель).
      const mounting = this.adapter.mount(container, source);
      this.bindPlayer();
      await mounting;
    } catch (error) {
      if (this.destroyed || token !== this.mountToken) return;
      this.unbindPlayer();
      this.mountingVideoId = null;
      this.setState({ playerStatus: 'error', playerMessage: errorText(error, 'Не удалось загрузить плеер Rutube') });
      return;
    }
    if (this.destroyed || token !== this.mountToken) return;
    this.mountingVideoId = null;
    this.mountedVideoId = source.videoId;
    // Первичное применение состояния комнаты после загрузки плеера — не намерение пользователя.
    this.applyingReadySync = true;
    this.setState({ playerStatus: 'ready', playerMessage: null });

    const playback = this.state.playback;
    try {
      if (playback) await this.engine.applyRemote(playback, { force: true });
    } finally {
      if (token === this.mountToken) this.applyingReadySync = false;
    }
  }

  private unmountPlayer(): void {
    if (!this.mountedVideoId && !this.mountingVideoId) return;
    this.mountToken += 1;
    this.applyingReadySync = false;
    this.unbindPlayer();
    this.adapter.destroy();
    this.mountedVideoId = null;
    this.mountingVideoId = null;
    this.playerContainer?.replaceChildren();
  }

  /* -------------------------------- таймеры -------------------------------- */

  private startTimers(): void {
    if (this.pingTimer === null) {
      this.sendPing();
      this.pingTimer = setInterval(() => this.sendPing(), PING_INTERVAL_MS);
    }
    if (this.diagTimer === null) {
      this.diagTimer = setInterval(() => this.emitDiagnostics(), DIAGNOSTIC_INTERVAL_MS);
    }
  }

  private stopTimers(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.diagTimer !== null) clearInterval(this.diagTimer);
    this.pingTimer = null;
    this.diagTimer = null;
  }

  private sendPing(): void {
    if (!this.joined) return;
    this.socket.send({ type: 'ping', t0: Date.now() });
  }

  private emitDiagnostics(): void {
    if (!this.deps.onDiagnostics) return;
    if (this.state.role === 'host') {
      const local = this.adapter.getTime();
      const target = this.state.playback ? effectivePosition(this.state.playback, this.clock.now()) : null;
      this.deps.onDiagnostics({ target, local, drift: driftSeconds(local, target), blocked: this.adapter.isBlocked?.() === true });
    } else {
      this.deps.onDiagnostics(this.engine.snapshot());
    }
  }

  private setState(patch: Partial<RoomViewState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onChange?.(this.state);
  }
}
