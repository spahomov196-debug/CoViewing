import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import {
  MAX_MESSAGE_CHARS,
  parseClientMessage,
  type ClientMessage,
  type RoomSnapshot,
  type ServerMessage,
} from '../shared/protocol';
import type { Connection, RoomStore } from './rooms';

export type WsHubOptions = {
  store: RoomStore;
  /** Максимум входящих сообщений в секунду на одно соединение. */
  maxMessagesPerSecond?: number;
  /** Интервал ping-кадров протокола WebSocket, мс. */
  heartbeatIntervalMs?: number;
  /** Разрешённые origin'ы фронтенда (как в CORS). Пусто — фильтрация origin не выполняется. */
  allowedOrigins?: string[];
};

type Session = {
  roomId: string | null;
  participantId: string | null;
  windowStart: number;
  windowCount: number;
  alive: boolean;
};

const WS_PATH = '/ws';

/**
 * WebSocket-слой: принимает соединения на /ws, валидирует сообщения и делегирует
 * состояние RoomStore. Само состояние воспроизведения здесь не меняется.
 */
export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly store: RoomStore;
  private readonly maxMessagesPerSecond: number;
  private readonly sessions = new WeakMap<WebSocket, Session>();
  private readonly heartbeat: NodeJS.Timeout;
  private readonly aliveSockets = new Set<WebSocket>();
  private readonly allowedOrigins: Set<string>;

  constructor(options: WsHubOptions) {
    this.store = options.store;
    this.maxMessagesPerSecond = options.maxMessagesPerSecond ?? 60;
    this.allowedOrigins = new Set((options.allowedOrigins ?? []).map((o) => o.replace(/\/+$/, '')));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_CHARS });
    this.wss.on('connection', (socket) => this.onConnection(socket));
    const heartbeatMs = options.heartbeatIntervalMs ?? 30_000;
    this.heartbeat = setInterval(() => {
      for (const socket of this.aliveSockets) {
        const session = this.sessions.get(socket);
        if (!session) continue;
        if (!session.alive) {
          socket.terminate();
          continue;
        }
        session.alive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }
    }, heartbeatMs);
    this.heartbeat.unref();
  }

  /** Обработчик upgrade для http.Server. Соединения на другие пути отклоняются. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== WS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this.isOriginAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
  }

  /**
   * Браузер всегда присылает Origin на WebSocket-upgrade. Если задан список разрешённых origin'ов,
   * пропускаем: same-origin (монолитный хостинг), origin из списка (GitHub Pages и т.п.)
   * и запросы без Origin (не-браузерные клиенты: тесты, скрипты).
   */
  private isOriginAllowed(req: IncomingMessage): boolean {
    if (this.allowedOrigins.size === 0) return true;
    const origin = req.headers.origin;
    if (!origin) return true;
    if (this.allowedOrigins.has(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  private onConnection(socket: WebSocket): void {
    const session: Session = { roomId: null, participantId: null, windowStart: Date.now(), windowCount: 0, alive: true };
    this.sessions.set(socket, session);
    this.aliveSockets.add(socket);

    const conn: Connection = {
      send: (message: ServerMessage) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      },
      close: () => {
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'closed');
      },
    };

    socket.on('pong', () => {
      session.alive = true;
    });

    socket.on('message', (data, isBinary) => {
      session.alive = true;
      if (isBinary) {
        this.sendError(conn, 'bad_message', 'Ожидается текстовое JSON-сообщение');
        return;
      }
      const text = data.toString();
      if (text.length > MAX_MESSAGE_CHARS) {
        this.sendError(conn, 'bad_message', 'Слишком большое сообщение');
        return;
      }
      const now = Date.now();
      if (now - session.windowStart >= 1000) {
        session.windowStart = now;
        session.windowCount = 0;
      }
      session.windowCount += 1;
      if (session.windowCount > this.maxMessagesPerSecond) {
        this.sendError(conn, 'rate_limited', 'Слишком много сообщений, сбавьте темп');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.sendError(conn, 'bad_message', 'Некорректный JSON');
        return;
      }
      const result = parseClientMessage(parsed);
      if (!result.ok) {
        this.sendError(conn, result.code, result.message);
        return;
      }
      try {
        this.dispatch(session, conn, result.value);
      } catch (error) {
        console.error('[ws] dispatch error', error);
        this.sendError(conn, 'bad_message', 'Внутренняя ошибка обработки сообщения');
      }
    });

    socket.on('close', () => {
      this.aliveSockets.delete(socket);
      if (session.roomId && session.participantId) {
        this.store.disconnect(session.roomId, session.participantId, conn);
      }
    });

    socket.on('error', () => {
      // 'close' последует автоматически; ошибка отдельного сокета не должна валить сервер.
    });
  }

  private dispatch(session: Session, conn: Connection, message: ClientMessage): void {
    switch (message.type) {
      case 'room:join': {
        if (session.roomId && session.participantId) {
          this.store.disconnect(session.roomId, session.participantId, conn);
          session.roomId = null;
          session.participantId = null;
        }
        const result = this.store.join(message.roomId, message.participantId, message.nickname, message.hostToken, conn);
        if (!result.ok) {
          this.sendError(conn, result.code, result.message);
          return;
        }
        session.roomId = message.roomId;
        session.participantId = message.participantId;
        // Поменять роль гостя на хоста тем же соединением нельзя: переподключение с токеном.
        conn.send({ type: 'room:joined', participantId: message.participantId, role: result.role, snapshot: result.snapshot, serverNow: result.serverNow });
        this.store.announcePresence(message.roomId);
        return;
      }
      case 'ping':
        conn.send({ type: 'pong', t0: message.t0, serverNow: Date.now() });
        return;
      default: {
        if (!session.roomId || !session.participantId) {
          this.sendError(conn, 'bad_message', 'Сначала войдите в комнату (room:join)');
          return;
        }
        const roomId = session.roomId;
        const participantId = session.participantId;
        switch (message.type) {
          case 'source:set':
            this.store.setSource(roomId, participantId, message.url, conn);
            return;
          case 'playback:intent':
            this.store.intent(roomId, participantId, message.action, message.position, conn);
            return;
          case 'sync:request':
            this.store.requestSync(roomId, participantId, conn);
            return;
          case 'sync:force':
            this.store.force(roomId, participantId, message.position, message.playing, conn);
            return;
        }
      }
    }
  }

  private sendError(conn: Connection, code: Parameters<typeof encodeError>[0], message: string): void {
    conn.send(encodeError(code, message));
  }

  /** Закрывает все соединения (остановка сервера). */
  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const socket of this.aliveSockets) {
      try {
        socket.close(1001, 'server shutting down');
      } catch {
        socket.terminate();
      }
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

function encodeError(code: 'bad_message' | 'room_not_found' | 'room_full' | 'not_host' | 'invalid_source' | 'no_source' | 'rate_limited' | 'bad_nickname' | 'replaced', message: string): ServerMessage {
  return { type: 'room:error', code, message };
}

/** Для тестов и диагностики: тип снимка, который уходит клиенту. */
export type { RoomSnapshot };
