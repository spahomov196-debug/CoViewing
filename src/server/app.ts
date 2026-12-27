import type { Server } from 'node:http';
import { createHttpServer } from './http';
import { RoomStore, type RoomStoreOptions } from './rooms';
import { WsHub, type WsHubOptions } from './ws';

export type CreateAppOptions = RoomStoreOptions & {
  staticDir?: string;
  corsOrigin?: string;
  /** Список origin'ов для CORS (через запятую в ALLOWED_ORIGINS). */
  corsOrigins?: string[];
  maxMessagesPerSecond?: WsHubOptions['maxMessagesPerSecond'];
  heartbeatIntervalMs?: WsHubOptions['heartbeatIntervalMs'];
};

export type CoViewingApp = {
  server: Server;
  store: RoomStore;
  hub: WsHub;
  /** Поднимает HTTP+WS на порту (0 — случайный свободный) и возвращает фактический адрес. */
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
};

/** Создаёт HTTP-сервер, хранилище комнат и WebSocket-хаб. Без побочных эффектов до listen(). */
export function createApp(options: CreateAppOptions = {}): CoViewingApp {
  const store = new RoomStore(options);
  const server = createHttpServer({ store, staticDir: options.staticDir, corsOrigin: options.corsOrigin, corsOrigins: options.corsOrigins });
  const hub = new WsHub({ store, maxMessagesPerSecond: options.maxMessagesPerSecond, heartbeatIntervalMs: options.heartbeatIntervalMs, allowedOrigins: options.corsOrigins });
  server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));

  return {
    server,
    store,
    hub,
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          store.startSweeper();
          const address = server.address();
          const actualPort = typeof address === 'object' && address ? address.port : port;
          resolve({ port: actualPort, host });
        });
      });
    },
    async close() {
      store.stopSweeper();
      store.closeAll();
      await hub.close();
      // Сначала рвём keep-alive/idle соединения (иначе server.close ждёт их бесконечно), затем закрываем сервер.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
