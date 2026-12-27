/** Переменные и биндинги воркера (см. worker/wrangler.toml). */
export interface WorkerEnv {
  /** Durable Object класс RoomDO: одна комната = один DO (имя = roomId). */
  ROOMS: DurableObjectNamespace;
  /** Origin'ы фронтенда через запятую: CORS для /api и фильтр Origin для /ws. */
  ALLOWED_ORIGINS?: string;
  /** Переопределение таймаутов (строки из wrangler [vars]); по умолчанию 120 с / 60 с. */
  HOST_GRACE_MS?: string;
  EMPTY_GRACE_MS?: string;
  MAX_PARTICIPANTS?: string;
}
