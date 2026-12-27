/**
 * Общий контракт клиента и сервера.
 * Используется и в Node-сервере, и в браузерном клиенте (без DOM/Node API).
 */

export const PROTOCOL_VERSION = 1;
export const RUTUBE_ORIGIN = 'https://rutube.ru';
export const RUTUBE_EMBED_BASE = `${RUTUBE_ORIGIN}/play/embed/`;

export const NICKNAME_MAX = 24;
export const MAX_MESSAGE_CHARS = 4096;
export const MAX_POSITION_SECONDS = 24 * 60 * 60;

/** 12 символов base64url (9 случайных байт). */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;
/** 8..64 символов [A-Za-z0-9_-]. */
export const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type Role = 'host' | 'guest';

export type Source = { provider: 'rutube'; videoId: string };

export type PlaybackAction = 'play' | 'pause' | 'seek';

export type PlaybackState = {
  /** Позиция в секундах на момент updatedAt (серверное время, мс). */
  position: number;
  playing: boolean;
  /** Всегда 1: Rutube Embed API не даёт менять скорость. */
  rate: number;
  updatedAt: number;
};

export type ParticipantInfo = {
  id: string;
  nickname: string;
  role: Role;
  online: boolean;
};

export type RoomSnapshot = {
  roomId: string;
  source: Source | null;
  playback: PlaybackState;
  revision: number;
  hostId: string | null;
  participants: ParticipantInfo[];
};

export type CloseReason = 'host_timeout' | 'abandoned';

/* ------------------------------- Client → Server ------------------------------ */

export type ClientMessage =
  | { type: 'room:join'; roomId: string; participantId: string; nickname: string; hostToken?: string }
  | { type: 'source:set'; url: string }
  | { type: 'playback:intent'; action: PlaybackAction; position: number }
  | { type: 'sync:request' }
  | { type: 'sync:force'; position: number; playing: boolean }
  | { type: 'ping'; t0: number };

/* ------------------------------- Server → Client ------------------------------ */

export type ErrorCode =
  | 'bad_message'
  | 'room_not_found'
  | 'room_full'
  | 'not_host'
  | 'invalid_source'
  | 'no_source'
  | 'rate_limited'
  | 'bad_nickname'
  | 'replaced';

export type ServerMessage =
  | { type: 'room:joined'; participantId: string; role: Role; snapshot: RoomSnapshot; serverNow: number }
  | { type: 'room:snapshot'; snapshot: RoomSnapshot; serverNow: number }
  | {
      type: 'room:playback';
      playback: PlaybackState;
      source: Source | null;
      revision: number;
      serverNow: number;
      /** true, если это рассылка sync:force — гости применяют состояние принудительно. */
      force: boolean;
      /** true, если источник только что выбран/сброшен хостом. */
      sourceChanged: boolean;
    }
  | { type: 'room:presence'; participants: ParticipantInfo[]; hostId: string | null }
  | { type: 'room:closed'; reason: CloseReason }
  | { type: 'room:error'; code: ErrorCode; message: string }
  | { type: 'pong'; t0: number; serverNow: number };

/* --------------------------------- Валидация ---------------------------------- */

export type ParseResult<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string };

function fail(code: ErrorCode, message: string): { ok: false; code: ErrorCode; message: string } {
  return { ok: false, code, message };
}

/** Убирает управляющие символы, схлопывает пробелы, проверяет длину. Возвращает null для мусора. */
export function normalizeNickname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0 || cleaned.length > NICKNAME_MAX) return null;
  return cleaned;
}

/** Конечное число в пределах [0, MAX_POSITION_SECONDS] или null. */
export function sanitizePosition(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.min(MAX_POSITION_SECONDS, Math.max(0, raw));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseClientMessage(input: unknown): ParseResult<ClientMessage> {
  if (!isRecord(input)) return fail('bad_message', 'Сообщение должно быть JSON-объектом');
  const type = input.type;
  if (typeof type !== 'string') return fail('bad_message', 'Не указан тип сообщения');

  switch (type) {
    case 'room:join': {
      const { roomId, participantId, nickname, hostToken } = input;
      if (typeof roomId !== 'string' || !ROOM_ID_PATTERN.test(roomId)) return fail('room_not_found', 'Некорректный ID комнаты');
      if (typeof participantId !== 'string' || !PARTICIPANT_ID_PATTERN.test(participantId)) return fail('bad_message', 'Некорректный идентификатор участника');
      if (normalizeNickname(nickname) === null) return fail('bad_nickname', `Ник — от 1 до ${NICKNAME_MAX} символов`);
      if (hostToken !== undefined && hostToken !== null && typeof hostToken !== 'string') return fail('bad_message', 'Некорректный токен хоста');
      let token: string | undefined;
      if (typeof hostToken === 'string' && hostToken.length > 0) {
        if (hostToken.length > 256) return fail('bad_message', 'Слишком длинный токен хоста');
        token = hostToken;
      }
      const message: ClientMessage = {
        type: 'room:join',
        roomId,
        participantId,
        nickname: normalizeNickname(nickname) as string,
      };
      if (token !== undefined) message.hostToken = token;
      return { ok: true, value: message };
    }
    case 'source:set': {
      if (typeof input.url !== 'string' || input.url.length > 2048) return fail('invalid_source', 'Некорректная ссылка');
      return { ok: true, value: { type: 'source:set', url: input.url } };
    }
    case 'playback:intent': {
      const action = input.action;
      if (action !== 'play' && action !== 'pause' && action !== 'seek') return fail('bad_message', 'Неизвестное действие воспроизведения');
      const position = sanitizePosition(input.position);
      if (position === null) return fail('bad_message', 'Некорректная позиция');
      return { ok: true, value: { type: 'playback:intent', action, position } };
    }
    case 'sync:request':
      return { ok: true, value: { type: 'sync:request' } };
    case 'sync:force': {
      const position = sanitizePosition(input.position);
      if (position === null) return fail('bad_message', 'Некорректная позиция');
      if (typeof input.playing !== 'boolean') return fail('bad_message', 'Некорректный статус воспроизведения');
      return { ok: true, value: { type: 'sync:force', position, playing: input.playing } };
    }
    case 'ping': {
      const t0 = input.t0;
      if (typeof t0 !== 'number' || !Number.isFinite(t0)) return fail('bad_message', 'Некорректная метка времени');
      return { ok: true, value: { type: 'ping', t0 } };
    }
    default:
      return fail('bad_message', `Неизвестный тип сообщения: ${type.slice(0, 40)}`);
  }
}
