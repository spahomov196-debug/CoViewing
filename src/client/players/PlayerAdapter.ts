import type { Source } from '../../shared/protocol';

export type PlayerEvent = 'ready' | 'play' | 'pause' | 'seek' | 'ended' | 'duration' | 'ad-start' | 'ad-end' | 'error';

export type PlayerEventHandler = () => void;

/**
 * Общий интерфейс плеера. Синхронизация и контроллер комнаты не знают,
 * какой провайдер внутри: всё общение с чужим iframe изолировано в адаптере.
 */
export interface PlayerAdapter {
  readonly kind: string;
  /** Монтирует плеер в контейнер; промис резолвится, когда плеер готов принимать команды. */
  mount(container: HTMLElement, source: Source): Promise<void>;
  play(): Promise<void> | void;
  pause(): Promise<void> | void;
  seek(seconds: number): Promise<void> | void;
  /** Текущая позиция в секундах или null, пока плеер не сообщил время. */
  getTime(): number | null;
  /** true — на паузе, false — играет, null — ещё неизвестно. */
  isPaused(): boolean | null;
  getDuration(): number | null;
  /** Необязательно: плеер временно не может принимать seek/play (например, идёт реклама). */
  isBlocked?(): boolean;
  /** Необязательно: локальный пропуск рекламы — только на этом устройстве, без влияния на комнату. */
  setAdSkipEnabled?(enabled: boolean): void;
  on(event: PlayerEvent, handler: PlayerEventHandler): () => void;
  destroy(): void;
}
