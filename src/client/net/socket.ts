import type { ClientMessage, ServerMessage } from '../../shared/protocol';

export type SocketStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export type RoomSocketHandlers = {
  onStatus(status: SocketStatus): void;
  /** Соединение установлено — нужно представиться (room:join). */
  onOpen(): void;
  onMessage(message: ServerMessage): void;
};

const RECONNECT_DELAYS_MS = [300, 800, 1500, 3000, 5000];

/**
 * WebSocket-транспорт с автоматическим переподключением.
 * Не знает о комнатах: только доставляет сообщения и сообщает о статусе.
 */
export class RoomSocket {
  private readonly url: string;
  private readonly handlers: RoomSocketHandlers;
  private socket: WebSocket | null = null;
  private manualClose = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private status: SocketStatus = 'idle';
  private readonly createWebSocket: (url: string) => WebSocket;

  constructor(url: string, handlers: RoomSocketHandlers, createWebSocket: (url: string) => WebSocket = (u) => new WebSocket(u)) {
    this.url = url;
    this.handlers = handlers;
    this.createWebSocket = createWebSocket;
  }

  connect(): void {
    this.manualClose = false;
    this.open();
  }

  send(message: ClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  close(): void {
    this.manualClose = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, 'client closing');
      } catch {
        // ignore
      }
    }
    this.setStatus('closed');
  }

  private open(): void {
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let socket: WebSocket;
    try {
      socket = this.createWebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.setStatus('open');
      this.handlers.onOpen();
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { type?: unknown }).type === 'string') {
        this.handlers.onMessage(parsed as ServerMessage);
      }
    });

    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.manualClose) {
        this.setStatus('closed');
        return;
      }
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // После error браузер сам пришлёт close — переподключение запланирует обработчик close.
    });
  }

  private scheduleReconnect(): void {
    this.setStatus('reconnecting');
    const delay = RECONNECT_DELAYS_MS[Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)] as number;
    this.attempt += 1;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose) this.open();
    }, delay);
  }

  private setStatus(status: SocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.handlers.onStatus(status);
  }
}
